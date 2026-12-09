// files/legacy-office.ts — Word 97-2003(.doc/.wps)与 PowerPoint 97-2003(.ppt)文本提取
//
// 两种格式都是 OLE2 复合文档(见 ole.ts),解析粒度不同:
//   - Word 的正文不在"记录"里,而是一张 piece table(片段表)。FIB 头给出 Clx 在
//     Table 流里的位置,Clx 里的 PlcPcd 把"字符位置区间"映射到"WordDocument 流里的
//     字节偏移",每段还带一个压缩标志(单字节 cp1252 / 双字节 UTF-16)。中文文档
//     绝大多数是 UTF-16 片段,所以必须按 piece 走,不能简单从某个偏移开始抄字节。
//   - PowerPoint 是记录树(recVer=0xF 表示容器),文本以 TextCharsAtom(UTF-16)与
//     TextBytesAtom(单字节)两种原子存在幻灯片容器里。
//
// .wps 与 .doc 是同一格式:WPS 文字保存的 .wps 就是 OLE 复合文档,正文流叫
// WordDocument(个别老版本叫 WpsDocument),所以同一套解析器两边通用。

import { withOleFile } from "./ole";

/** 单次提取的产出护栏,与 index.ts 的 MAX_EXTRACT_OUTPUT_CHARS 同口径。 */
const MAX_OUTPUT_CHARS = 100 * 1024 * 1024;

/** 文稿片段数上限。正常的 .doc 有几个到几十个 piece,上万说明文件异常。 */
const MAX_PIECES = 20_000;
/** PPT 记录遍历的递归深度上限(容器套容器,正常不超过 6 层)。 */
const MAX_RECORD_DEPTH = 12;

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

// ── 单字节文本解码 ──────────────────────────────────────────────────────
// 老 Office 的"压缩"文本是单字节:西文文档是 cp1252,中文文档可能是 GBK。
// Node 的 Buffer 只有 latin1,遇到 GBK 会变成乱码。TextDecoder 的标准编码表里有
// gbk,拿它试一次:解出 CJK 就采用,否则回落 latin1(cp1252 与 latin1 在文本区
// 基本一致,DOS 之外不会差出问题)。
const gbkDecoder = (() => {
  try { return new TextDecoder("gbk", { fatal: true }); } catch { return null; }
})();

export function decodeLegacyAnsi(bytes: Buffer): string {
  let hasHighByte = false;
  for (let i = 0; i < bytes.length; i += 1) {
    if (bytes[i] >= 0x80) { hasHighByte = true; break; }
  }
  if (!hasHighByte) return bytes.toString("latin1");
  if (gbkDecoder) {
    try {
      const text = gbkDecoder.decode(bytes);
      if (/[\u4e00-\u9fff]/.test(text)) return text;
    } catch { /* 非合法 GBK,落到 latin1 */ }
  }
  return bytes.toString("latin1");
}

// ── Word 97-2003 ────────────────────────────────────────────────────────

/**
 * 从 FIB 里读正文片段并拼接。
 *
 * 关键偏移(Word 97+ FIB,MS-DOC 2.5):
 *   0x0A  flags         bit 9 = fWhichTblStm,决定用 "1Table" 还是 "0Table"
 *   0x4C  ccpText       主文档字符数(不含脚注/页眉)
 *   0x1A2 fcClx         Clx 在 Table 流里的偏移(0x9A + 33×8)
 *   0x1A6 lcbClx        Clx 长度
 */
export function extractLegacyWordText(path: string): string {
  return withOleFile(path, (ole) => {
    const word = ole.readFirstStream(["WordDocument", "WpsDocument", "WpsText"]);
    if (!word) return "";
    const data = word.data;
    // FIB 至少 0x200 字节(Word 97 的 fibRgFcLcb 一直到 0x5A0 附近,取够用即可)。
    if (data.length < 0x200) return "";
    const wIdent = data.readUInt16LE(0);
    // 0xA5EC = Word 97+;0xA5DC = Word 6/95,结构不同,不做猜测性兼容。
    if (wIdent !== 0xa5ec) return "";

    const flags = data.readUInt16LE(0x0a);
    const preferred = (flags & 0x0200) !== 0 ? "1Table" : "0Table";
    const table = ole.readFirstStream([preferred, preferred === "1Table" ? "0Table" : "1Table"]);
    if (!table) return "";

    const ccpText = data.readUInt32LE(0x4c);
    const fcClx = data.readUInt32LE(0x1a2);
    const lcbClx = data.readUInt32LE(0x1a6);
    if (fcClx === 0 || lcbClx === 0) return "";
    if (fcClx + lcbClx > table.data.length) return "";

    const clx = table.data.subarray(fcClx, fcClx + lcbClx);
    const plcPcd = readPlcPcd(clx);
    if (!plcPcd) return "";

    const pieceCount = Math.floor((plcPcd.length - 4) / 12);
    if (pieceCount <= 0) return "";
    // 主文档字符数作为上界:超出部分属于脚注/页眉/文本框,混进正文会干扰阅读。
    const textLimit = ccpText > 0 ? ccpText : Number.MAX_SAFE_INTEGER;

    const parts: string[] = [];
    let produced = 0;
    for (let i = 0; i < Math.min(pieceCount, MAX_PIECES); i += 1) {
      const cpStart = plcPcd.readUInt32LE(i * 4);
      if (cpStart >= textLimit) break;
      const cpEnd = Math.min(plcPcd.readUInt32LE((i + 1) * 4), textLimit);
      const charCount = cpEnd - cpStart;
      if (charCount <= 0) continue;

      // PCD 8 字节:2 字节标志 + 4 字节 fc + 2 字节 prm。
      const pcdAt = (pieceCount + 1) * 4 + i * 8;
      const fcRaw = plcPcd.readUInt32LE(pcdAt + 2);
      const compressed = (fcRaw & 0x40000000) !== 0;
      // 低 30 位是偏移;压缩片段的偏移按"字符"计,需除以 2 换回字节。
      const fc = compressed ? (fcRaw & 0x3fffffff) >>> 1 : (fcRaw & 0x3fffffff);
      if (compressed) {
        const end = Math.min(fc + charCount, data.length);
        if (fc >= end) continue;
        parts.push(decodeLegacyAnsi(data.subarray(fc, end)));
      } else {
        const end = Math.min(fc + charCount * 2, data.length);
        if (fc >= end) continue;
        parts.push(data.subarray(fc, end).toString("utf16le"));
      }
      produced += charCount;
      if (produced > MAX_OUTPUT_CHARS) break;
    }
    return cleanWordText(parts.join(""));
  });
}

/** 在 Clx 里跳过 Prc(格式属性组),取出 Pcdt 的 PlcPcd 主体。 */
export function readPlcPcd(clx: Buffer): Buffer | null {
  let pos = 0;
  while (pos < clx.length) {
    const kind = clx.readUInt8(pos);
    if (kind === 0x01) {
      // Prc:1 字节类型 + 2 字节 cbGrpprl + 数据
      if (pos + 3 > clx.length) return null;
      const size = clx.readUInt16LE(pos + 1);
      pos += 3 + size;
      continue;
    }
    if (kind === 0x02) {
      // Pcdt:1 字节类型 + 4 字节 lcb + PlcPcd
      if (pos + 5 > clx.length) return null;
      const size = clx.readUInt32LE(pos + 1);
      const start = pos + 5;
      return clx.subarray(start, Math.min(start + size, clx.length));
    }
    return null;
  }
  return null;
}

/**
 * Word 正文的控制字符清理。
 * \r 是段落分隔,\x07 是表格单元格/行结束,\x0b 软换行,\x0c 分页,
 * \x13/\x14/\x15 是域代码定界符(代码段要丢,结果段要留)。
 */
export function cleanWordText(input: string): string {
  const out: string[] = [];
  // 0=正文 1=域代码 2=域结果;Word 的域允许嵌套,用栈记录进入时的状态。
  let mode: 0 | 1 | 2 = 0;
  const stack: Array<0 | 1 | 2> = [];
  // 表格的行结束符与单元格结束符是同一种字符(\x07),只能靠"紧跟着又来一个"区分:
  // 单发是单元格(→制表符),连发是整行结束(→换行)。不分的话整张表会被压成一行,
  // 模型读到的是"楼栋 设备数 异常数 一号楼 20 0 …",行列关系全丢。
  let pendingCellEnd = false;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (ch === "\x13") {
      if (mode === 1) {
        // 域代码里再嵌域:整段视作代码,只保留外层状态。
        stack.push(mode);
        continue;
      }
      stack.push(mode);
      mode = 1;
      continue;
    }
    if (ch === "\x14") {
      if (mode === 1) mode = 2;
      continue;
    }
    if (ch === "\x15") {
      mode = stack.pop() ?? 0;
      continue;
    }
    if (mode === 1) continue;
    if (ch === "\r") { out.push("\n"); pendingCellEnd = false; continue; }
    if (ch === "\x07") {
      out.push(pendingCellEnd ? "\n" : "\t");
      pendingCellEnd = true;
      continue;
    }
    pendingCellEnd = false;
    if (ch === "\x0b" || ch === "\x0c") { out.push("\n"); continue; }
    // 其余 C0 控制字符(图片锚点、脚注标记等)一律丢弃。
    const code = ch.charCodeAt(0);
    if (code < 0x20 && ch !== "\n" && ch !== "\t") continue;
    out.push(ch);
  }
  return out.join("").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

// ── PowerPoint 97-2003 ──────────────────────────────────────────────────

const RT_SLIDE = 0x03ee;
const RT_MAIN_MASTER = 0x03f8;
const RT_NOTES = 0x0ff5;
const RT_HANDOUT = 0x0fc9;
const RT_TEXT_CHARS_ATOM = 0x0fa0;
const RT_TEXT_BYTES_ATOM = 0x0fa8;

/**
 * 顶层遍历,挑出真正的幻灯片容器。
 *
 * 不能直接"全流扫文本":PPT 流里除了 Slide,还平铺着 MainMaster(母版)与 Notes(备注页)。
 * 母版里存着"Click to edit Master title style"这类占位符默认文本,一起抽出来会让模型
 * 以为正文就是那堆英文模板话(实测:4 页的中文讲稿被母版文本淹了)。
 * 所以只认 Slide 容器;母版与备注页整棵子树跳过。
 */
function collectSlideRanges(
  buf: Buffer,
  start: number,
  end: number,
  out: Array<{ start: number; end: number }>,
  depth: number,
): void {
  if (depth > 3) return;
  let off = start;
  while (off + 8 <= end) {
    const verInst = buf.readUInt16LE(off);
    const recType = buf.readUInt16LE(off + 2);
    const recLen = buf.readUInt32LE(off + 4);
    const dataStart = off + 8;
    const dataEnd = dataStart + recLen;
    if (dataEnd > end) break;
    const isContainer = (verInst & 0x000f) === 0x000f;
    if (isContainer) {
      if (recType === RT_SLIDE) {
        out.push({ start: dataStart, end: dataEnd });
      } else if (recType !== RT_MAIN_MASTER && recType !== RT_NOTES && recType !== RT_HANDOUT) {
        collectSlideRanges(buf, dataStart, dataEnd, out, depth + 1);
      }
    }
    off = dataEnd;
  }
}

/**
 * 遍历记录树收集文本。容器记录(recVer=0xF)递归,
 * TextCharsAtom(UTF-16)/TextBytesAtom(单字节)取出文本。
 */
function walkPptRecords(buf: Buffer, start: number, end: number, out: string[], depth: number): void {
  if (depth > MAX_RECORD_DEPTH) return;
  let off = start;
  while (off + 8 <= end) {
    const verInst = buf.readUInt16LE(off);
    const recType = buf.readUInt16LE(off + 2);
    const recLen = buf.readUInt32LE(off + 4);
    const dataStart = off + 8;
    const dataEnd = dataStart + recLen;
    if (dataEnd > end) break;
    const isContainer = (verInst & 0x000f) === 0x000f;
    if (isContainer) {
      walkPptRecords(buf, dataStart, dataEnd, out, depth + 1);
    } else if (recType === RT_TEXT_CHARS_ATOM || recType === RT_TEXT_BYTES_ATOM) {
      const bytes = buf.subarray(dataStart, dataEnd);
      const text = recType === RT_TEXT_CHARS_ATOM
        ? bytes.toString("utf16le")
        : decodeLegacyAnsi(bytes);
      if (text.trim()) out.push(text);
    }
    off = dataEnd;
  }
}

/** 段落清理:PowerPoint 用 \r 分段、\x0b 软换行,\x00 是字符串结尾残留。 */
function cleanPptText(input: string): string {
  return input
    .replace(/\r/g, "\n")
    .replace(/[\x00-\x08\x0e-\x1f]/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function extractLegacyPptText(path: string): string {
  return withOleFile(path, (ole) => {
    // WPS 演示的流名与 PowerPoint 不同,依次尝试。
    const doc = ole.readFirstStream([
      "PowerPoint Document",
      "WpsPresentation",
      "PP97_DUALSTORAGE",
    ]);
    if (!doc) return "";
    const buf = doc.data;
    const slideRanges: Array<{ start: number; end: number }> = [];
    collectSlideRanges(buf, 0, buf.length, slideRanges, 0);

    const parts: string[] = [];
    let produced = 0;
    if (slideRanges.length > 0) {
      for (let i = 0; i < slideRanges.length; i += 1) {
        const range = slideRanges[i];
        const collected: string[] = [];
        walkPptRecords(buf, range.start, range.end, collected, 0);
        const body = cleanPptText(collected.join("\n"));
        if (!body) continue;
        // 编号按 Slide 容器的出现序,空页跳过但编号不压缩——第 3 页空着,第 4 页仍是 4。
        const block = `## Slide ${i + 1}\n\n${body}`;
        parts.push(block);
        produced += block.length;
        if (produced > MAX_OUTPUT_CHARS) break;
      }
    } else {
      // 兜底:极老的 PPT 把文本只放在 SlideListWithText 里,没有独立 Slide 容器。
      // 这时退回全流扫描,拿到什么算什么,总比返回空让用户以为文件坏了强。
      const collected: string[] = [];
      walkPptRecords(buf, 0, buf.length, collected, 0);
      const body = cleanPptText(collected.join("\n"));
      if (body) parts.push(body);
    }
    return parts.join("\n\n");
  });
}

/** PPT 抽取是同步重活(整条流扫一遍),给调用方留出让出事件环的钩子。 */
export async function extractLegacyPptTextAsync(path: string): Promise<string> {
  await yieldToEventLoop();
  return extractLegacyPptText(path);
}
