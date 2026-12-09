// files/legacy-xls.test.ts — Excel 97-2003(.xls/.et)抽取回归
//
// 本文件最重要的一条是"SST 跨 CONTINUE 段的编码切换":BIFF8 把共享字符串表切成
// 主记录 + 若干 CONTINUE,字符串的字符数组若正好被切断,新 CONTINUE 的首字节会
// 重新给出"单字节还是双字节"标志。少处理这一步,中文表格全是乱码,而数字与英文
// 依然正确——是最容易蒙混过关的一类 bug,所以用手工构造的字节单独锁住。
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { extractLegacyXlsText } from "./legacy-xls";
import {
  SstReader,
  decodeRk,
  excelSerialToText,
  formatCellNumber,
  indexBiffRecords,
  isDateFormatCode,
  parseSstSegments,
} from "./legacy-xls";

const FIXTURES = join(import.meta.dir, "__fixtures__");

/** 拼一个 XLUnicodeRichExtendedString 的头部:cch(u16) + flags(u8)。 */
function stringHead(cch: number, flags: number): Buffer {
  const buf = Buffer.alloc(3);
  buf.writeUInt16LE(cch, 0);
  // flags 在 cch 之后的第 3 个字节(0 基索引 2)——写成索引 1 会覆盖 cch 高字节。
  buf.writeUInt8(flags, 2);
  return buf;
}

function sstHeader(unique: number): Buffer {
  const buf = Buffer.alloc(8);
  buf.writeUInt32LE(unique, 0);
  buf.writeUInt32LE(unique, 4);
  return buf;
}

describe("SST 共享字符串表", () => {
  test("单段:中文双字节字符串", () => {
    const text = "设备台账";
    const seg = Buffer.concat([
      sstHeader(1),
      stringHead(text.length, 0x01),
      Buffer.from(text, "utf16le"),
    ]);
    expect(parseSstSegments([seg])).toEqual([text]);
  });

  test("跨 CONTINUE:字符数组被切断后,新段首字节的编码标志必须重读", () => {
    // 5 个字符 "巡检报告单",前 3 个放在主记录,后 2 个放在 CONTINUE。
    const full = "巡检报告单";
    const head = Buffer.concat([sstHeader(1), stringHead(full.length, 0x01)]);
    const firstHalf = Buffer.from(full.slice(0, 3), "utf16le");
    const secondHalf = Buffer.from(full.slice(3), "utf16le");
    // CONTINUE 段:1 字节标志(0x01 = 双字节) + 剩余字符。
    const cont = Buffer.concat([Buffer.from([0x01]), secondHalf]);
    expect(parseSstSegments([Buffer.concat([head, firstHalf]), cont])).toEqual([full]);
  });

  test("跨 CONTINUE:后半段切回单字节编码也要跟随", () => {
    // 前 2 个字符双字节,BBC 段改成单字节(cp1252 区)。
    const head = Buffer.concat([sstHeader(1), stringHead(5, 0x01)]);
    const firstHalf = Buffer.from("中文", "utf16le");
    const cont = Buffer.concat([Buffer.from([0x00]), Buffer.from("abc", "latin1")]);
    expect(parseSstSegments([Buffer.concat([head, firstHalf]), cont])).toEqual(["中文abc"]);
  });

  test("富文本(cRun)与注音(cbExtRst)附加数据要被正确跳过", () => {
    const text = "标题";
    const rich = Buffer.concat([
      sstHeader(1),
      stringHead(text.length, 0x09), // bit0 双字节 + bit3 富文本
      Buffer.from([0x01, 0x00]), // cRun = 1
      Buffer.from(text, "utf16le"),
      Buffer.alloc(4), // 1 个 run:4 字节
    ]);
    expect(parseSstSegments([rich])).toEqual([text]);
  });

  test("unique 数量声称很大但数据不够时,读到哪算哪不越界", () => {
    const seg = Buffer.concat([sstHeader(999), stringHead(1, 0x01), Buffer.from("A", "utf16le")]);
    expect(parseSstSegments([seg])).toEqual(["A"]);
  });

  test("空输入返回空数组", () => {
    expect(parseSstSegments([])).toEqual([]);
    expect(parseSstSegments([Buffer.alloc(4)])).toEqual([]);
  });

  test("SstReader 跳过指定字节数(rgRun / ExtRst)", () => {
    const reader = new SstReader([Buffer.from([1, 2, 3, 4, 5, 6])], 0);
    reader.skip(4);
    expect(reader.readUInt8()).toBe(5);
  });
});

describe("RK 压缩数值解码", () => {
  test("整数形态:高位存 30 位有符号整数", () => {
    // (500 << 2) | 0x02
    expect(decodeRk((500 << 2) | 0x02)).toBe(500);
  });

  test("负数整数不能被读成十亿级正数", () => {
    // 编码规则:value << 2 | 0x02。算术右移还原时符号必须跟着回来。
    expect(decodeRk((((-25 << 2) | 0x02) >>> 0))).toBe(-25);
    expect(decodeRk((((-1 << 2) | 0x02) >>> 0))).toBe(-1);
  });

  test("bit0 置位表示原值已乘 100", () => {
    expect(decodeRk(((1234 << 2) | 0x02 | 0x01) >>> 0)).toBe(12.34);
  });

  test("double 形态:高 32 位落在低 30 位", () => {
    // 只有高 32 位最低 2 位为 0 的 double 才能无损存进 RK,1.5 正好满足。
    const buf = Buffer.alloc(8);
    buf.writeDoubleLE(1.5, 0);
    const high = buf.readUInt32LE(4);
    expect(high & 0x03).toBe(0);
    expect(decodeRk(high >>> 0)).toBe(1.5);
  });
});

describe("数值与日期格式化", () => {
  test("整数不带小数点,浮点削掉累计误差", () => {
    expect(formatCellNumber(36)).toBe("36");
    expect(formatCellNumber(0.1 + 0.2)).toBe("0.3");
    expect(formatCellNumber(-7.5)).toBe("-7.5");
    expect(formatCellNumber(Number.NaN)).toBe("");
  });

  test("序列值转日期:2026-01-15", () => {
    // Excel 1900 系统里 2026-01-15 的序列值。
    expect(excelSerialToText(46037)).toBe("2026-01-15");
  });

  test("带时间的序列值输出到分钟", () => {
    expect(excelSerialToText(46037.5)).toBe("2026-01-15 12:00");
  });

  test("1904 日期系统按补偿值换算", () => {
    // 同一序列值在 1904 系统里比 1900 系统晚 1462 天。
    expect(excelSerialToText(44575, true)).toBe("2026-01-15");
  });

  test("超出合理年份范围时原样显示数字,不硬转", () => {
    expect(excelSerialToText(1)).toBe("1");
    expect(excelSerialToText(0)).toBe("0");
  });

  test("自定义格式串是否为日期", () => {
    expect(isDateFormatCode("yyyy-mm-dd")).toBe(true);
    expect(isDateFormatCode("m月d日")).toBe(true);
    expect(isDateFormatCode("0.00%")).toBe(false);
    expect(isDateFormatCode('#,##0.00')).toBe(false);
    // 颜色/条件段里的字母不该被误判成日期占位符。
    expect(isDateFormatCode("[Red]#,##0")).toBe(false);
  });
});

describe("BIFF 记录索引", () => {
  test("按 4 字节头切分,长度溢出即停止", () => {
    const buf = Buffer.from([
      0x09, 0x08, 0x04, 0x00, 1, 2, 3, 4, // BOF, len 4
      0x0a, 0x00, 0x02, 0x00, 9, 9, // EOF, len 2
      0xff, 0xff, 0xff, 0xff, // 长度溢出,应中止
    ]);
    const records = indexBiffRecords(buf);
    expect(records).toHaveLength(2);
    expect(records[0].type).toBe(0x0809);
    expect(records[1].type).toBe(0x000a);
  });
});

describe("真实 .xls 抽取", () => {
  const text = extractLegacyXlsText(join(FIXTURES, "sample-sheet.xls"));

  test("中文表头与内容均正确(证明 SST 跨 CONTINUE 解对)", () => {
    expect(text).toContain("编号");
    expect(text).toContain("设备名称");
    expect(text).toContain("二号楼配电柜第1号回路");
    expect(text).toContain("张伟");
  });

  test("日期列格式化成人能读的形态,不是序列数字", () => {
    expect(text).toMatch(/2026-01-\d{2}/);
    expect(text).not.toContain("46037");
  });

  test("输出是 markdown 表格,首行作表头", () => {
    expect(text).toContain("| 编号 | 设备名称 | 责任人 | 检查日期 | 负载率 |");
    expect(text).toContain("| --- | --- | --- | --- | --- |");
  });

  test("400 行数据全部在,按 200 行分段并标注区间", () => {
    expect(text).toContain("DW0001");
    expect(text).toContain("DW0400");
    expect(text).toContain("第 1-200 行 / 共 400 行");
    expect(text).toContain("第 201-400 行 / 共 400 行");
  });

  test("sheet 名来自 BOUNDSHEET 记录", () => {
    expect(text).toContain("## sheet_source");
  });

  test(".et 与 .xls 同格式,输出一致", () => {
    const et = extractLegacyXlsText(join(FIXTURES, "sample-sheet.et"));
    expect(et).toBe(text);
  });

  test("进度回调覆盖首尾", () => {
    const seen: Array<[number, number]> = [];
    extractLegacyXlsText(join(FIXTURES, "sample-sheet.xls"), (done, total) => seen.push([done, total]));
    expect(seen.length).toBeGreaterThan(0);
    expect(seen[0][0]).toBe(0);
    expect(seen[seen.length - 1][0]).toBe(seen[seen.length - 1][1]);
  });

  test("非 Excel 内容返回空串", () => {
    expect(extractLegacyXlsText(join(FIXTURES, "sample-word.doc"))).toBe("");
  });
});
