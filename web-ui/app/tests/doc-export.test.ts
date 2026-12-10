// app/tests/doc-export.test.ts — 附件成稿(docx/xlsx)的纯逻辑回归
//
// 真机验证(LibreOffice 打开、PDF 目视)在 pc-server/scripts/doc-export-smoke.ts;
// 这里守住的是"不用开文件就能断言"的那部分:zip 结构合法、公式而不是死数字、
// 占位符不被算成合计、日期/百分比类型识别、公文格式的关键属性没丢。

import { describe, expect, test } from "bun:test";

import { buildZip } from "../lib/zip-write";
import { markdownToDocx } from "../lib/markdown-to-docx";
import { extractMarkdownTables, hasMarkdownTable, markdownToXlsx } from "../lib/markdown-to-xlsx";

// ── 极简 store-mode zip 读端(只验我们写出来的包)──────────────────────────

function readStoreZip(bytes: Uint8Array): Map<string, string> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= 0; i -= 1) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("EOCD 缺失");
  const count = view.getUint16(eocd + 10, true);
  let offset = view.getUint32(eocd + 16, true);
  const decoder = new TextDecoder();
  const files = new Map<string, string>();

  for (let i = 0; i < count; i += 1) {
    expect(view.getUint32(offset, true)).toBe(0x02014b50);
    const compressedSize = view.getUint32(offset + 20, true);
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const localOffset = view.getUint32(offset + 42, true);
    const name = decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLength));
    expect(view.getUint16(offset + 10, true)).toBe(0); // store

    const localNameLength = view.getUint16(localOffset + 26, true);
    const localExtraLength = view.getUint16(localOffset + 28, true);
    const dataAt = localOffset + 30 + localNameLength + localExtraLength;
    files.set(name, decoder.decode(bytes.subarray(dataAt, dataAt + compressedSize)));

    offset += 46 + nameLength + extraLength + commentLength;
  }
  return files;
}

const TABLE_MARKDOWN = `## 巡检统计

| 序号 | 车间 | 巡检次数 | 整改完成率 | 金额(元) | 日期 |
| --- | --- | --- | --- | --- | --- |
| 1 | 一号 | 52 | 94.1% | 12,480.00 | 2026-10-31 |
| 2 | 二号 | 48 | 91.3% | 8,650.50 | 2026-11-30 |
| 合计 | — | 148 | — | 52,430.50 | — |

以上数据取自台账。`;

describe("zip-write", () => {
  test("store 模式打包后可逐条读回", () => {
    const entries = [
      { name: "a.xml", data: "<a>中文</a>" },
      { name: "dir/b.txt", data: new Uint8Array([1, 2, 3]) },
    ];
    const zip = buildZip(entries);
    const files = readStoreZip(zip);
    expect([...files.keys()]).toEqual(["a.xml", "dir/b.txt"]);
    expect(files.get("a.xml")).toBe("<a>中文</a>");
    // 每 2 字节一个可变长度字段的包,长度字段读错会立刻在这里崩
    expect(zip.length).toBeGreaterThan(100);
  });

  test("空条目列表直接报错,不产出坏包", () => {
    expect(() => buildZip([])).toThrow();
  });
});

describe("markdown-to-xlsx", () => {
  test("表格抽取:表头、表体、sheet 名", () => {
    const tables = extractMarkdownTables(TABLE_MARKDOWN);
    expect(tables).toHaveLength(1);
    expect(tables[0]!.sheetName).toBe("巡检统计");
    expect(tables[0]!.headers).toEqual(["序号", "车间", "巡检次数", "整改完成率", "金额(元)", "日期"]);
    expect(tables[0]!.rows).toHaveLength(3);
  });

  test("没有表格时抛错(按钮据此置灰)", () => {
    expect(hasMarkdownTable("这段回答只有文字,没有表格。")).toBe(false);
    expect(() => markdownToXlsx("只有文字")).toThrow();
  });

  test("合计行写成公式,占位符列不出假合计", () => {
    const sheet = readStoreZip(markdownToXlsx(TABLE_MARKDOWN)).get("xl/worksheets/sheet1.xml")!;
    // 巡检次数:C2:C3 → 写成 SUM,而不是把模型给的 148 当死数
    expect(sheet).toContain("<f>SUM(C2:C3)</f>");
    expect(sheet).not.toContain("<v>148</v>");
    // 整改完成率列模型写的是 —,不能 SUM 成 185.4%
    expect(sheet).not.toContain("<f>SUM(D2:D3)</f>");
    // 金额列认成金额格式(千分位 + 两位小数)
    expect(sheet).toContain('<c r="E2" s="9">');
    expect(sheet).toContain("<f>SUM(E2:E3)</f>");
  });

  test("日期/百分比按类型写值,不是写字符串", () => {
    const sheet = readStoreZip(markdownToXlsx(TABLE_MARKDOWN)).get("xl/worksheets/sheet1.xml")!;
    // 2026-10-31 → 46326(Excel 日期序列号,锚点 2020-01-01 = 43831),样式走日期格式
    expect(sheet).toContain('<c r="F2" s="4"><v>46326</v>');
    // 94.1% → 0.941
    expect(sheet).toContain('<c r="D2" s="5"><v>0.941</v>');
  });

  test("首行只有一个格子时当表名,下一行才是表头", () => {
    const markdown = `| 上月对比 | | | | |
| 序号 | 车间 | 次数 | 金额(元) |
| 1 | 一号 | 50 | 11,200.00 |`;
    const tables = extractMarkdownTables(markdown);
    expect(tables[0]!.sheetName).toBe("上月对比");
    expect(tables[0]!.headers).toEqual(["序号", "车间", "次数", "金额(元)"]);
    expect(tables[0]!.rows).toHaveLength(1);
    // 表头挪正后,金额列的格式识别才生效
    expect(readStoreZip(markdownToXlsx(markdown)).get("xl/worksheets/sheet1.xml")).toContain('<c r="D2" s="9">');
  });

  test("多表 → 多 sheet,名字不重复", () => {
    const twoTables = `${TABLE_MARKDOWN}\n\n${TABLE_MARKDOWN}`;
    const files = readStoreZip(markdownToXlsx(twoTables));
    expect(files.has("xl/worksheets/sheet2.xml")).toBe(true);
    const workbook = files.get("xl/workbook.xml")!;
    expect(workbook).toContain('name="巡检统计"');
    expect(workbook).toContain('name="巡检统计(2)"');
    // 打开即重算:合计公式不依赖任何缓存值
    expect(workbook).toContain('fullCalcOnLoad="1"');
  });

  test("首行表头加粗 + 底纹 + 冻结", () => {
    const files = readStoreZip(markdownToXlsx(TABLE_MARKDOWN));
    expect(files.get("xl/styles.xml")).toContain("<b/>");
    expect(files.get("xl/styles.xml")).toContain('patternType="solid"');
    expect(files.get("xl/worksheets/sheet1.xml")).toContain('state="frozen"');
  });
});

describe("markdown-to-docx", () => {
  test("公文格式的关键属性都在", () => {
    const markdown = `# 设备巡检总结\n\n## 一、总体情况\n\n本季度完成巡检 148 次,设备运行率 96.4%。\n\n${TABLE_MARKDOWN}`;
    const files = readStoreZip(markdownToDocx(markdown));
    const doc = files.get("word/document.xml")!;
    expect(doc).toContain("黑体"); // 文题与二级标题
    expect(doc).toContain('w:sz w:val="32"'); // 文题三号
    expect(doc).toContain('w:firstLineChars="200"'); // 首行缩进 2 字符
    expect(doc).toContain('w:line="360"'); // 1.5 倍行距
    expect(doc).toContain("<w:tblHeader/>"); // 跨页重复表头
    expect(doc).toContain("insideH");
    expect(doc).toContain("insideV");
    // 一级标题四号、样式表里挂着 outlineLvl(导航窗格能认出标题层级)
    const styles = files.get("word/styles.xml")!;
    expect(styles).toContain('w:sz w:val="28"');
    expect(styles).toContain('w:outlineLvl w:val="0"');
  });

  test("文题只出现一次(H1 不与文题重复)", () => {
    const doc = readStoreZip(markdownToDocx("# 季度总结\n\n正文。")).get("word/document.xml")!;
    expect(doc.match(/季度总结/g)).toHaveLength(1);
  });

  test("XML 特殊字符被转义,不会破坏文档", () => {
    const doc = readStoreZip(markdownToDocx("A & B <script> \"quoted\"")).get("word/document.xml")!;
    expect(doc).toContain("&amp;");
    expect(doc).toContain("&lt;script&gt;");
    expect(doc).not.toContain("<script>");
  });

  test("空回答也产出可打开的包(不抛错)", () => {
    const files = readStoreZip(markdownToDocx(""));
    expect(files.get("word/document.xml")).toContain("<w:body>");
  });

  test("代码块用等宽字体,不被当成正文缩进", () => {
    const doc = readStoreZip(markdownToDocx("```\nconst a = 1;\n```")).get("word/document.xml")!;
    expect(doc).toContain("Courier New");
    expect(doc).not.toContain('w:firstLineChars="200"');
  });
});
