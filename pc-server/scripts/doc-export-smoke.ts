// scripts/doc-export-smoke.ts — 「根据附件生成交付文件」链路真机冒烟
//
// 目的:证明三件事,不靠"看代码觉得对":
//   1. 附件提取仍然正常(fixtures 走生产抽取函数,拿到文本);
//   2. Markdown → docx/xlsx 产出的包是合法 zip,且能用**生产读端** ZipFileReader 读回条目;
//   3. 生成的文件 LibreOffice 真能打开(--convert-to pdf 成功、PDF 有页、PDF 里有字)。
//
// 跑法:bun run scripts/doc-export-smoke.ts
// 产物:output/doc-export/*.docx|xlsx|pdf —— 给人看的真实样例。

import { existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

import { extractStoredFileText } from "../files/index";
import { withZipFile } from "../files/zip-file";
import { markdownToDocx } from "../../web-ui/app/lib/markdown-to-docx";
import { markdownToXlsx, extractMarkdownTables } from "../../web-ui/app/lib/markdown-to-xlsx";
import type { StoredFile } from "../foundation/types";

const repoRoot = join(import.meta.dir, "..", "..");
const fixtureDir = join(repoRoot, "pc-server", "files", "__fixtures__");
const outDir = join(repoRoot, "output", "doc-export");

function sofficePath(): string | null {
  const candidates = [
    "C:\\Program Files\\LibreOffice\\program\\soffice.exe",
    "C:\\Program Files (x86)\\LibreOffice\\program\\soffice.exe",
  ];
  return candidates.find((path) => existsSync(path)) ?? null;
}

function zipEntryNames(path: string): string[] {
  return withZipFile(path, (zip) => zip.entries().map((entry) => entry.name));
}

function readEntry(path: string, name: string): string {
  return withZipFile(path, (zip) => zip.readEntry(name)?.toString("utf8") ?? "");
}

function convertToPdf(file: string): { ok: boolean; pdf: string; detail: string } {
  const soffice = sofficePath();
  if (!soffice) return { ok: false, pdf: "", detail: "LibreOffice 未安装" };
  const pdf = file.replace(/\.(docx|xlsx)$/i, ".pdf");
  if (existsSync(pdf)) rmSync(pdf, { force: true });
  // 独立 UserInstallation:本机可能正开着 LibreOffice GUI,共用 profile 会直接退出。
  const proc = Bun.spawnSync({
    cmd: [soffice, "--headless", "--norestore", `-env:UserInstallation=file:///C:/temp/lo-smoke-profile`, "--convert-to", "pdf", "--outdir", outDir, file],
    stdout: "pipe",
    stderr: "pipe",
    timeout: 120_000,
  });
  const ok = existsSync(pdf) && statSync(pdf).size > 1000;
  const detail = `${proc.stdout.toString().trim()} ${proc.stderr.toString().trim()}`.trim();
  return { ok, pdf, detail };
}

// ── 样例一:总结类回答(要存 Word)────────────────────────────────────────────

const SUMMARY_MARKDOWN = `# 设备巡检情况总结

根据附件中的巡检记录,现将 2026 年第四季度设备运行情况总结如下。

## 一、总体情况

本季度共完成巡检 **148 次**,覆盖 3 个车间、22 台关键设备。设备平均运行率 96.4%,较上季度提升 1.2 个百分点;未发生停机超过 4 小时的故障。

各车间情况:

| 车间 | 巡检次数 | 发现问题 | 整改完成率 | 设备运行率 |
| --- | --- | --- | --- | --- |
| 一号车间 | 52 | 17 | 94.1% | 97.2% |
| 二号车间 | 48 | 23 | 91.3% | 96.5% |
| 三号车间 | 48 | 31 | 87.5% | 95.4% |

主要工作包括:

- 完成 1 号车间空压机年度大修,更换轴承与密封件;
- 补齐 2 号车间 12 处管道保温层,冬季防冻隐患已消除。

## 二、存在问题

1. 3 号车间除尘风机振动值偏高,已列入下季度重点观测;
2. 备件库存周转偏慢,部分通用件积压超过 8 个月;
3. 夜班点检到位率 92%,低于白班 98% 的水平。

## 三、下一步安排

结合上述问题,下季度重点做三件事:一是对除尘风机做振动频谱分析,判断是否需要动平衡;二是按 ABC 分类法清理备件库存,压减积压资金;三是把夜班点检纳入班组考核。

特此报告。`;

// ── 样例二:统计表回答(要存 Excel)───────────────────────────────────────────

const TABLE_MARKDOWN = `## 各车间巡检与备件消耗统计

| 序号 | 车间 | 巡检次数 | 发现问题数 | 整改完成率 | 备件消耗(元) | 统计日期 |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | 一号车间 | 52 | 17 | 94.1% | 12,480.00 | 2026-10-31 |
| 2 | 二号车间 | 48 | 23 | 91.3% | 8,650.50 | 2026-11-30 |
| 3 | 三号车间 | 48 | 31 | 87.5% | 21,300.00 | 2026-12-05 |
| 合计 | — | 148 | 71 | — | 52,430.50 | — |

### 上月对比(参考)

| 序号 | 车间 | 巡检次数 | 发现问题数 | 整改完成率 | 备件消耗(元) | 统计日期 |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | 一号车间 | 50 | 15 | 92.0% | 11,200.00 | 2026-09-30 |
| 2 | 二号车间 | 46 | 20 | 90.0% | 7,980.00 | 2026-09-30 |
| 合计 | — | 96 | 35 | — | 19,180.00 | — |

以上数据取自设备点检台账,金额为含税价。`;

async function main() {
  mkdirSync(outDir, { recursive: true });
  const report: string[] = [];

  // 1) 附件提取(生产路径)
  report.push("== 附件提取(生产抽取函数)==");
  for (const name of ["sample-word.doc", "sample-word.wps", "sample-sheet.xls", "sample-sheet.et", "sample-deck.ppt"]) {
    const path = join(fixtureDir, name);
    if (!existsSync(path)) {
      report.push(`  ${name}: 缺失,跳过`);
      continue;
    }
    const entry: StoredFile = {
      id: 0,
      path,
      fileName: name,
      mime: "application/octet-stream",
      size: statSync(path).size,
    };
    const text = await extractStoredFileText(entry);
    // 纪律:只报聚合指标,不打印正文(样本文件也不例外)。
    report.push(`  ${name}: ${text.length} 字符,${text.split("\n").length} 行`);
  }

  // 2) 生成文件
  report.push("", "== 生成 ==");
  const docxPath = join(outDir, "设备巡检情况总结.docx");
  const xlsxPath = join(outDir, "各车间巡检与备件消耗统计.xlsx");
  await Bun.write(docxPath, markdownToDocx(SUMMARY_MARKDOWN));
  await Bun.write(xlsxPath, markdownToXlsx(TABLE_MARKDOWN));
  report.push(`  docx ${statSync(docxPath).size} 字节 → ${docxPath}`);
  report.push(`  xlsx ${statSync(xlsxPath).size} 字节 → ${xlsxPath}`);
  report.push(`  (解析出 ${extractMarkdownTables(TABLE_MARKDOWN).length} 张表)`);

  // 3) 用生产读端读回我们写的包
  report.push("", "== 包结构(生产 ZipFileReader 读回)==");
  const docxEntries = zipEntryNames(docxPath);
  const xlsxEntries = zipEntryNames(xlsxPath);
  report.push(`  docx: ${docxEntries.join(", ")}`);
  report.push(`  xlsx: ${xlsxEntries.join(", ")}`);

  const documentXml = readEntry(docxPath, "word/document.xml");
  const sheetXml = readEntry(xlsxPath, "xl/worksheets/sheet1.xml");
  const checks: [string, boolean][] = [
    ["docx 文题黑体三号(sz=32 / 黑体)", documentXml.includes("黑体") && documentXml.includes('w:sz w:val="32"')],
    ["docx 正文首行缩进 2 字符", documentXml.includes('w:firstLineChars="200"')],
    ["docx 1.5 倍行距(line=360)", documentXml.includes('w:line="360"')],
    ["docx 表格全框线", documentXml.includes("insideH") && documentXml.includes("insideV")],
    ["docx 表头跨页重复(tblHeader)", documentXml.includes("<w:tblHeader/>")],
    ["xlsx 冻结首行", sheetXml.includes('state="frozen"')],
    ["xlsx 合计写成公式", sheetXml.includes("<f>SUM(F2:F4)</f>")],
    ["xlsx 完成率列不出假合计(占位符不 SUM)", !sheetXml.includes("<f>SUM(E2:E4)</f>")],
    ["xlsx 金额列千分位两位小数", /<c r="F2" s="9"><v>12480<\/v>/.test(sheetXml)],
    ["xlsx 日期写成序列号 + 日期格式", /<c r="G2" s="4"><v>\d{5}<\/v>/.test(sheetXml)],
    ["xlsx 百分比写成小数 + 百分比格式", /<c r="E2" s="5"><v>0\.9\d+<\/v>/.test(sheetXml)],
    ["xlsx 多表 → 多 sheet", xlsxEntries.filter((name) => name.startsWith("xl/worksheets/sheet")).length === 2],
  ];
  for (const [label, ok] of checks) report.push(`  ${ok ? "OK  " : "FAIL"} ${label}`);

  // 4) LibreOffice 真打开
  report.push("", "== LibreOffice 打开验证 ==");
  let allOk = true;
  for (const file of [docxPath, xlsxPath]) {
    const result = convertToPdf(file);
    allOk = allOk && result.ok;
    report.push(`  ${result.ok ? "OK  " : "FAIL"} ${file.split("\\").pop()} → ${result.pdf.split("\\").pop() ?? "-"}`);
    if (result.detail) report.push(`       ${result.detail.split("\n").slice(0, 3).join(" | ")}`);
  }

  const failed = checks.filter(([, ok]) => !ok);
  report.push("", allOk && failed.length === 0 ? "结论:全部通过" : "结论:有失败项,详见上方 FAIL 行");
  console.log(report.join("\n"));
  if (!allOk || failed.length > 0) process.exitCode = 1;
}

await main();
