// files/xlsx.ts — Excel 工作簿(.xlsx)全文提取
//
// 为什么手写而不是引 sheetjs/exceljs:
//   1. 与 DOCX/PPTX/EPUB 完全同构——xlsx 也是 zip 装一堆 XML,项目已有 ZipFileReader
//      随机访问 + 自研解析惯例,引第三方库会让三套解析模型并存,还多一份 30MB 依赖。
//   2. 我们只要"文本 + 表格结构",不要公式引擎/样式渲染/图表,xlsx 读侧实际只需
//      sharedStrings.xml + worksheets/sheetN.xml + 少量 styles.xml 元信息。
//   3. sheetjs 的社区版对 xlsx 有 CVE 历史,内网工具没必要背这个包袱。
//
// 内存纪律:与 docx/pptx 一致——只解压当前 sheet 的 XML 条目,嵌入图片/图表/宏永不解压。
// 单 sheet 的 XML 通常几 MB(100 万行约 40MB),解析用字符串扫描而非建对象树,
// 解析完即弃。表格再大也不会把整个工作簿展开进内存。
//
// 分段策略(需求:大表要"合理分段",不能一口气塞给模型):
//   - 按 sheet 切大段,按行切小段(默认 200 行/段),每段重复表头;
//   - 单段列数封顶(默认 50 列),超宽表横向续段,避免一行几十列把上下文撑爆;
//   - 每段前打标 [Sheet1 · 第201-400行 / 共1523行],模型能据此回答"第几行是什么";
//   - 总产出有字符护栏,到点截断并注明停在哪,与 PDF 的 100M 字符保险同义。

import { withZipFile, type ZipFileReader } from "./zip-file";

/** 产出字符护栏。数值与 index.ts 的 MAX_EXTRACT_OUTPUT_CHARS 保持一致(PDF 口径),
 *  但在本模块内独立定义——index.ts 会反向 import 本模块的解析器,共享常量会形成循环
 *  依赖,ESM 下走 const 的 TDZ 风险不值得冒。 */
const MAX_EXTRACT_OUTPUT_CHARS = 100 * 1024 * 1024;
/** 横向分段的总列上限:再宽的表(几百列)提取出来对模型也没有信息增益,截断并注明。 */
const MAX_TOTAL_COLS = 200;

/** 每段行数。200 行 × 50 列 ≈ 1 万格,markdown 约 20-30K 字符,单段就能进模型上下文。 */
const DEFAULT_ROWS_PER_CHUNK = 200;
/** 每段列数上限。财报/台账常见 20-40 列,50 列覆盖绝大多数场景。 */
const DEFAULT_MAX_COLS = 50;
/** 单元格文本护栏:单格 2000 字符以上基本都是备注/长文本,截断避免单格独占一段。 */
const MAX_CELL_CHARS = 2000;

/** Excel 内置日期格式 numFmtId(14-22 区域日期/时间,45-47 时间时长)。 */
const BUILTIN_DATE_NUMFMT_IDS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 45, 46, 47]);

export interface XlsxSheetInfo {
  /** sheet 显示名(workbook.xml 里的 name 属性)。 */
  name: string;
  /** zip 内路径,如 xl/worksheets/sheet1.xml。 */
  path: string;
}

export interface XlsxCell {
  /** 0 基列索引(由 A1 引用换算)。 */
  col: number;
  text: string;
}

export interface XlsxRow {
  /** 1 基行号(Excel 原始行号,空行会跳过但行号仍连续可读)。 */
  rowNumber: number;
  cells: XlsxCell[];
}

/** XML 属性读取:精确到属性名边界,避免 r= 命中 cr= 这类前缀撞车。 */
function readAttr(tag: string, name: string): string | null {
  const re = new RegExp(`\\s${name}\\s*=\\s*"([^"]*)"`);
  const m = re.exec(tag);
  return m ? m[1] : null;
}

/** A1 / BC12 → 0 基列索引。 */
export function columnIndexFromRef(ref: string): number | null {
  const m = /^([A-Za-z]+)/.exec(ref);
  if (!m) return null;
  let index = 0;
  for (const ch of m[1].toUpperCase()) {
    index = index * 26 + (ch.charCodeAt(0) - 64);
  }
  return index - 1;
}

/** 0 基列索引 → Excel 列字母(表头占位与横向分段标注用)。 */
export function columnLetter(index: number): string {
  let n = index + 1;
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

/** 反实体转义:XML 文本节点里的 &amp; 之类还原成字符(&amp; 必须最后处理)。 */
export function decodeXmlEntities(input: string): string {
  return input
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, code: string) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/&amp;/g, "&");
}

/**
 * cellXfs 里"哪些样式索引代表日期"。返回 Set<样式索引>。
 * 只解析 numFmtId(内置表 + 自定义 formatCode 关键字),不碰字体/边框/填充。
 */
export function readDateStyleIndexes(zip: ZipFileReader): Set<number> {
  const result = new Set<number>();
  const stylesBuffer = zip.readEntry("xl/styles.xml");
  if (!stylesBuffer) return result;
  const xml = stylesBuffer.toString("utf8");

  // 自定义格式表 numFmtId → formatCode(内置 0-163 之外的格式都在这登记)。
  const customDateIds = new Set<number>();
  const numFmtRe = /<numFmt[^>]*>/g;
  let numFmtMatch: RegExpExecArray | null;
  while ((numFmtMatch = numFmtRe.exec(xml)) !== null) {
    const tag = numFmtMatch[0];
    const idRaw = readAttr(tag, "numFmtId");
    const code = readAttr(tag, "formatCode");
    if (idRaw == null || code == null) continue;
    // 含年月日/时分秒占位符且不是纯数字/文本格式 → 按日期时间处理。
    // 先去掉引号内的字面量("年" 这类中文占位)再判定,避免把 "0.00\"天\"" 误判成日期。
    const bare = code.replace(/"[^"]*"/g, "").replace(/\[[^\]]*\]/g, "");
    if (/[ymdhs]/i.test(bare) && !/^[#0.,%\s]+$/.test(bare)) {
      customDateIds.add(Number(idRaw));
    }
  }

  // cellXfs 的 <xf> 顺序即单元格 s 属性取值,按出现次序建索引。
  const cellXfsMatch = /<cellXfs[^>]*>([\s\S]*?)<\/cellXfs>/.exec(xml);
  if (!cellXfsMatch) return result;
  const xfRe = /<xf\b[^>]*>/g;
  let xfMatch: RegExpExecArray | null;
  let styleIndex = 0;
  while ((xfMatch = xfRe.exec(cellXfsMatch[1])) !== null) {
    const numFmtRaw = readAttr(xfMatch[0], "numFmtId");
    if (numFmtRaw != null) {
      const numFmtId = Number(numFmtRaw);
      if (BUILTIN_DATE_NUMFMT_IDS.has(numFmtId) || customDateIds.has(numFmtId)) {
        result.add(styleIndex);
      }
    }
    styleIndex += 1;
  }
  return result;
}

/** sharedStrings.xml → 字符串表。<si> 内可能有多个 <r><t> 富文本分段,拼起来。 */
export function readSharedStrings(zip: ZipFileReader): string[] {
  const buffer = zip.readEntry("xl/sharedStrings.xml");
  if (!buffer) return [];
  const xml = buffer.toString("utf8");
  const result: string[] = [];
  const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>|<si\s*\/>/g;
  let siMatch: RegExpExecArray | null;
  while ((siMatch = siRe.exec(xml)) !== null) {
    const inner = siMatch[1] ?? "";
    // <t> 可能带 xml:space="preserve",也可能完全无属性。
    const textParts: string[] = [];
    const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
    let tMatch: RegExpExecArray | null;
    while ((tMatch = tRe.exec(inner)) !== null) textParts.push(decodeXmlEntities(tMatch[1]));
    result.push(textParts.join(""));
  }
  return result;
}

/**
 * workbook.xml + rels → 按工作簿顺序排列的 sheet 清单。
 * 顺序必须是 workbook.xml 里的出现顺序(用户看到的标签页顺序),
 * 不能按 sheet1.xml/sheet2.xml 文件名排——重排过标签页的工作簿两者会不一致。
 */
export function readSheetList(zip: ZipFileReader): XlsxSheetInfo[] {
  const workbookBuffer = zip.readEntry("xl/workbook.xml");
  if (!workbookBuffer) return [];

  // rId → 实际路径。rels 里的 Target 可能是 "worksheets/sheet1.xml"(相对 xl/)
  // 或 "/xl/worksheets/sheet1.xml"(绝对),两种都要能走。
  const relTargets = new Map<string, string>();
  const relsBuffer = zip.readEntry("xl/_rels/workbook.xml.rels");
  if (relsBuffer) {
    const relsXml = relsBuffer.toString("utf8");
    const relRe = /<Relationship\b[^>]*>/g;
    let relMatch: RegExpExecArray | null;
    while ((relMatch = relRe.exec(relsXml)) !== null) {
      const id = readAttr(relMatch[0], "Id");
      const target = readAttr(relMatch[0], "Target");
      if (!id || !target) continue;
      const normalized = target.startsWith("/")
        ? target.slice(1)
        : `xl/${target.replace(/^\.\//, "")}`;
      relTargets.set(id, normalized);
    }
  }

  const workbookXml = workbookBuffer.toString("utf8");
  const sheetRe = /<sheet\b[^>]*>/g;
  const sheets: XlsxSheetInfo[] = [];
  let sheetMatch: RegExpExecArray | null;
  let fallbackSeq = 0;
  while ((sheetMatch = sheetRe.exec(workbookXml)) !== null) {
    const tag = sheetMatch[0];
    // sheet 名走 XML 属性,含 & < > 时要先反实体(R4 实测:"汇总 & 备注" 会原样输出 &amp;)。
    const name = decodeXmlEntities(readAttr(tag, "name") ?? `Sheet${sheets.length + 1}`);
    // r:id 的命名空间前缀随生成器而变(r:id / rel:id),按属性名后缀匹配。
    const relIdMatch = /\s\w+:id\s*=\s*"([^"]*)"/.exec(tag);
    const relId = relIdMatch ? relIdMatch[1] : null;
    fallbackSeq += 1;
    const path = (relId ? relTargets.get(relId) : null) ?? `xl/worksheets/sheet${fallbackSeq}.xml`;
    if (!zip.getEntry(path)) continue;
    sheets.push({ name, path });
  }
  return sheets;
}

/**
 * 数值型单元格:整数原样输出,小数去掉浮点尾巴。
 * Excel 的 <v> 本身已是十进制文本,但 0.1+0.2 这类计算结果是 0.30000000000000004,
 * 直接透传会让模型读到假精度;保留 15 位有效数字(Excel 自身精度上限)后去尾零。
 */
function formatNumericCell(raw: string): string {
  const value = Number(raw);
  if (!Number.isFinite(value)) return raw.trim();
  if (Number.isInteger(value)) return String(value);
  const rounded = Number(value.toPrecision(15));
  return String(rounded);
}

/** Excel 序列号(1900 日期系统)→ yyyy-mm-dd[ hh:mm]。 */
export function formatExcelDate(serial: number): string {
  if (!Number.isFinite(serial) || serial < 0) return String(serial);
  // 基准取 1899-12-30:补偿 Excel 把 1900 年当闰年的历史 bug(序列号 60 = 1900-02-29)。
  const ms = Math.round((serial - 25569) * 86_400_000);
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return String(serial);
  const pad = (n: number) => String(n).padStart(2, "0");
  const ymd = `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
  const hms = `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`;
  // 整日(时间部分为 0)只输出日期,避免每行拖一条 00:00:00。
  return serial % 1 === 0 ? ymd : `${ymd} ${hms}`;
}

/** 单个 <c> 标签 → 文本。type 决定取值通道,与 OOXML 规范一致。 */
function readCellText(tag: string, inner: string, sharedStrings: string[], isDateStyle: boolean): string {
  const type = readAttr(tag, "t") ?? "n";

  // 内联字符串:<is><t>文本</t></is>,不需要查共享表。
  if (type === "inlineStr") {
    const textParts: string[] = [];
    const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
    let tMatch: RegExpExecArray | null;
    while ((tMatch = tRe.exec(inner)) !== null) textParts.push(decodeXmlEntities(tMatch[1]));
    return textParts.join("");
  }

  const vMatch = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(inner);
  if (!vMatch) {
    // 只有公式没有缓存值(未重算的工作簿)时,退而取公式文本,让模型至少看到意图。
    const fMatch = /<f\b[^>]*>([\s\S]*?)<\/f>/.exec(inner);
    return fMatch ? `=${decodeXmlEntities(fMatch[1])}` : "";
  }
  const raw = vMatch[1];

  if (type === "s") {
    const index = Number(raw);
    return Number.isInteger(index) ? (sharedStrings[index] ?? "") : "";
  }
  if (type === "b") return raw.trim() === "1" ? "TRUE" : "FALSE";
  if (type === "e") return raw.trim(); // #DIV/0! 这类错误值原样保留,模型能据此解释
  if (type === "str") return decodeXmlEntities(raw);
  // 默认数值型:日期样式先格式化,其余按数值规整。
  const numeric = Number(raw);
  if (isDateStyle && Number.isFinite(numeric)) return formatExcelDate(numeric);
  return formatNumericCell(raw);
}

/** 合并区域格数上限:超过就不补值——极端整列合并(10万行)会把补值结果撑成同样多格,
 *  得不偿失;这类表按原样输出,模型仍能从左上角那一格读到值。 */
const MAX_MERGE_FILL_CELLS = 5000;

/**
 * 合并单元格补值:把左上角文本铺到区域内其它空位。
 * 台账/报表爱用跨行合并表达分组("华东区"合并 5 行),不补值模型只看到 5 个空格子,
 * 会答成"该列大量缺失"。补值后每行都带分组名,模型能直接按行聚合。
 */
export function applyMergedCells(xml: string, rows: XlsxRow[]): void {
  const mergeRe = /<mergeCell\b[^>]*\bref\s*=\s*"([A-Za-z]+\d+):([A-Za-z]+\d+)"/g;
  let mergeMatch: RegExpExecArray | null;
  const rowIndex = new Map<number, XlsxRow>();
  for (const row of rows) rowIndex.set(row.rowNumber, row);

  while ((mergeMatch = mergeRe.exec(xml)) !== null) {
    const startRef = /^([A-Za-z]+)(\d+)$/.exec(mergeMatch[1]);
    const endRef = /^([A-Za-z]+)(\d+)$/.exec(mergeMatch[2]);
    if (!startRef || !endRef) continue;
    const startCol = columnIndexFromRef(startRef[1]);
    const endCol = columnIndexFromRef(endRef[1]);
    const startRow = Number(startRef[2]);
    const endRow = Number(endRef[2]);
    if (startCol == null || endCol == null) continue;
    // 循环上界显式标 number:startCol/endCol 是 number|null,收窄在 for 头里表达不清,
    // TS 会把循环变量推断成 any(TS7022)。
    const colFrom: number = startCol;
    const colTo: number = endCol;
    if ((endRow - startRow + 1) * (colTo - colFrom + 1) > MAX_MERGE_FILL_CELLS) continue;

    // 左上角文本:区域锚点,没有就不铺(空合并无信息)。
    const anchor = rowIndex.get(startRow)?.cells.find((cell) => cell.col === colFrom);
    if (!anchor?.text) continue;

    for (let rowNumber = startRow; rowNumber <= endRow; rowNumber += 1) {
      const row = rowIndex.get(rowNumber);
      if (!row) continue;
      for (let col: number = colFrom; col <= colTo; col += 1) {
        if (col === colFrom && rowNumber === startRow) continue;
        if (row.cells.some((cell) => cell.col === col)) continue;
        row.cells.push({ col, text: anchor.text });
      }
      row.cells.sort((a, b) => a.col - b.col);
    }
  }
}

/**
 * 解析单个 sheet 的 XML → 行数组。空行(全空单元格)跳过但保留原始行号。
 * 用字符串扫描而非 tokenizeXml:sheet XML 高度规律,逐 row 正则足够,
 * 且避免把百万行建成 token 数组(内存翻好几倍)。
 *
 * 必须同时认自闭合 `<row r="12"/>`——Excel 里只要对整表做过格式化(设列宽、
 * 加边框、刷字体),就会导出成千上万条这种空行。只写 `>...</row>` 的旧正则会从
 * 每条自闭合 row 一路惰性回溯到文末找 `</row>`,复杂度退化成 O(n²):一个 160KB
 * 的文件能烧掉 60 秒以上 CPU 还不返回,前端表现就是"解析卡住不动"。
 */
export function parseSheetRows(
  xml: string,
  sharedStrings: string[],
  dateStyles: Set<number>,
): XlsxRow[] {
  const rows: XlsxRow[] = [];
  // group1 = row 属性串, group2 = 行内 XML(自闭合空行时为 undefined)。
  const rowRe = /<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g;
  let rowMatch: RegExpExecArray | null;
  let implicitRowNumber = 0;
  while ((rowMatch = rowRe.exec(xml)) !== null) {
    const rowNumberRaw = readAttr(`<row${rowMatch[1] ?? ""}>`, "r");
    const parsedNumber = rowNumberRaw != null ? Number(rowNumberRaw) : NaN;
    implicitRowNumber = Number.isFinite(parsedNumber) ? parsedNumber : implicitRowNumber + 1;

    // 自闭合空行:只推进行号,不产出行(下面 cells 为空也不会 push,这里提前短路省掉解析)。
    const rowInner = rowMatch[2];
    if (rowInner === undefined) continue;

    const cells: XlsxCell[] = [];
    const cellRe = /<c\b[^>]*?(?:\/>|>[\s\S]*?<\/c>)/g;
    let cellMatch: RegExpExecArray | null;
    let implicitCol = 0;
    while ((cellMatch = cellRe.exec(rowInner)) !== null) {
      const full = cellMatch[0];
      const cellTagMatch = /^<c\b[^>]*?>/.exec(full);
      const tag = cellTagMatch ? cellTagMatch[0] : full;
      const ref = readAttr(tag, "r");
      const col = ref ? (columnIndexFromRef(ref) ?? implicitCol) : implicitCol;
      implicitCol = col + 1;

      const styleRaw = readAttr(tag, "s");
      const isDateStyle = styleRaw != null && dateStyles.has(Number(styleRaw));
      const inner = full.replace(/^<c\b[^>]*?>/, "").replace(/<\/c>$/, "");
      const rawText = readCellText(tag, inner, sharedStrings, isDateStyle).trim();
      // 单格护栏:上千字的备注/合同条款截断,否则一个格子就能吃掉半段上下文预算。
      const text =
        rawText.length > MAX_CELL_CHARS
          ? `${rawText.slice(0, MAX_CELL_CHARS)}…[单元格内容已截断]`
          : rawText;

      // 空单元格不占位,输出时按 col 索引补空格(A 列空、C 列有值时不会整体左移)。
      if (text) cells.push({ col, text });
    }
    if (cells.length) rows.push({ rowNumber: implicitRowNumber, cells });
  }
  // 补值放在整表解析之后:合并区域的左上角可能在小段之后才出现,必须全表就位再铺。
  applyMergedCells(xml, rows);
  return rows;
}

/** 一段表格 → markdown。首行作表头,列范围内补齐空位。 */
export function renderSheetChunk(
  rows: XlsxRow[],
  colStart: number,
  colEnd: number,
  includeHeader: boolean,
  headerRow: XlsxRow | null,
): string {
  const colCount = colEnd - colStart + 1;
  const lines: string[] = [];

  const renderRow = (row: XlsxRow | null): string => {
    const cells = Array.from({ length: colCount }, () => "");
    if (row) {
      for (const cell of row.cells) {
        if (cell.col < colStart || cell.col > colEnd) continue;
        cells[cell.col - colStart] = cell.text.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
      }
    }
    return `| ${cells.join(" | ")} |`;
  };

  if (includeHeader) {
    // 表头缺失时用列字母占位,保证 markdown 表格结构合法(缺表头行会让解析器错位)。
    const header = headerRow ? renderRow(headerRow) : `| ${Array.from({ length: colCount }, (_, i) => `列${columnLetter(colStart + i)}`).join(" | ")} |`;
    lines.push(header);
    lines.push(`| ${Array(colCount).fill("---").join(" | ")} |`);
  }
  for (const row of rows) lines.push(renderRow(row));
  return lines.join("\n");
}

/**
 * 主入口:提取整个工作簿为分段 markdown。
 * onProgress(done, total) 按 sheet 维度上报——前端进度圈复用现有轮询,不用改协议。
 */
export function extractXlsxText(
  pathValue: string,
  onProgress?: (done: number, total: number) => void,
): string {
  return withZipFile(pathValue, (zip) => {
    const sharedStrings = readSharedStrings(zip);
    const dateStyles = readDateStyleIndexes(zip);
    const sheets = readSheetList(zip);
    if (!sheets.length) return "";

    const parts: string[] = [];
    let totalChars = 0;
    let truncatedAt: string | null = null;

    for (let sheetIndex = 0; sheetIndex < sheets.length; sheetIndex += 1) {
      const sheet = sheets[sheetIndex];
      const buffer = zip.readEntry(sheet.path);
      if (buffer) {
        const rows = parseSheetRows(buffer.toString("utf8"), sharedStrings, dateStyles);
        if (rows.length) {
          const headerRow = rows[0];
          const bodyRows = rows.length > 1 ? rows.slice(1) : [];
          // 实际提取的最大列:超过 MAX_TOTAL_COLS 的部分直接丢弃(见常量注释),
          // 但要在首段标题上标明,避免模型以为表格只有这么多列。
          const maxCol = rows.reduce(
            (max, row) => row.cells.reduce((m, cell) => Math.max(m, cell.col), max),
            0,
          );
          const truncatedCols = maxCol > MAX_TOTAL_COLS - 1;
          const effectiveMaxCol = Math.min(maxCol, MAX_TOTAL_COLS - 1);

          // 列方向分段:超宽表按 DEFAULT_MAX_COLS 横向切块,每块各自带表头。
          for (let colStart = 0; colStart <= effectiveMaxCol; colStart += DEFAULT_MAX_COLS) {
            const colEnd = Math.min(colStart + DEFAULT_MAX_COLS - 1, effectiveMaxCol);
            const singleColBlock = colStart === 0 && colEnd === maxCol;
            const colLabel = singleColBlock
              ? ""
              : ` · ${columnLetter(colStart)}-${columnLetter(colEnd)}列`;
            const colTruncNote =
              truncatedCols && colEnd === effectiveMaxCol
                ? `(原表共${columnLetter(maxCol)}列,仅提取前${MAX_TOTAL_COLS}列)`
                : "";

            // 行方向分段:表头行不重复进 body,每段前重打一遍表头。
            // 空表(只有表头)也走一段,让模型知道有这么个 sheet 存在。
            const chunkCount = Math.max(1, Math.ceil(bodyRows.length / DEFAULT_ROWS_PER_CHUNK));
            for (let chunkIndex = 0; chunkIndex < chunkCount; chunkIndex += 1) {
              const rowStart = chunkIndex * DEFAULT_ROWS_PER_CHUNK;
              const chunkRows = bodyRows.slice(rowStart, rowStart + DEFAULT_ROWS_PER_CHUNK);

              const firstRowNumber = chunkRows[0]?.rowNumber ?? headerRow.rowNumber;
              const lastRowNumber =
                chunkRows[chunkRows.length - 1]?.rowNumber ?? headerRow.rowNumber;
              const sheetLastRow = rows[rows.length - 1].rowNumber;
              const rangeLabel = bodyRows.length
                ? `第${firstRowNumber}-${lastRowNumber}行 / 共${sheetLastRow}行`
                : "仅表头";
              const heading = `## Sheet: ${sheet.name}${colLabel} · ${rangeLabel}${colTruncNote}`;

              const table = renderSheetChunk(chunkRows, colStart, colEnd, true, headerRow);
              const block = `${heading}\n\n${table}`;
              parts.push(block);
              totalChars += block.length;

              if (totalChars > MAX_EXTRACT_OUTPUT_CHARS) {
                truncatedAt = `${sheet.name} 第${firstRowNumber}行`;
                break;
              }
            }
            if (truncatedAt) break;
          }
        }
      }
      onProgress?.(sheetIndex + 1, sheets.length);
      if (truncatedAt) break;
    }

    if (truncatedAt) {
      parts.push(
        `[extraction stopped at ${truncatedAt}: output exceeded ${MAX_EXTRACT_OUTPUT_CHARS} characters]`,
      );
    }
    return parts.join("\n\n");
  });
}
