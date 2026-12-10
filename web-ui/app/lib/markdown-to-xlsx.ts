// lib/markdown-to-xlsx.ts — Markdown 表格 → xlsx(OOXML)包,零外部依赖
//
// 场景:拖附件 → "整理成统计表" → 一键存 Excel。产出面向"台账",不是"排版":
//   - 一张 Markdown 表一个 sheet(多张表 → 多个 sheet)
//   - 首行表头加粗 + 浅底纹 + 冻结首行
//   - 列宽按内容估算(CJK 记 2 个字符宽)
//   - 数字右对齐、日期写日期格式、百分比写百分比格式
//   - 合计/小计/总计/平均行写成 Excel 公式(=SUM(B2:B11) / =AVERAGE(...))
//
// 为什么合计必须写成公式而不是数字:模型算数是不可靠的(它对不齐行、看漏一行就错),
// 而同事把这张表拿去汇报时,错一个数就是事故。公式让 Excel 自己算,并保留"改了明细
// 合计会跟着变"的正确语义;workbook 里置 fullCalcOnLoad,打开即重算。
//
// 为什么用 inlineStr 而不是 sharedStrings:少一个部件、少一层索引,几十行表根本不需要
// 字符串池;而 inlineStr 让每个单元格自包含,出问题时肉眼可读。

import { buildZip, type ZipWriteEntry } from "./zip-write";

export interface MarkdownTable {
  /** sheet 名(取自表前最近的标题,或首列表头)。 */
  sheetName: string;
  headers: string[];
  /** 表体原始文本(未做类型化)。 */
  rows: string[][];
}

type CellKind = "text" | "number" | "date" | "percent" | "formula";

interface Cell {
  kind: CellKind;
  /** 数字/百分比/日期序列号的数值;公式时为 0(占位,实际靠 <f> 重算)。 */
  value: number;
  text: string;
  /** 公式体,不含等号。 */
  formula?: string;
}

// ── 表格抽取 ────────────────────────────────────────────────────────────────

/** 拆一行表格:按未转义的 `|` 分列,`\|` 还原成 `|`。 */
function splitRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  const cells: string[] = [];
  let current = "";
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === "\\" && trimmed[i + 1] === "|") {
      current += "|";
      i += 1;
      continue;
    }
    if (ch === "|") {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

function isSeparatorRow(line: string): boolean {
  const cells = splitRow(line);
  return cells.length > 0 && cells.every((cell) => /^:?-{1,}:?$/.test(cell.replace(/\s/g, "")));
}

function isTableLine(line: string): boolean {
  return /^\s*\|/.test(line) || (/\|/.test(line) && /^\s*[^\s|].*\|/.test(line) && line.trim().endsWith("|"));
}

/** Markdown 里的显示层标记(加粗/行内码/链接)在单元格里没有意义,先剥掉。 */
function stripInline(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/~~([^~]+)~~/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/<br\s*\/?>/gi, " ")
    .trim();
}

function sheetNameFrom(raw: string, fallback: string): string {
  const cleaned = stripInline(raw)
    .replace(/[\\/?*[\]:]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 31)
    .replace(/[. ]+$/g, "");
  return cleaned || fallback;
}

/**
 * 抽出 Markdown 中的所有表格。整行都是表格行的连续块算一张表;首行是表头,
 * 第二行是 `|---|---|` 分隔行(没有分隔行也认,模型偶尔会漏)。
 * sheet 名优先取表格前最近的非空行(通常是 `## 统计表` 这种小标题)。
 */
export function extractMarkdownTables(markdown: string): MarkdownTable[] {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const tables: MarkdownTable[] = [];
  let heading = "";

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (!isTableLine(line)) {
      const trimmed = line.trim();
      if (trimmed && !trimmed.startsWith("|")) {
        heading = /^#{1,6}\s+/.test(trimmed) ? trimmed.replace(/^#{1,6}\s+/, "") : trimmed;
      }
      continue;
    }

    const block: string[][] = [];
    let j = i;
    for (; j < lines.length; j += 1) {
      const rowLine = lines[j] ?? "";
      if (!isTableLine(rowLine)) break;
      block.push(splitRow(rowLine));
    }
    i = j - 1;

    // 去掉分隔行(可能在 block[1])。
    const body = block.filter((row) => !isSeparatorRow(row.join("|")));
    if (body.length === 0) continue;
    const headers = body[0]!.map(stripInline);
    const rows = body.slice(1).map((row) => row.map(stripInline));
    if (rows.length === 0 && headers.length === 0) continue;

    // 模型偶尔把"表名"写成表格第一行里单独一个单元格(而不是上面的标题),下面才是真正的表头。
    // 判据:首行只有一个非空格、但下一行有多个非空格 —— 那是标题不是表头,把它挪去做 sheet 名。
    let title = heading;
    let tableHeaders = headers;
    let tableRows = rows;
    const onlyOneFilled = headers.filter((cell) => cell.trim()).length === 1;
    const nextRowWide = (rows[0] ?? []).filter((cell) => cell.trim()).length >= 2;
    if (onlyOneFilled && nextRowWide && rows.length >= 2) {
      title = headers.find((cell) => cell.trim()) ?? heading;
      tableHeaders = rows[0]!;
      tableRows = rows.slice(1);
    }

    tables.push({
      sheetName: sheetNameFrom(title, `Sheet${tables.length + 1}`),
      headers: tableHeaders,
      rows: tableRows,
    });
  }

  return tables;
}

/** 回答里有没有可导出的表(按钮启用判据)。 */
export function hasMarkdownTable(markdown: string): boolean {
  return extractMarkdownTables(markdown).some((table) => table.rows.length > 0);
}

// ── 单元格类型识别 ──────────────────────────────────────────────────────────

const SUMMARY_LABEL = /^(合计|小计|总计|总和|共计|累计|平均|均值|平均数|平均分)/;
const AVERAGE_LABEL = /^(平均|均值|平均数|平均分)/;
/** Excel 日期序列号的原点:1900-01-00(= 1899-12-30,含 Excel 的历史闰年 bug)。 */
const EXCEL_EPOCH_UTC = Date.UTC(1899, 11, 30);

function toDateSerial(text: string): number | null {
  const normalized = text.trim();
  let year = 0;
  let month = 0;
  let day = 0;
  let match = normalized.match(/^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?$/);
  if (match) {
    year = Number(match[1]);
    month = Number(match[2]);
    day = Number(match[3]);
  } else {
    match = normalized.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
    if (!match) return null;
    month = Number(match[1]);
    day = Number(match[2]);
    year = Number(match[3]);
  }
  if (year < 1900 || year > 2200 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const utc = Date.UTC(year, month - 1, day);
  const check = new Date(utc);
  if (check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return null;
  return Math.floor((utc - EXCEL_EPOCH_UTC) / 86_400_000);
}

function toNumber(text: string): number | null {
  const cleaned = text
    .replace(/\s/g, "")
    .replace(/[¥￥$]/g, "")
    .replace(/[,，]/g, "")
    .replace(/(元|万元|美元|USD|CNY|RMB|个|件|人|台|吨|度)$/i, "");
  if (!cleaned || !/^[-+]?(\d+\.?\d*|\.\d+)$/.test(cleaned)) return null;
  // 007 / 0311 这类编码型数字留作文本,写成数字会把前导零吃掉。
  if (/^[-+]?0\d/.test(cleaned)) return null;
  const value = Number(cleaned);
  return Number.isFinite(value) ? value : null;
}

function classify(text: string): Cell {
  const trimmed = text.trim();
  if (!trimmed) return { kind: "text", value: 0, text: "" };

  if (/%$/.test(trimmed)) {
    const base = toNumber(trimmed.slice(0, -1));
    if (base != null) return { kind: "percent", value: base / 100, text: trimmed };
    return { kind: "text", value: 0, text: trimmed };
  }

  const serial = toDateSerial(trimmed);
  if (serial != null) return { kind: "date", value: serial, text: trimmed };

  const num = toNumber(trimmed);
  if (num != null) return { kind: "number", value: num, text: trimmed };

  return { kind: "text", value: 0, text: trimmed };
}

function isSummaryLabel(text: string): boolean {
  return SUMMARY_LABEL.test(text.replace(/[\s*:]/g, ""));
}

/** 转成 Excel 列名:A → Z → AA。 */
function columnName(index: number): string {
  let name = "";
  let n = index;
  do {
    name = String.fromCharCode(65 + (n % 26)) + name;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return name;
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    // XML 1.0 不允许的控制字符(模型偶尔吐 \x0b 之类),不清掉会让整个文件打不开。
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");
}

function displayWidth(text: string): number {
  let width = 0;
  for (const ch of text) width += /[\u1100-\u115f\u2e80-\ua4cf\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/.test(ch) ? 2 : 1;
  return width;
}

// ── sheet 构建 ──────────────────────────────────────────────────────────────

// cellXfs 索引(与下方 styles.xml 逐条对应,改一处必须改两处)
const XF = {
  default: 0,
  header: 1,
  text: 2,
  number: 3,
  date: 4,
  percent: 5,
  summaryLabel: 6,
  summaryNumber: 7,
  summaryPercent: 8,
  money: 9,
  summaryMoney: 10,
} as const;

/** 表头出现这些词,该列按金额排(千分位 + 两位小数)。 */
const MONEY_HEADER = /(金额|费用|成本|价格|单价|收入|支出|合计金额|\((元|角|分)\)|（元）)/;

/** 合计行里的占位符:模型用它表示"这一列不做合计",不要擅自 SUM 出个假数。 */
const PLACEHOLDER = /^(—+|-+|–+|／|\/|N\/A|无|不适用)$/i;

interface SheetModel {
  name: string;
  rows: Cell[][];
  /** 每列宽度(px 换算前的字符单位)。 */
  widths: number[];
  /** 金额列(0-based)。 */
  money: Set<number>;
}

/** 这一列该不该出合计公式。 */
function summarize(kind: CellKind, label: string, raw: string): "SUM" | "AVERAGE" | null {
  const text = raw.trim();
  if (PLACEHOLDER.test(text)) return null;
  const isAverage = AVERAGE_LABEL.test(label);
  // 完成率/占比这类百分比列求和没有意义(272.9% 就是错的),除非模型自己就写了带 % 的合计。
  if (kind === "percent" && !isAverage && !/%/.test(text)) return null;
  // 日期列没有"合计"。
  if (kind === "date") return null;
  return isAverage ? "AVERAGE" : "SUM";
}

function buildSheetModel(table: MarkdownTable, name: string): SheetModel {
  const columnCount = Math.max(table.headers.length, ...table.rows.map((row) => row.length), 1);
  const headerCells: Cell[] = [];
  const money = new Set<number>();
  for (let c = 0; c < columnCount; c += 1) {
    const text = table.headers[c] ?? "";
    headerCells.push({ kind: "text", value: 0, text });
    if (MONEY_HEADER.test(text)) money.add(c);
  }

  const bodyRows: Cell[][] = [];
  // 数值列的范围(用于合计公式)——每列记录 [起始数据行号, 结束数据行号],都是 1-based sheet 行号。
  const numericRange = new Map<number, { from: number; to: number; kind: CellKind }>();

  table.rows.forEach((row, rowIndex) => {
    const cells: Cell[] = [];
    const label = stripInline(row[0] ?? "");
    const summary = isSummaryLabel(label);
    for (let c = 0; c < columnCount; c += 1) {
      const raw = row[c] ?? "";
      if (summary && c > 0) {
        const range = numericRange.get(c);
        const fn = range ? summarize(range.kind, label, raw) : null;
        if (range && fn) {
          // 模型给的合计数字只当"这里有合计"的信号,数值一律交给公式算。
          cells.push({
            kind: "formula",
            value: 0,
            text: raw,
            formula: `${fn}(${columnName(c)}${range.from}:${columnName(c)}${range.to})`,
          });
          continue;
        }
        cells.push(raw.trim() ? classify(raw) : { kind: "text", value: 0, text: "" });
        continue;
      }

      const cell = classify(raw);
      cells.push(cell);
      if (!summary && (cell.kind === "number" || cell.kind === "percent")) {
        const sheetRow = rowIndex + 2; // 1 行表头
        const range = numericRange.get(c);
        if (!range) {
          numericRange.set(c, { from: sheetRow, to: sheetRow, kind: cell.kind });
        } else if (range.to === sheetRow - 1) {
          // 只累计连续段:表格中间插一行文字说明就不再把上面的数字算进合计。
          range.to = sheetRow;
        }
      }
    }
    bodyRows.push(cells);
  });

  const widths: number[] = [];
  for (let c = 0; c < columnCount; c += 1) {
    const samples = [headerCells[c]?.text ?? "", ...table.rows.map((row) => row[c] ?? "")];
    const longest = samples.reduce((max, text) => Math.max(max, displayWidth(text)), 0);
    widths.push(Math.min(48, Math.max(8, longest + 2)));
  }

  return { name, rows: [headerCells, ...bodyRows], widths, money };
}

function cellXml(cell: Cell, ref: string, style: number): string {
  if (cell.kind === "formula" && cell.formula) {
    return `<c r="${ref}" s="${style}"><f>${escapeXml(cell.formula)}</f></c>`;
  }
  if (cell.kind === "text") {
    if (!cell.text) return `<c r="${ref}" s="${style}"/>`;
    return `<c r="${ref}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${escapeXml(cell.text)}</t></is></c>`;
  }
  const value = cell.kind === "date" ? cell.value : cell.kind === "percent" ? Number(cell.value.toFixed(10)) : cell.value;
  return `<c r="${ref}" s="${style}"><v>${value}</v></c>`;
}

function sheetStyleFor(cell: Cell, isHeader: boolean, isSummaryCell: boolean, isMoney: boolean): number {
  if (isHeader) return XF.header;
  if (cell.kind === "formula") return isMoney ? XF.summaryMoney : XF.summaryNumber;
  if (isSummaryCell && cell.kind === "text") return XF.summaryLabel;
  switch (cell.kind) {
    case "number":
      if (isMoney) return isSummaryCell ? XF.summaryMoney : XF.money;
      return isSummaryCell ? XF.summaryNumber : XF.number;
    case "date":
      return XF.date;
    case "percent":
      return isSummaryCell ? XF.summaryPercent : XF.percent;
    default:
      return XF.text;
  }
}

function sheetXml(model: SheetModel): string {
  const columnCount = model.widths.length;
  const lastRef = `${columnName(columnCount - 1)}${model.rows.length}`;
  const cols = model.widths
    .map((width, index) => `<col min="${index + 1}" max="${index + 1}" width="${width}" customWidth="1"/>`)
    .join("");

  const rowsXml = model.rows
    .map((cells, rowIndex) => {
      const isHeader = rowIndex === 0;
      const isSummaryRow = !isHeader && cells.some((cell) => cell.kind === "formula") && isSummaryLabel(cells[0]?.text ?? "");
      const cellXmlList = cells
        .map((cell, colIndex) =>
          cellXml(
            cell,
            `${columnName(colIndex)}${rowIndex + 1}`,
            sheetStyleFor(cell, isHeader, isSummaryRow, model.money.has(colIndex)),
          ),
        )
        .join("");
      return `<row r="${rowIndex + 1}"${isHeader ? ' ht="20" customHeight="1"' : ""}>${cellXmlList}</row>`;
    })
    .join("");

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<dimension ref="A1:${lastRef}"/>
<sheetViews><sheetView tabSelected="1" workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A2" sqref="A2"/></sheetView></sheetViews>
<sheetFormatPr defaultRowHeight="18"/>
<cols>${cols}</cols>
<sheetData>${rowsXml}</sheetData>
<pageMargins left="0.5" right="0.5" top="0.6" bottom="0.6" header="0.3" footer="0.3"/>
</worksheet>`;
}

function stylesXml(): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<numFmts count="2"><numFmt numFmtId="164" formatCode="yyyy-mm-dd"/><numFmt numFmtId="166" formatCode="#,##0.00"/></numFmts>
<fonts count="2">
<font><sz val="11"/><color theme="1"/><name val="宋体"/><family val="3"/><charset val="134"/></font>
<font><b/><sz val="11"/><color theme="1"/><name val="宋体"/><family val="3"/><charset val="134"/></font>
</fonts>
<fills count="3">
<fill><patternFill patternType="none"/></fill>
<fill><patternFill patternType="gray125"/></fill>
<fill><patternFill patternType="solid"><fgColor rgb="FFEDEDED"/><bgColor indexed="64"/></patternFill></fill>
</fills>
<borders count="2">
<border><left/><right/><top/><bottom/><diagonal/></border>
<border><left style="thin"><color rgb="FF9E9E9E"/></left><right style="thin"><color rgb="FF9E9E9E"/></right><top style="thin"><color rgb="FF9E9E9E"/></top><bottom style="thin"><color rgb="FF9E9E9E"/></bottom><diagonal/></border>
</borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="11">
<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center" wrapText="1"/></xf>
<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center" wrapText="1"/></xf>
<xf numFmtId="164" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center" wrapText="1"/></xf>
<xf numFmtId="10" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center" wrapText="1"/></xf>
<xf numFmtId="0" fontId="1" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center" wrapText="1"/></xf>
<xf numFmtId="0" fontId="1" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center" wrapText="1"/></xf>
<xf numFmtId="10" fontId="1" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center" wrapText="1"/></xf>
<xf numFmtId="166" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center" wrapText="1"/></xf>
<xf numFmtId="166" fontId="1" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center" wrapText="1"/></xf>
</cellXfs>
<cellStyles count="1"><cellStyle name="常规" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`;
}

function workbookXml(sheets: { name: string; id: number }[]): string {
  const sheetEntries = sheets
    .map((sheet, index) => `<sheet name="${escapeXml(sheet.name)}" sheetId="${index + 1}" r:id="rId${sheet.id}"/>`)
    .join("");
  // fullCalcOnLoad:合计是公式,打开即重算 —— 不依赖任何缓存值,同事改明细也跟着变。
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<sheets>${sheetEntries}</sheets>
<calcPr calcId="191029" fullCalcOnLoad="1"/>
</workbook>`;
}

/**
 * Markdown → xlsx 字节。没有表格时抛错(调用方据此把按钮置灰)。
 * 每个表格一个 sheet,sheet 顺序与文档顺序一致。
 */
export function markdownToXlsx(markdown: string, options?: { sheetName?: string }): Uint8Array {
  const tables = extractMarkdownTables(markdown);
  if (tables.length === 0) throw new Error("这段回答里没有可导出的表格");

  const used = new Set<string>();
  const models: SheetModel[] = tables.map((table, index) => {
    const base = sheetNameFrom(options?.sheetName ?? table.sheetName, `Sheet${index + 1}`);
    let name = base;
    let n = 2;
    while (used.has(name.toLowerCase())) name = `${base.slice(0, 28)}(${n++})`;
    used.add(name.toLowerCase());
    return buildSheetModel(table, name);
  });

  const entries: ZipWriteEntry[] = [];
  const overrides = models
    .map((_, index) => `<Override PartName="/xl/worksheets/sheet${index + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`)
    .join("");

  entries.push({
    name: "[Content_Types].xml",
    data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
${overrides}
</Types>`,
  });

  entries.push({
    name: "_rels/.rels",
    data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`,
  });

  const workbookRels = models
    .map((_, index) => `<Relationship Id="rId${index + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`)
    .join("");
  entries.push({
    name: "xl/_rels/workbook.xml.rels",
    data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
${workbookRels}
<Relationship Id="rId${models.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`,
  });

  entries.push({ name: "xl/workbook.xml", data: workbookXml(models.map((model, index) => ({ name: model.name, id: index + 1 }))) });
  entries.push({ name: "xl/styles.xml", data: stylesXml() });
  models.forEach((model, index) => {
    entries.push({ name: `xl/worksheets/sheet${index + 1}.xml`, data: sheetXml(model) });
  });

  return buildZip(entries);
}
