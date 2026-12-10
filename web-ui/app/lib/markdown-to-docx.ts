// lib/markdown-to-docx.ts — Markdown → docx(OOXML)包,零外部依赖
//
// 场景:拖附件 → "总结一下" → 一键存 Word。产出按公文习惯排,不按"网页转文档":
//   - 文题:黑体三号、居中
//   - 一级标题:黑体四号;二级:黑体小四;三级:宋体小四加粗
//   - 正文:宋体小四、1.5 倍行距、首行缩进 2 字符、两端对齐
//   - 表格:全框线、表头加粗居中、跨页重复表头(tblHeader)
//   - 页面:A4,页边距按公文版心(上 37mm / 下 35mm / 左 28mm / 右 26mm)
//
// 覆盖的是模型实际会吐的 Markdown 子集:标题、段落、加粗/斜体/行内码/链接、
// 无序与有序列表、引用、围栏代码块、表格。刻意不做:图片嵌入(附件里的图不会出现在
// 回答里)、嵌套列表层级(公文里也用不上)、脚注。
//
// 纪律:手写 OOXML 字符串,和 pc-server/files/*.ts 同构(不引 docx 库)。
// 体积换可控:几十 KB 的 XML,出问题能直接 unzip 出来看。

import { buildZip, type ZipWriteEntry } from "./zip-write";

export interface DocxOptions {
  /** 文题。缺省时取文档第一个 H1;都没有则不排文题。 */
  title?: string;
}

// ── 单位 ────────────────────────────────────────────────────────────────────
// Word 长度单位是 twip(1/1440 英寸),字号是半磅(half-point)。
const PT = 2; // 1pt = 2 half-points
const SZ_TITLE = 16 * PT; // 三号
const SZ_H1 = 14 * PT; // 四号
const SZ_H2 = 12 * PT; // 小四
const SZ_BODY = 12 * PT; // 小四
const SZ_TABLE = 10.5 * PT; // 五号(表格里塞得下更多字)
const TWIP_PER_CHAR = 240; // 小四一个汉字 ≈ 12pt = 240 twip

const FONT_HEI = "黑体";
const FONT_SONG = "宋体";
const FONT_LATIN = "Times New Roman";

// ── 文本工具 ────────────────────────────────────────────────────────────────

function escapeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");
}

function displayWidth(text: string): number {
  let width = 0;
  for (const ch of text) width += /[\u1100-\u115f\u2e80-\ua4cf\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/.test(ch) ? 2 : 1;
  return width;
}

/** 中文行内软换行直接拼接,英文之间补一个空格。 */
function joinLines(lines: string[]): string {
  let out = "";
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (!out) {
      out = line;
      continue;
    }
    const needsSpace = /[A-Za-z0-9)]$/.test(out) && /^[A-Za-z0-9(]/.test(line);
    out += needsSpace ? ` ${line}` : line;
  }
  return out;
}

// ── 行内格式 → run ─────────────────────────────────────────────────────────

interface RunStyle {
  bold?: boolean;
  italic?: boolean;
  strike?: boolean;
  code?: boolean;
  size: number;
  /** 东亚字体。 */
  eastAsia: string;
}

const INLINE_PATTERN =
  /(`[^`\n]+`|\*\*[^*\n]+\*\*|__[^_\n]+__|~~[^~\n]+~~|!\[[^\]]*\]\([^)\s]*\)|\[[^\]]*\]\([^)\s]*\)|\*[^*\n]+\*)/g;

function runXml(text: string, style: RunStyle): string {
  if (!text) return "";
  const latin = style.code ? "Courier New" : FONT_LATIN;
  const rPr =
    `<w:rPr><w:rFonts w:ascii="${latin}" w:hAnsi="${latin}" w:eastAsia="${style.eastAsia}" w:cs="${latin}"/>` +
    `${style.bold ? "<w:b/><w:bCs/>" : ""}` +
    `${style.italic ? "<w:i/><w:iCs/>" : ""}` +
    `${style.strike ? "<w:strike/>" : ""}` +
    `<w:sz w:val="${style.size}"/><w:szCs w:val="${style.size}"/></w:rPr>`;
  return `<w:r>${rPr}<w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r>`;
}

/** 把一段行内 Markdown 拆成若干 run(加粗/斜体/删除线/行内码),链接只留可见文字。 */
function inlineRuns(text: string, base: RunStyle): string {
  const runs: string[] = [];
  let cursor = 0;
  const push = (chunk: string, style: Partial<RunStyle>) => {
    if (chunk) runs.push(runXml(chunk, { ...base, ...style }));
  };

  for (const match of text.matchAll(INLINE_PATTERN)) {
    const token = match[0];
    const at = match.index ?? 0;
    push(text.slice(cursor, at), {});
    cursor = at + token.length;

    if (token.startsWith("`")) {
      push(token.slice(1, -1), { code: true });
    } else if (token.startsWith("**") || token.startsWith("__")) {
      push(token.slice(2, -2), { bold: true });
    } else if (token.startsWith("~~")) {
      push(token.slice(2, -2), { strike: true });
    } else if (token.startsWith("![")) {
      const alt = token.slice(2, token.indexOf("]"));
      push(alt ? `［图:${alt}］` : "［图］", {});
    } else if (token.startsWith("[")) {
      const label = token.slice(1, token.indexOf("]"));
      const url = token.slice(token.indexOf("](") + 2, -1);
      push(label || url, {});
    } else {
      push(token.slice(1, -1), { italic: true });
    }
  }
  push(text.slice(cursor), {});
  return runs.join("");
}

interface ParagraphOptions {
  align?: "both" | "center" | "left" | "right";
  size: number;
  eastAsia: string;
  bold?: boolean;
  /** 首行缩进字符数(0 = 不缩进)。 */
  firstLineChars?: number;
  /** 左右缩进(twip)。 */
  indentLeft?: number;
  hanging?: number;
  /** 行距倍数(240 = 单倍)。 */
  line?: number;
  /** 段前/段后(twip)。 */
  before?: number;
  after?: number;
  /** 与下段同页(标题不落单)。 */
  keepNext?: boolean;
  /** 样式 id(让导航窗格能认出标题)。 */
  styleId?: string;
}

function paragraphXml(text: string, options: ParagraphOptions): string {
  const align = options.align ?? "both";
  const firstLine = (options.firstLineChars ?? 0) * TWIP_PER_CHAR;
  const ind =
    `<w:ind w:left="${options.indentLeft ?? 0}"${options.hanging ? ` w:hanging="${options.hanging}"` : ""}` +
    `${firstLine ? ` w:firstLine="${firstLine}" w:firstLineChars="${(options.firstLineChars ?? 0) * 100}"` : ""}/>`;
  const pPr =
    `<w:pPr>${options.styleId ? `<w:pStyle w:val="${options.styleId}"/>` : ""}` +
    `${options.keepNext ? "<w:keepNext/>" : ""}` +
    `<w:spacing w:before="${options.before ?? 0}" w:after="${options.after ?? 0}" w:line="${options.line ?? 360}" w:lineRule="auto"/>` +
    `${ind}<w:jc w:val="${align}"/></w:pPr>`;
  const base: RunStyle = {
    size: options.size,
    eastAsia: options.eastAsia,
    bold: options.bold,
  };
  return `<w:p>${pPr}${inlineRuns(text, base)}</w:p>`;
}

function emptyParagraph(): string {
  return `<w:p><w:pPr><w:spacing w:line="240" w:lineRule="auto"/></w:pPr></w:p>`;
}

// ── 表格 ────────────────────────────────────────────────────────────────────

function isTableLine(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.startsWith("|") && trimmed.length > 1;
}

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

function isSeparatorRow(cells: string[]): boolean {
  return cells.length > 0 && cells.every((cell) => /^:?-{1,}:?$/.test(cell.replace(/\s/g, "")));
}

/** A4 版心宽度(twip):11906 - 1587(左) - 1474(右) ≈ 8845,留点余量给边框。 */
const CONTENT_WIDTH = 8800;

function tableXml(header: string[], rows: string[][]): string {
  const columnCount = Math.max(header.length, ...rows.map((row) => row.length), 1);
  const totalChars = Array.from({ length: columnCount }, (_, c) => {
    const samples = [header[c] ?? "", ...rows.map((row) => row[c] ?? "")];
    return Math.max(2, Math.min(24, samples.reduce((max, text) => Math.max(max, displayWidth(text)), 0)));
  });
  const charSum = totalChars.reduce((sum, value) => sum + value, 0);
  const gridCols = totalChars
    .map((chars) => Math.max(700, Math.round((CONTENT_WIDTH * chars) / charSum)))
    .map((width) => `<w:gridCol w:w="${width}"/>`)
    .join("");

  const cell = (text: string, bold: boolean, align: "left" | "center") =>
    `<w:tc><w:tcPr><w:tcW w:w="0" w:type="auto"/><w:vAlign w:val="center"/></w:tcPr>` +
    paragraphXml(text, {
      align,
      size: SZ_TABLE,
      eastAsia: FONT_SONG,
      bold,
      line: 240,
      before: 40,
      after: 40,
    }) +
    `</w:tc>`;

  const headerRow =
    `<w:tr><w:trPr><w:tblHeader/><w:cantSplit/></w:trPr>` +
    Array.from({ length: columnCount }, (_, c) => cell(header[c] ?? "", true, "center")).join("") +
    `</w:tr>`;

  const bodyRows = rows
    .map(
      (row) =>
        `<w:tr><w:trPr><w:cantSplit/></w:trPr>` +
        Array.from({ length: columnCount }, (_, c) => {
          const text = row[c] ?? "";
          // 数字靠右、其余靠左:跟 Excel 台账习惯一致,眼睛好扫。
          const isNumber = /^[-+]?[\d,]+(\.\d+)?%?$/.test(text.replace(/[¥￥$\s]/g, ""));
          return cell(text, false, isNumber ? "center" : "left");
        }).join("") +
        `</w:tr>`,
    )
    .join("");

  return (
    `<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/><w:tblW w:type="pct" w:w="5000"/><w:jc w:val="center"/>` +
    `<w:tblBorders>` +
    ["top", "left", "bottom", "right", "insideH", "insideV"]
      .map((side) => `<w:${side} w:val="single" w:sz="4" w:space="0" w:color="000000"/>`)
      .join("") +
    `</w:tblBorders><w:tblLayout w:type="fixed"/>` +
    `<w:tblCellMar><w:top w:w="40" w:type="dxa"/><w:left w:w="90" w:type="dxa"/><w:bottom w:w="40" w:type="dxa"/><w:right w:w="90" w:type="dxa"/></w:tblCellMar>` +
    `</w:tblPr><w:tblGrid>${gridCols}</w:tblGrid>${headerRow}${bodyRows}</w:tbl>`
  );
}

// ── 块级解析 ────────────────────────────────────────────────────────────────

type Block =
  | { kind: "heading"; level: number; text: string }
  | { kind: "para"; text: string }
  | { kind: "list"; ordered: boolean; index: number; text: string }
  | { kind: "quote"; text: string }
  | { kind: "code"; lines: string[] }
  | { kind: "table"; header: string[]; rows: string[][] }
  | { kind: "rule" };

function parseBlocks(markdown: string): Block[] {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  let paragraphBuffer: string[] = [];

  const flushParagraph = () => {
    if (paragraphBuffer.length === 0) return;
    blocks.push({ kind: "para", text: joinLines(paragraphBuffer) });
    paragraphBuffer = [];
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();

    if (!trimmed) {
      flushParagraph();
      continue;
    }

    // 围栏代码块:整块原样保留,内部不做行内解析。
    const fence = trimmed.match(/^```/);
    if (fence) {
      flushParagraph();
      const code: string[] = [];
      i += 1;
      while (i < lines.length && !(lines[i] ?? "").trim().startsWith("```")) {
        code.push(lines[i] ?? "");
        i += 1;
      }
      blocks.push({ kind: "code", lines: code });
      continue;
    }

    if (isTableLine(line)) {
      flushParagraph();
      const blockRows: string[][] = [];
      let j = i;
      for (; j < lines.length; j += 1) {
        if (!isTableLine(lines[j] ?? "")) break;
        blockRows.push(splitRow(lines[j] ?? ""));
      }
      i = j - 1;
      const body = blockRows.filter((row) => !isSeparatorRow(row));
      if (body.length > 0) {
        blocks.push({ kind: "table", header: body[0] ?? [], rows: body.slice(1) });
      }
      continue;
    }

    const heading = trimmed.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      flushParagraph();
      blocks.push({ kind: "heading", level: heading[1]!.length, text: heading[2]!.trim() });
      continue;
    }

    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      flushParagraph();
      blocks.push({ kind: "rule" });
      continue;
    }

    const bullet = trimmed.match(/^[-*+]\s+(.*)$/);
    if (bullet) {
      flushParagraph();
      blocks.push({ kind: "list", ordered: false, index: 0, text: bullet[1]!.trim() });
      continue;
    }

    const ordered = trimmed.match(/^(\d+)[.)]\s+(.*)$/);
    if (ordered) {
      flushParagraph();
      blocks.push({ kind: "list", ordered: true, index: Number(ordered[1]), text: ordered[2]!.trim() });
      continue;
    }

    const quote = trimmed.match(/^>\s?(.*)$/);
    if (quote) {
      flushParagraph();
      blocks.push({ kind: "quote", text: quote[1]!.trim() });
      continue;
    }

    paragraphBuffer.push(line);
  }

  flushParagraph();
  return blocks;
}

// ── 文档装配 ────────────────────────────────────────────────────────────────

function sectPr(): string {
  // 公文版心:上 37mm(2098) 下 35mm(1984) 左 28mm(1587) 右 26mm(1474),A4 纵向。
  // 不写 docGrid:文档网格会把 1.5 倍行距吸附到整数格(15.6pt 一格),12pt 正文的行距被
  // 撑到 31.2pt,读起来像双倍行距 —— 实测比不设网格难看得多。
  return (
    `<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>` +
    `<w:pgMar w:top="2098" w:right="1474" w:bottom="1984" w:left="1587" w:header="851" w:footer="992" w:gutter="0"/>` +
    `<w:cols w:space="425"/></w:sectPr>`
  );
}

function documentXml(blocks: Block[], title: string): string {
  const parts: string[] = [];
  let lastBlockWasTable = false;

  if (title) {
    parts.push(
      paragraphXml(title, {
        align: "center",
        size: SZ_TITLE,
        eastAsia: FONT_HEI,
        line: 360,
        before: 0,
        after: 240,
      }),
    );
  }

  for (const block of blocks) {
    // 表格后紧跟正文时补一点段前距,否则下边框紧贴文字(Word 里看着像被压住)。
    const afterTable = parts.length > 0 && lastBlockWasTable;
    lastBlockWasTable = block.kind === "table";
    switch (block.kind) {
      case "heading": {
        if (block.level <= 1) {
          parts.push(
            paragraphXml(block.text, {
              align: "left",
              size: SZ_H1,
              eastAsia: FONT_HEI,
              styleId: "Heading1",
              line: 360,
              before: 240,
              after: 120,
              keepNext: true,
            }),
          );
        } else if (block.level === 2) {
          parts.push(
            paragraphXml(block.text, {
              align: "left",
              size: SZ_H2,
              eastAsia: FONT_HEI,
              styleId: "Heading2",
              line: 360,
              before: 180,
              after: 90,
              keepNext: true,
            }),
          );
        } else {
          parts.push(
            paragraphXml(block.text, {
              align: "left",
              size: SZ_BODY,
              eastAsia: FONT_SONG,
              bold: true,
              styleId: "Heading3",
              line: 360,
              before: 120,
              after: 60,
              keepNext: true,
            }),
          );
        }
        break;
      }
      case "para":
        parts.push(
          paragraphXml(block.text, {
            size: SZ_BODY,
            eastAsia: FONT_SONG,
            firstLineChars: 2,
            line: 360,
            before: afterTable ? 120 : 0,
          }),
        );
        break;
      case "list":
        parts.push(
          paragraphXml(`${block.ordered ? `${block.index}. ` : "· "}${block.text}`, {
            size: SZ_BODY,
            eastAsia: FONT_SONG,
            line: 360,
            indentLeft: 480,
            hanging: 240,
            align: "left",
            before: afterTable ? 120 : 0,
          }),
        );
        break;
      case "quote":
        parts.push(
          paragraphXml(block.text, {
            size: SZ_BODY,
            eastAsia: FONT_SONG,
            line: 360,
            indentLeft: 480,
            align: "left",
          }),
        );
        break;
      case "code": {
        // 代码块用等宽字体 + 单倍行距,不加首行缩进,靠缩进区分层次。
        for (const line of block.lines) {
          parts.push(
            `<w:p><w:pPr><w:spacing w:line="240" w:lineRule="auto"/><w:ind w:left="240"/><w:jc w:val="left"/></w:pPr>` +
              runXml(line || " ", { size: SZ_TABLE, eastAsia: FONT_SONG, code: true }) +
              `</w:p>`,
          );
        }
        break;
      }
      case "table":
        // 表格后不补空段:表格自带上下间距,多一个空段常在分页处把下一行孤零零顶到次页。
        parts.push(tableXml(block.header, block.rows));
        break;
      case "rule":
        // 分隔线在文档里没什么用,排成空段,避免 Word 里出现一串下划线。
        break;
    }
  }

  // 文档不能空:全空时给一个空段,否则 Word 会认为损坏。
  if (parts.length === 0) parts.push(emptyParagraph());

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<w:body>${parts.join("")}${sectPr()}</w:body>
</w:document>`;
}

function stylesXml(): string {
  const heading = (id: string, name: string, level: number, size: number, eastAsia: string, bold: boolean) =>
    `<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${name}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/>` +
    `<w:pPr><w:keepNext/><w:outlineLvl w:val="${level}"/></w:pPr>` +
    `<w:rPr><w:rFonts w:ascii="${FONT_LATIN}" w:hAnsi="${FONT_LATIN}" w:eastAsia="${eastAsia}"/>${bold ? "<w:b/>" : ""}<w:sz w:val="${size}"/></w:rPr></w:style>`;

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="${FONT_LATIN}" w:hAnsi="${FONT_LATIN}" w:eastAsia="${FONT_SONG}" w:cs="${FONT_LATIN}"/><w:sz w:val="${SZ_BODY}"/><w:szCs w:val="${SZ_BODY}"/></w:rPr></w:rPrDefault>
<w:pPrDefault><w:pPr><w:spacing w:line="360" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>
<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/><w:pPr><w:spacing w:line="360" w:lineRule="auto"/><w:jc w:val="both"/></w:pPr><w:rPr><w:rFonts w:ascii="${FONT_LATIN}" w:hAnsi="${FONT_LATIN}" w:eastAsia="${FONT_SONG}"/><w:sz w:val="${SZ_BODY}"/></w:rPr></w:style>
${heading("Heading1", "heading 1", 0, SZ_H1, FONT_HEI, false)}
${heading("Heading2", "heading 2", 1, SZ_H2, FONT_HEI, false)}
${heading("Heading3", "heading 3", 2, SZ_BODY, FONT_SONG, true)}
<w:style w:type="table" w:styleId="TableGrid"><w:name w:val="Table Grid"/><w:tblPr><w:tblBorders>${["top", "left", "bottom", "right", "insideH", "insideV"]
    .map((side) => `<w:${side} w:val="single" w:sz="4" w:space="0" w:color="000000"/>`)
    .join("")}</w:tblBorders><w:tblCellMar><w:top w:w="40" w:type="dxa"/><w:left w:w="90" w:type="dxa"/><w:bottom w:w="40" w:type="dxa"/><w:right w:w="90" w:type="dxa"/></w:tblCellMar></w:tblPr></w:style>
</w:styles>`;
}

/** 标题:显式传入优先;否则取文档首个 H1;两者相同就不重复排。 */
function resolveTitle(blocks: Block[], explicit?: string): { title: string; skipFirstHeading: boolean } {
  const first = blocks.find((block) => block.kind !== "rule");
  const firstHeading = first?.kind === "heading" && first.level === 1 ? first.text : "";
  const explicitTitle = (explicit ?? "").trim();
  if (explicitTitle) return { title: explicitTitle, skipFirstHeading: firstHeading === explicitTitle };
  return { title: firstHeading, skipFirstHeading: Boolean(firstHeading) };
}

/**
 * Markdown → docx 字节。title 建议传会话标题或回答首行,让 Word 打开就有个像样的文题。
 */
export function markdownToDocx(markdown: string, options?: DocxOptions): Uint8Array {
  const blocks = parseBlocks(markdown);
  const { title, skipFirstHeading } = resolveTitle(blocks, options?.title);
  // 文题已经排在最前面,正文里那个同名 H1 就不再重复出现(公文里不会写两遍标题)。
  let dropped = false;
  const rest = skipFirstHeading
    ? blocks.filter((block) => {
        if (!dropped && block.kind === "heading" && block.level === 1) {
          dropped = true;
          return false;
        }
        return true;
      })
    : blocks;

  const entries: ZipWriteEntry[] = [
    {
      name: "[Content_Types].xml",
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
</Types>`,
    },
    {
      name: "_rels/.rels",
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`,
    },
    {
      name: "word/_rels/document.xml.rels",
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`,
    },
    { name: "word/document.xml", data: documentXml(rest, title) },
    { name: "word/styles.xml", data: stylesXml() },
  ];

  return buildZip(entries);
}
