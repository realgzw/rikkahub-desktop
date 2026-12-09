// files/ole.test.ts — OLE2 复合文档读取器回归
//
// 样本是真实文件(由 LibreOffice 生成的 MS Word 97 / Excel 97 二进制),
// 不是手工拼的字节:手工样本只能证明"我按自己的理解写了解析器",
// 真实文件才能证明"解析器理解的是这个格式"。
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { OleFile, OLE_TYPE_STREAM, isOleHeader, withOleFile } from "./ole";

const FIXTURES = join(import.meta.dir, "__fixtures__");

describe("OLE2 容器读取", () => {
  test("识别 Word 97 文档并列出流名", () => {
    withOleFile(join(FIXTURES, "sample-word.doc"), (ole) => {
      const names = ole.streamNames();
      expect(names).toContain("WordDocument");
      // Word 的正文表与格式表固定是这两个之一。
      expect(names.some((n) => n === "0Table" || n === "1Table")).toBe(true);
    });
  });

  test("Excel 97 文档的流名是 Workbook(BIFF8)", () => {
    withOleFile(join(FIXTURES, "sample-sheet.xls"), (ole) => {
      expect(ole.streamNames()).toContain("Workbook");
    });
  });

  test("按名取流:大小与目录项登记一致,且大于 mini 流阈值时走常规 FAT", () => {
    withOleFile(join(FIXTURES, "sample-sheet.xls"), (ole) => {
      const entry = ole.entries().find((e) => e.name === "Workbook");
      expect(entry).toBeDefined();
      expect(entry!.type).toBe(OLE_TYPE_STREAM);
      // 示例工作簿的 Workbook 流远大于 4096 字节,用来验证常规扇区链拼接。
      expect(entry!.size).toBeGreaterThan(4096);
      const data = ole.readStream("Workbook");
      expect(data).not.toBeNull();
      expect(data!.length).toBe(entry!.size);
      // BIFF8 工作簿第一个记录必是 BOF(type 0x0809)。
      expect(data!.readUInt16LE(0)).toBe(0x0809);
    });
  });

  test("流名大小写不敏感(不同生成器写法不一)", () => {
    const ole = new OleFile(join(FIXTURES, "sample-word.doc"));
    try {
      expect(ole.readStream("WordDocument")).not.toBeNull();
      expect(ole.readStream("worddocument")).not.toBeNull();
      expect(ole.readStream("WORDDOCUMENT")).not.toBeNull();
    } finally {
      ole.close();
    }
  });

  test("不存在的流返回 null 而非抛异常", () => {
    withOleFile(join(FIXTURES, "sample-word.doc"), (ole) => {
      expect(ole.readStream("NoSuchStream")).toBeNull();
      expect(ole.readFirstStream(["Nope", "WordDocument"])).not.toBeNull();
    });
  });

  test("非 OLE 文件被签名校验挡下", () => {
    expect(isOleHeader(Buffer.from("这不是 OLE 文档"))).toBe(false);
    expect(isOleHeader(Buffer.alloc(0))).toBe(false);
    // 拿一个已知的文本源文件当"不是 OLE 的东西"。
    expect(() => new OleFile(join(import.meta.dir, "ole.ts"))).toThrow(/signature mismatch/);
  });
});
