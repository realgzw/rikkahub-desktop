// files/legacy-xls.ts — Excel 97-2003(.xls/.et)全文提取
//
// 为什么不引 sheetjs:与 xlsx.ts 同一理由(见该文件头注)——只要文本与表格结构,
// 不要公式引擎/样式渲染,而 xls 侧还多一层顾虑:社区版历史上出过解析类 CVE,
// 内网工具不该为此背包袱。手写读取器的可控面只有"我们真的用到的记录类型"。
//
// 格式要点(MS-XLS):
//   - 整个工作簿是一条记录流:每条 4 字节头(类型 u16 + 长度 u16)+ 数据。
//   - BOUNDSHEET 给出工作表名与该表 BOF 的流内偏移,按偏移定位即可,不必顺序扫描。
//   - 字符串集中在 SST(共享字符串表)里,单元格用 LABELSST 存索引。SST 常被切成
//     主记录 + 若干 CONTINUE 记录。⚠️ 关键坑:字符串的字符数组跨到 CONTINUE 时,
//     新记录的首字节会重新给出"单字节还是双字节"标志——不处理这一条,中文全是乱码。
//     Apache POI 的 SSTDeserializer 就是为这件事存在的,本文件的 SstReader 同理。
//   - 数值有三种存法:NUMBER(IEEE double)、RK(压缩的 int/double)、MULRK(批量 RK)。
//
// .et 与 .xls 是同一格式:WPS 表格保存的 .et 就是 BIFF8 工作簿,流名可能是
// Workbook 也可能是 WpsWorkbook,依次尝试即可。

import { withOleFile } from "./ole";
import { decodeLegacyAnsi } from "./legacy-office";

const MAX_OUTPUT_CHARS = 100 * 1024 * 1024;
/** 记录条数上限:60 万行的表也就十几万条记录,再多多半是损坏文件。 */
const MAX_RECORDS = 800_000;
/** SST 字符串条数上限(防损坏文件把 unique 报成天量)。 */
const MAX_SST_STRINGS = 400_000;

const REC_EOF = 0x000a;
const REC_DATEMODE = 0x0022;
const REC_BOUNDSHEET = 0x0085;
const REC_SST = 0x00fc;
const REC_CONTINUE = 0x003c;
const REC_LABELSST = 0x00fd;
const REC_LABEL = 0x0204;
const REC_NUMBER = 0x0203;
const REC_RK = 0x027e;
const REC_MULRK = 0x00bd;
const REC_FORMULA = 0x0006;
const REC_STRING = 0x0207;
const REC_BOOLERR = 0x0205;
const REC_XF = 0x00e0;
const REC_FORMAT = 0x041e;

/** 每段行数,与 xlsx.ts 保持一致——模型在两份实现上看到的分段粒度应当一致。 */
const ROWS_PER_CHUNK = 200;
/** 每段列数上限,同 xlsx.ts。 */
const MAX_COLS = 50;
const MAX_CELL_CHARS = 2000;

interface BiffRecord {
  type: number;
  dataStart: number;
  dataEnd: number;
}

/** 建记录索引。只记起止,不解数据——大表的记录开销量级与文件长度线性相关。 */
export function indexBiffRecords(buf: Buffer): BiffRecord[] {
  const out: BiffRecord[] = [];
  let off = 0;
  while (off + 4 <= buf.length && out.length < MAX_RECORDS) {
    const type = buf.readUInt16LE(off);
    const len = buf.readUInt16LE(off + 2);
    if (type === 0 && len === 0) break;
    const dataStart = off + 4;
    const dataEnd = dataStart + len;
    if (dataEnd > buf.length) break;
    out.push({ type, dataStart, dataEnd });
    off = dataEnd;
  }
  return out;
}

// ── SST 读取器 ──────────────────────────────────────────────────────────
//
// segments = SST 主记录的数据 + 紧随其后的 CONTINUE 记录数据。
// 头部字段(cch/flags/统计)按裸字节跨段读;字符数组跨段时必须重读编码标志,
// 这是本类与"把 segments 拼成一个 Buffer"做法的唯一实质差别。
export class SstReader {
  private segs: Buffer[];
  private seg = 0;
  private pos = 0;

  constructor(segments: Buffer[], startOffset = 0) {
    this.segs = segments.filter((s) => s.length > 0);
    if (this.segs.length > 0) this.pos = Math.min(startOffset, this.segs[0].length);
  }

  private rawByte(): number | null {
    while (this.seg < this.segs.length && this.pos >= this.segs[this.seg].length) {
      this.seg += 1;
      this.pos = 0;
    }
    if (this.seg >= this.segs.length) return null;
    return this.segs[this.seg][this.pos++];
  }

  readUInt8(): number | null {
    return this.rawByte();
  }

  readUInt16(): number | null {
    const lo = this.rawByte();
    const hi = this.rawByte();
    if (lo === null || hi === null) return null;
    return lo | (hi << 8);
  }

  readUInt32(): number | null {
    const a = this.rawByte();
    const b = this.rawByte();
    const c = this.rawByte();
    const d = this.rawByte();
    if (a === null || b === null || c === null || d === null) return null;
    return (a | (b << 8) | (c << 16) | (d << 24)) >>> 0;
  }

  /** 跳过 n 字节(rgRun / ExtRst 用),跨段但不重读编码标志。 */
  skip(n: number): void {
    let left = n;
    while (left > 0 && this.seg < this.segs.length) {
      const seg = this.segs[this.seg];
      const avail = seg.length - this.pos;
      if (avail <= 0) { this.seg += 1; this.pos = 0; continue; }
      const take = Math.min(left, avail);
      this.pos += take;
      left -= take;
    }
  }

  /** 读 cch 个字符。high=双字节(UTF-16LE),否则单字节(代码页)。 */
  readChars(cch: number, high: boolean): string {
    const parts: string[] = [];
    let remaining = cch;
    let curHigh = high;
    while (remaining > 0) {
      if (this.seg >= this.segs.length) break;
      const seg = this.segs[this.seg];
      if (this.pos >= seg.length) {
        this.seg += 1;
        this.pos = 0;
        if (this.seg >= this.segs.length) break;
        // 进入新 CONTINUE 段:首字节是剩余字符的编码标志。
        const flag = this.segs[this.seg][this.pos];
        curHigh = (flag & 0x01) !== 0;
        this.pos += 1;
        continue;
      }
      const avail = seg.length - this.pos;
      const bytesPerChar = curHigh ? 2 : 1;
      const canTake = Math.floor(avail / bytesPerChar);
      if (canTake <= 0) {
        // 段尾只剩半个双字节字符。规范禁止切断字符,损坏文件才出现;按单字节收下。
        if (avail > 0) {
          parts.push(seg.subarray(this.pos, this.pos + avail).toString("latin1"));
          remaining -= avail;
        }
        this.pos = seg.length;
        continue;
      }
      const take = Math.min(remaining, canTake);
      const chunk = seg.subarray(this.pos, this.pos + take * bytesPerChar);
      parts.push(curHigh ? chunk.toString("utf16le") : decodeLegacyAnsi(chunk));
      this.pos += take * bytesPerChar;
      remaining -= take;
    }
    return parts.join("");
  }
}

/** 解析 SST 主记录(含 CONTINUE),返回共享字符串数组。 */
export function parseSstSegments(segments: Buffer[]): string[] {
  if (segments.length === 0 || segments[0].length < 8) return [];
  const unique = segments[0].readUInt32LE(4);
  const count = Math.min(unique, MAX_SST_STRINGS);
  const reader = new SstReader(segments, 8);
  const out: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const cch = reader.readUInt16();
    const flags = reader.readUInt8();
    if (cch === null || flags === null) break;
    const high = (flags & 0x01) !== 0;
    const extSt = (flags & 0x04) !== 0;
    const richSt = (flags & 0x08) !== 0;
    let cRun = 0;
    let cbExtRst = 0;
    if (richSt) cRun = reader.readUInt16() ?? 0;
    if (extSt) cbExtRst = reader.readUInt32() ?? 0;
    const text = reader.readChars(cch, high);
    if (richSt) reader.skip(cRun * 4);
    if (extSt) reader.skip(cbExtRst);
    out.push(text);
  }
  return out;
}

// ── 数值与日期 ──────────────────────────────────────────────────────────

/** RK 值解码:低 2 位是标志(bit0=×100,bit1=整数),其余 30 位是数值或 double 高 32 位。 */
export function decodeRk(rk: number): number {
  const isInt = (rk & 0x02) !== 0;
  let value: number;
  if (isInt) {
    // 有符号 30 位整数:先右移再按符号处理,避免把负数读成 10 亿级正数。
    value = (rk | 0) >> 2;
  } else {
    const buf = Buffer.alloc(8);
    buf.writeUInt32LE((rk & 0xfffffffc) >>> 0, 4);
    value = buf.readDoubleLE(0);
  }
  if ((rk & 0x01) !== 0) value /= 100;
  return value;
}

export function formatCellNumber(value: number): string {
  if (!Number.isFinite(value)) return "";
  if (Number.isInteger(value) && Math.abs(value) < 1e15) return String(value);
  // 浮点显示抖动的典型来源是 0.1+0.2 这类累加,6 位小数足够覆盖金额与比例。
  const rounded = Math.round(value * 1e6) / 1e6;
  return String(rounded);
}

/** Excel 序列值转日期文本。1900 系统以 1899-12-30 为 0 点(已含 1900 非闰年补偿)。 */
export function excelSerialToText(serial: number, date1904 = false): string {
  if (!Number.isFinite(serial) || serial <= 0) return formatCellNumber(serial);
  const days = date1904 ? serial + 1462 : serial;
  const epochMs = Math.round((days - 25569) * 86_400_000);
  const d = new Date(epochMs);
  if (Number.isNaN(d.getTime())) return formatCellNumber(serial);
  const y = d.getUTCFullYear();
  if (y < 1900 || y > 2200) return formatCellNumber(serial);
  const pad = (n: number) => String(n).padStart(2, "0");
  const datePart = `${y}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  const hasTime = Math.abs(serial % 1) > 1e-9;
  if (!hasTime) return datePart;
  return `${datePart} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

/** Excel 内置日期格式 id(14-22 区域日期/时间,45-47 时间时长)。 */
const BUILTIN_DATE_IDS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 45, 46, 47]);

/** 自定义格式串是否表示日期:去掉引号内文字与 [颜色]/[条件] 后再看有没有日期占位符。 */
export function isDateFormatCode(code: string): boolean {
  const stripped = code
    .replace(/"[^"]*"/g, "")
    .replace(/\[[^\]]*\]/g, "")
    .replace(/\\./g, "");
  return /[ymdhs]/i.test(stripped) && !/^[#0.,%\s]*$/.test(stripped);
}

// ── 单元格收集与渲染 ────────────────────────────────────────────────────

type SheetCells = Map<number, Map<number, string>>;

function colLetter(col: number): string {
  let s = "";
  let n = col;
  do {
    s = String.fromCharCode(65 + (n % 26)) + s;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return s;
}

function renderSheet(name: string, cells: SheetCells): string {
  const rowNumbers = [...cells.keys()].sort((a, b) => a - b);
  if (rowNumbers.length === 0) return "";
  // 列集合取全表并集,保证每行列数一致(否则 markdown 表格会错位)。
  const colSet = new Set<number>();
  for (const row of cells.values()) for (const col of row.keys()) colSet.add(col);
  const cols = [...colSet].sort((a, b) => a - b).slice(0, MAX_COLS);
  if (cols.length === 0) return "";

  const textOf = (row: number, col: number): string => {
    const v = cells.get(row)?.get(col) ?? "";
    return v.length > MAX_CELL_CHARS ? `${v.slice(0, MAX_CELL_CHARS)}…` : v;
  };

  // 首行当表头是 Excel 的通行约定;若首行只有一个非空单元格而表体多列,
  // 视为"无表头"的流水账,改用列字母,免得把第一条数据顶成表头。
  const firstRow = rowNumbers[0];
  const firstRowFilled = cols.filter((c) => textOf(firstRow, c) !== "").length;
  const hasHeader = firstRowFilled >= 2;

  const header = hasHeader
    ? cols.map((c) => textOf(firstRow, c) || colLetter(c))
    : cols.map((c) => colLetter(c));
  const bodyRows = hasHeader ? rowNumbers.slice(1) : rowNumbers;

  const lines: string[] = [`## ${name || "Sheet"}`, ""];
  const chunks: string[] = [];
  for (let start = 0; start < Math.max(bodyRows.length, 1); start += ROWS_PER_CHUNK) {
    const slice = bodyRows.slice(start, start + ROWS_PER_CHUNK);
    const block: string[] = [];
    block.push(`| ${header.join(" | ")} |`);
    block.push(`| ${header.map(() => "---").join(" | ")} |`);
    for (const row of slice) {
      block.push(`| ${cols.map((c) => textOf(row, c).replace(/\|/g, "\\|").replace(/\n/g, " ")).join(" | ")} |`);
    }
    if (bodyRows.length > ROWS_PER_CHUNK) {
      const from = start + 1;
      const to = start + slice.length;
      chunks.push(`[${name || "Sheet"} · 第 ${from}-${to} 行 / 共 ${bodyRows.length} 行]\n\n${block.join("\n")}`);
    } else {
      chunks.push(block.join("\n"));
    }
  }
  lines.push(chunks.join("\n\n"));
  return lines.join("\n");
}

// ── 主流程 ──────────────────────────────────────────────────────────────

interface SheetInfo {
  name: string;
  offset: number;
}

function lowerBoundByOffset(records: BiffRecord[], offset: number): number {
  let lo = 0;
  let hi = records.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    // 记录头 4 字节在 dataStart 之前。
    if (records[mid].dataStart - 4 < offset) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function extractLegacyXlsText(
  path: string,
  onProgress?: (done: number, total: number) => void,
): string {
  return withOleFile(path, (ole) => {
    // BIFF8 用 Workbook,BIFF5 用 Book;WPS 表格两类流名都见过。
    const book = ole.readFirstStream(["Workbook", "Book", "WpsWorkbook", "EtWorkbook"]);
    if (!book) return "";
    const buf = book.data;
    const records = indexBiffRecords(buf);
    if (records.length === 0) return "";

    // 全局子流:BOF 到第一个 EOF,里面是 BOUNDSHEET / SST / XF / FORMAT / DATEMODE。
    const sheets: SheetInfo[] = [];
    /** XF 记录里的 numFmtId,下标即单元格记录的 ixfe。 */
    const xfNumFmts: number[] = [];
    const customFmtIsDate = new Map<number, boolean>();
    let sst: string[] = [];
    let date1904 = false;

    for (let i = 0; i < records.length; i += 1) {
      const rec = records[i];
      if (rec.type === REC_EOF) break;
      if (rec.type === REC_DATEMODE) {
        date1904 = buf.readUInt16LE(rec.dataStart) === 1;
      } else if (rec.type === REC_BOUNDSHEET) {
        const offset = buf.readUInt32LE(rec.dataStart);
        const cch = buf.readUInt8(rec.dataStart + 6);
        const high = (buf.readUInt8(rec.dataStart + 7) & 0x01) !== 0;
        const nameStart = rec.dataStart + 8;
        const nameBytes = Math.min(cch * (high ? 2 : 1), rec.dataEnd - nameStart);
        const name = high
          ? buf.subarray(nameStart, nameStart + nameBytes).toString("utf16le")
          : decodeLegacyAnsi(buf.subarray(nameStart, nameStart + nameBytes));
        sheets.push({ name, offset });
      } else if (rec.type === REC_XF) {
        // XF 的 ifmt 在 offset 2;单元格记录的 ixfe 就是本数组下标。
        xfNumFmts.push(buf.readUInt16LE(rec.dataStart + 2));
      } else if (rec.type === REC_FORMAT) {
        const ifmt = buf.readUInt16LE(rec.dataStart);
        const cch = buf.readUInt16LE(rec.dataStart + 2);
        const high = (buf.readUInt8(rec.dataStart + 4) & 0x01) !== 0;
        const strStart = rec.dataStart + 5;
        const strBytes = Math.min(cch * (high ? 2 : 1), rec.dataEnd - strStart);
        const code = high
          ? buf.subarray(strStart, strStart + strBytes).toString("utf16le")
          : decodeLegacyAnsi(buf.subarray(strStart, strStart + strBytes));
        customFmtIsDate.set(ifmt, isDateFormatCode(code));
      } else if (rec.type === REC_SST) {
        // SST 后面可能跟任意条 CONTINUE,一起交给读取器处理编码切换。
        const segments: Buffer[] = [buf.subarray(rec.dataStart, rec.dataEnd)];
        let j = i + 1;
        while (j < records.length && records[j].type === REC_CONTINUE) {
          segments.push(buf.subarray(records[j].dataStart, records[j].dataEnd));
          j += 1;
        }
        sst = parseSstSegments(segments);
        i = j - 1;
      }
    }

    const isDateXf = (xfIndex: number): boolean => {
      const ifmt = xfNumFmts[xfIndex];
      if (ifmt === undefined) return false;
      if (BUILTIN_DATE_IDS.has(ifmt)) return true;
      return customFmtIsDate.get(ifmt) === true;
    };

    if (sheets.length === 0) return "";

    const parts: string[] = [];
    let produced = 0;
    const total = sheets.length;

    for (let s = 0; s < total; s += 1) {
      const sheet = sheets[s];
      onProgress?.(s, total);
      const start = lowerBoundByOffset(records, sheet.offset);
      if (start >= records.length) continue;
      const cells: SheetCells = new Map();
      const set = (row: number, col: number, text: string) => {
        if (!text) return;
        let line = cells.get(row);
        if (!line) { line = new Map(); cells.set(row, line); }
        line.set(col, text);
      };

      for (let i = start; i < records.length; i += 1) {
        const rec = records[i];
        if (rec.type === REC_EOF) break;
        const at = rec.dataStart;
        const len = rec.dataEnd - at;
        if (rec.type === REC_LABELSST && len >= 10) {
          set(buf.readUInt16LE(at), buf.readUInt16LE(at + 2), sst[buf.readUInt32LE(at + 6)] ?? "");
        } else if (rec.type === REC_LABEL && len >= 9) {
          const cch = buf.readUInt16LE(at + 6);
          const high = (buf.readUInt8(at + 8) & 0x01) !== 0;
          const charsAt = at + 9;
          const bytes = Math.min(cch * (high ? 2 : 1), rec.dataEnd - charsAt);
          const text = high
            ? buf.subarray(charsAt, charsAt + bytes).toString("utf16le")
            : decodeLegacyAnsi(buf.subarray(charsAt, charsAt + bytes));
          set(buf.readUInt16LE(at), buf.readUInt16LE(at + 2), text);
        } else if (rec.type === REC_NUMBER && len >= 14) {
          const xf = buf.readUInt16LE(at + 4);
          const value = buf.readDoubleLE(at + 6);
          set(
            buf.readUInt16LE(at),
            buf.readUInt16LE(at + 2),
            isDateXf(xf) ? excelSerialToText(value, date1904) : formatCellNumber(value),
          );
        } else if (rec.type === REC_RK && len >= 10) {
          const xf = buf.readUInt16LE(at + 4);
          const value = decodeRk(buf.readUInt32LE(at + 6));
          set(
            buf.readUInt16LE(at),
            buf.readUInt16LE(at + 2),
            isDateXf(xf) ? excelSerialToText(value, date1904) : formatCellNumber(value),
          );
        } else if (rec.type === REC_MULRK && len >= 6) {
          const row = buf.readUInt16LE(at);
          const count = Math.floor((len - 6) / 6);
          for (let k = 0; k < count; k += 1) {
            const cellAt = at + 4 + k * 6;
            if (cellAt + 6 > rec.dataEnd) break;
            const col = buf.readUInt16LE(at + 2) + k;
            const xf = buf.readUInt16LE(cellAt);
            const value = decodeRk(buf.readUInt32LE(cellAt + 2));
            set(row, col, isDateXf(xf) ? excelSerialToText(value, date1904) : formatCellNumber(value));
          }
        } else if (rec.type === REC_FORMULA && len >= 20) {
          const row = buf.readUInt16LE(at);
          const col = buf.readUInt16LE(at + 2);
          const xf = buf.readUInt16LE(at + 4);
          const marker = buf.readUInt16LE(at + 12);
          if (marker === 0xffff) {
            // 非数值结果:类型在 +6,字符串结果在紧随其后的 STRING 记录里。
            const kind = buf.readUInt8(at + 6);
            if (kind === 0) {
              const next = records[i + 1];
              if (next && next.type === REC_STRING && next.dataEnd - next.dataStart >= 3) {
                const cch = buf.readUInt16LE(next.dataStart);
                const high = (buf.readUInt8(next.dataStart + 2) & 0x01) !== 0;
                const charsAt = next.dataStart + 3;
                const bytes = Math.min(cch * (high ? 2 : 1), next.dataEnd - charsAt);
                set(row, col, high
                  ? buf.subarray(charsAt, charsAt + bytes).toString("utf16le")
                  : decodeLegacyAnsi(buf.subarray(charsAt, charsAt + bytes)));
              }
            } else if (kind === 1) {
              set(row, col, buf.readUInt8(at + 8) ? "TRUE" : "FALSE");
            }
          } else {
            const value = buf.readDoubleLE(at + 6);
            set(row, col, isDateXf(xf) ? excelSerialToText(value, date1904) : formatCellNumber(value));
          }
        } else if (rec.type === REC_BOOLERR && len >= 8) {
          if (buf.readUInt8(at + 7) === 0) {
            set(buf.readUInt16LE(at), buf.readUInt16LE(at + 2), buf.readUInt8(at + 6) ? "TRUE" : "FALSE");
          }
        }
        if (cells.size > 500_000) break;
      }

      const rendered = renderSheet(sheet.name, cells);
      if (!rendered) continue;
      parts.push(rendered);
      produced += rendered.length;
      if (produced > MAX_OUTPUT_CHARS) break;
    }
    onProgress?.(total, total);
    return parts.join("\n\n");
  });
}
