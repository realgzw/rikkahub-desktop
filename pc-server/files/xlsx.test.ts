// files/xlsx.test.ts — xlsx 解析回归。
// 重点盯一个已经踩过的坑:只认 `<row>…</row>` 的正则遇到 Excel 格式化全表后
// 导出的大量自闭合空行 `<row r="N"/>`,会从每条空行惰性回溯到文末,退化成 O(n²)——
// 160KB 的文件能烧 60 秒以上 CPU,前端表现为"解析卡在第 N 页不动"。
import { describe, expect, test } from "bun:test";

import { parseSheetRows, readSharedStrings } from "./xlsx";

function sheetXml(rows: string[]): string {
  return `<worksheet><sheetData>${rows.join("")}</sheetData></worksheet>`;
}

describe("xlsx 行解析", () => {
  test("自闭合空行不得触发灾难性回溯(5 万条空行必须在秒级完成)", () => {
    const parts = [
      '<row r="1"><c r="A1" t="inlineStr"><is><t>名称</t></is></c><c r="B1"><v>1</v></c></row>',
    ];
    // Excel 格式化整表后的典型产物:成千上万条自闭合 row。
    for (let r = 2; r < 50_002; r += 1) {
      parts.push(`<row r="${r}" spans="1:2" x14ac:dyDescent="0.25"/>`);
    }

    const startedAt = Date.now();
    const rows = parseSheetRows(sheetXml(parts), [], new Set());
    const elapsed = Date.now() - startedAt;

    // 只有表头有内容;空行不产出,但行号照常推进(不能被吞成 1 行)。
    expect(rows).toHaveLength(1);
    expect(rows[0].rowNumber).toBe(1);
    expect(rows[0].cells.map((cell) => cell.text)).toEqual(["名称", "1"]);
    // 修复前这里是 >60000ms;给足余量,只拦"退化"不拦正常抖动。
    expect(elapsed).toBeLessThan(2000);
  });

  test("自闭合行之后的行号仍然准确", () => {
    const xml = sheetXml([
      '<row r="1"><c r="A1" t="inlineStr"><is><t>表头</t></is></c></row>',
      '<row r="2"/>',
      '<row r="3"/>',
      '<row r="4"><c r="A4" t="inlineStr"><is><t>尾部数据</t></is></c></row>',
    ]);
    const rows = parseSheetRows(xml, [], new Set());
    expect(rows.map((row) => row.rowNumber)).toEqual([1, 4]);
    expect(rows[1].cells[0].text).toBe("尾部数据");
  });

  test("共享字符串引用与富文本分段拼接", () => {
    const shared = ["普通文本", "第一段第二段"];
    const xml = sheetXml([
      '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>',
    ]);
    const rows = parseSheetRows(xml, shared, new Set());
    expect(rows[0].cells.map((cell) => cell.text)).toEqual(["普通文本", "第一段第二段"]);
  });

  test("空单元格不占位但列索引保持不变", () => {
    const xml = sheetXml([
      '<row r="1"><c r="A1" t="inlineStr"><is><t>左</t></is></c><c r="C1" t="inlineStr"><is><t>右</t></is></c></row>',
    ]);
    const rows = parseSheetRows(xml, [], new Set());
    // 0 与 2:中间空列由渲染层补位,解析层只保留真实单元格。
    expect(rows[0].cells.map((cell) => cell.col)).toEqual([0, 2]);
  });
});

describe("xlsx 共享字符串表", () => {
  test("si 内多个 r/t 分段拼接为一条", () => {
    const xml =
      '<sst><si><t>单段</t></si><si><r><t>前</t></r><r><t>后</t></r></si><si/></sst>';
    // readSharedStrings 依赖 ZipFileReader.readEntry,这里用最小桩替身。
    const zip = {
      readEntry: (name: string) =>
        name === "xl/sharedStrings.xml" ? Buffer.from(xml, "utf8") : null,
    } as unknown as Parameters<typeof readSharedStrings>[0];
    expect(readSharedStrings(zip)).toEqual(["单段", "前后", ""]);
  });

  test("缺少 sharedStrings.xml 时返回空表", () => {
    const zip = { readEntry: () => null } as unknown as Parameters<typeof readSharedStrings>[0];
    expect(readSharedStrings(zip)).toEqual([]);
  });
});
