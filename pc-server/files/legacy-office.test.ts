// files/legacy-office.test.ts — Word 97-2003(.doc/.wps)与 PowerPoint 97-2003(.ppt)抽取回归
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { LEGACY_OFFICE_RE, LEGACY_PPT_RE, LEGACY_WORD_RE, isExtractableDocument } from "./index";
import { cleanWordText, extractLegacyPptText, extractLegacyWordText, readPlcPcd } from "./legacy-office";

const FIXTURES = join(import.meta.dir, "__fixtures__");

describe("Word 97-2003 正文抽取", () => {
  const text = extractLegacyWordText(join(FIXTURES, "sample-word.doc"));

  test("中文正文按 piece table 正确还原", () => {
    expect(text).toContain("内网设备巡检报告");
    expect(text).toContain("配电柜");
    expect(text).toContain("接线松动、标签脱落、温升偏高");
    expect(text).toContain("整改建议");
  });

  test("表格单元格沿用 \\x07 → 制表符,与安卓提取器的表格语义一致", () => {
    expect(text).toContain("楼栋\t设备数\t异常数");
    expect(text).toContain("二号楼\t16\t2");
  });

  test("连发的 \\x07 是行结束,表格按行拆开而不是压成一行", () => {
    // Word 里单元格结束和行结束都是 \x07:单发=单元格,连发=整行结束。
    // 不拆的话整张表挤成一行,行列关系全丢。
    expect(text).toMatch(/异常数\n一号楼\t20\t0/);
    expect(text).toMatch(/二号楼\t16\t2\n/);
  });

  test("段落边界是换行,标题与正文不粘连", () => {
    expect(text).toContain("内网设备巡检报告\n");
    expect(text.split("\n").length).toBeGreaterThan(3);
  });

  test(".wps 与 .doc 是同一容器格式,输出必须一致", () => {
    // WPS 文字保存的 .wps 就是 OLE 里的 WordDocument 流,不该有任何差异。
    const wps = extractLegacyWordText(join(FIXTURES, "sample-word.wps"));
    expect(wps).toBe(text);
  });

  test("非 Word 内容返回空串而不是抛异常", () => {
    expect(extractLegacyWordText(join(FIXTURES, "sample-sheet.xls"))).toBe("");
  });
});

describe("Word 控制字符与域代码清理", () => {
  test("域代码丢弃、域结果保留", () => {
    // Word 的域:\x13 代码 \x14 结果 \x15。页码域之类的代码段不能进正文。
    const raw = "合计\x13 PAGE \\* MERGEFORMAT \x14 12 \x15页";
    expect(cleanWordText(raw)).toBe("合计 12 页");
  });

  test("表格标记与分页符转成制表符/换行", () => {
    expect(cleanWordText("甲\x07乙")).toBe("甲\t乙");
    // 行结束是连发的 \x07:第二个转行尾,前面的尾随制表符被清掉。
    expect(cleanWordText("甲\x07乙\x07\x07丙")).toBe("甲\t乙\n丙");
    expect(cleanWordText("第一页\x0c第二页")).toBe("第一页\n第二页");
    expect(cleanWordText("上行\x0b下行")).toBe("上行\n下行");
  });

  test("图片锚点等 C0 控制字符被丢弃", () => {
    expect(cleanWordText("前\x01后")).toBe("前后");
    expect(cleanWordText("前\x08后")).toBe("前后");
  });

  test("连续空行压成一段间隔", () => {
    expect(cleanWordText("甲\r\r\r\r乙")).toBe("甲\n\n乙");
  });
});

describe("Clx 片段表定位", () => {
  test("跳过 Prc 后取出 Pcdt 主体", () => {
    // Prc: 01 + cbGrpprl(小端 2 字节) + 数据;Pcdt: 02 + lcb(小端 4 字节) + PlcPcd
    const prc = Buffer.from([0x01, 0x02, 0x00, 0xaa, 0xbb]);
    const plcPcd = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00]);
    const pcdt = Buffer.concat([Buffer.from([0x02, 0x08, 0x00, 0x00, 0x00]), plcPcd]);
    expect(readPlcPcd(Buffer.concat([prc, pcdt]))).toEqual(plcPcd);
  });

  test("没有 Pcdt(全是 Prc 或空)返回 null", () => {
    expect(readPlcPcd(Buffer.alloc(0))).toBeNull();
    expect(readPlcPcd(Buffer.from([0x01, 0x00, 0x00]))).toBeNull();
  });
});

describe("PowerPoint 97-2003 抽取", () => {
  const text = extractLegacyPptText(join(FIXTURES, "sample-deck.ppt"));

  test("三页正文都在", () => {
    expect(text).toContain("储能电站季度运行分析");
    expect(text).toContain("累计充电量 1280 万千瓦时");
    expect(text).toContain("开展电池簇均衡维护");
  });

  test("按 Slide 容器分节,不是一坨连续文本", () => {
    expect(text).toContain("## Slide 1");
    expect(text).toContain("## Slide 2");
    expect(text).toContain("## Slide 3");
  });

  test("母版占位符文本必须被排除", () => {
    // MainMaster 里存着 "Click to edit Master title style" 这类模板话。
    // 不排除的话,4 页中文讲稿会被几十行英文占位符淹没(这条踩过)。
    expect(text).not.toContain("Click to edit Master");
    expect(text).not.toContain("Second level");
  });

  test("标题与正文是两行,不粘连", () => {
    expect(text).toContain("储能电站季度运行分析\n汇报单位");
  });

  test("非 PPT 内容返回空串", () => {
    expect(extractLegacyPptText(join(FIXTURES, "sample-word.doc"))).toBe("");
  });
});

describe("老 Office 扩展名分派", () => {
  test("五个扩展名都进入可提取集合", () => {
    for (const ext of ["doc", "wps", "ppt", "xls", "et"]) {
      expect(LEGACY_OFFICE_RE.test(`报告.${ext}`)).toBe(true);
      expect(isExtractableDocument({ fileName: `报告.${ext}`, mime: "application/octet-stream" })).toBe(true);
    }
  });

  test("按容器族分流:.wps 走 Word,.et 走 Excel", () => {
    expect(LEGACY_WORD_RE.test("合同.WPS")).toBe(true);
    expect(LEGACY_PPT_RE.test("讲稿.ppt")).toBe(true);
    expect(LEGACY_OFFICE_RE.test("说明.docx")).toBe(false);
    expect(LEGACY_OFFICE_RE.test("说明.txt")).toBe(false);
  });

  test("扩展名大小写不敏感(Windows 上 \\*.DOC 很常见)", () => {
    expect(isExtractableDocument({ fileName: "报告.DOC", mime: "" })).toBe(true);
    expect(isExtractableDocument({ fileName: "台账.ET", mime: "" })).toBe(true);
  });
});
