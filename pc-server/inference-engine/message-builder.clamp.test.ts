// 附件注入预算回归测试。
// 背景:一个 17 工作表的经营预测表提取出 213,678 字符,真实 171,825 tokens(1.24 字符/token),
// 但 estimateTokens 只算 87,711(低估 1.96x)、pi 的 chars/4 只算 53,420(低估 3.22x),
// 于是既没触发压缩、也没提前预警,请求直发 llama.cpp 被"超出上下文窗口"拒绝。

import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { estimateTokens } from "../foundation/utils";
import {
  clampDocumentText,
  DEFAULT_DOCUMENT_CONTEXT_WINDOW,
  DOCUMENT_CONTEXT_BUDGET_RATIO,
  DOCUMENT_ESTIMATE_SAFETY_FACTOR,
} from "./message-builder";

const WINDOW = DEFAULT_DOCUMENT_CONTEXT_WINDOW;
const BUDGET = (WINDOW * DOCUMENT_CONTEXT_BUDGET_RATIO) / DOCUMENT_ESTIMATE_SAFETY_FACTOR;

/** 真实样本:本机跑过的 21 段台账表格(换机器不存在则跳过)。 */
const REAL_SAMPLE = "C:/Users/Administrator/AppData/Local/Rikkahub/pc-data/files/11.extracted.txt";

describe("clampDocumentText", () => {
  test("未超预算(keepRatio>=1)原样返回,不加任何文字", () => {
    const text = "| 项目 | 金额 |\n| A | 100 |";
    const out = clampDocumentText(text, 1);
    expect(out.truncated).toBe(false);
    expect(out.text).toBe(text);
  });

  test("空文本不崩,返回空", () => {
    const out = clampDocumentText("", 0.5);
    expect(out.truncated).toBe(false);
    expect(out.text).toBe("");
  });

  test("超预算时按比例截断并留下可读说明", () => {
    const rows = Array.from({ length: 2000 }, (_, i) => `| 行${i} | ${i * 1.5} | 备注文本${i} |`);
    const text = `## Sheet: 测试\n\n${rows.join("\n")}`;
    const out = clampDocumentText(text, 0.25);

    expect(out.truncated).toBe(true);
    // 正文部分约为原长的 25%,说明文字另算
    expect(out.text.length).toBeLessThan(text.length * 0.35);
    expect(out.text).toContain("已截断");
    expect(out.text).toContain(`${text.length.toLocaleString()} 字符`);
    // 没有后续 sheet 标题 → 应说明是同一张表被截断
    expect(out.text).toContain("截断点落在当前工作表中间");
  });

  test("列出被截掉的工作表名,让用户知道哪些表没进来", () => {
    const one = Array.from({ length: 400 }, (_, i) => `| 甲${i} | ${i} |`);
    const two = Array.from({ length: 400 }, (_, i) => `| 乙${i} | ${i} |`);
    const text = [
      "## Sheet: 总数据 · 第2-401行 / 共401行",
      one.join("\n"),
      "## Sheet: 合同签订情况 · 第2-401行 / 共401行",
      two.join("\n"),
    ].join("\n");

    const out = clampDocumentText(text, 0.45);
    expect(out.text).toContain("已截断");
    // 第一张表在前半段被保留,第二张表应被点名
    expect(out.text).toContain("合同签订情况");
    expect(out.text).toContain("未包含的工作表");
  });

  test("截断提示放在开头,模型先看到再看正文", () => {
    const rows = Array.from({ length: 600 }, (_, i) => `| 行${i} | ${i} |`);
    const text = `## Sheet: 甲 · 第2-601行 / 共601行\n${rows.join("\n")}`;
    const out = clampDocumentText(text, 0.3);
    // 第一行必须是截断提示,否则模型会把部分内容当全文(实测会宣称"看完了")
    expect(out.text.startsWith("[文件已截断]")).toBe(true);
    expect(out.text).toContain("回答时须说明只看到了部分内容");
  });

  test("截断点落在行边界,不把一行表格劈成两半", () => {
    const rows = Array.from({ length: 500 }, (_, i) => `| 项目${i} | ${i} | ${i * 2} | 完整行结尾 |`);
    const text = rows.join("\n");
    const out = clampDocumentText(text, 0.4);
    // 剥掉开头的截断提示与末尾的缺失说明,只留正文
    const body = out.text
      .replace(/^\[文件已截断\][^\n]*\n\n/, "")
      .replace(/\n\n\[[^\]]*\]$/, "");

    // 每行都以"完整行结尾 |"收尾,说明没有切在行中间
    for (const line of body.split("\n")) {
      expect(line.endsWith("完整行结尾 |")).toBe(true);
    }
  });

  test("真实台账样本:截断后估算 token 落回预算内", () => {
    if (!existsSync(REAL_SAMPLE)) return; // 无样本环境跳过

    const raw = readFileSync(REAL_SAMPLE, "utf8");
    const total = estimateTokens(raw);
    // 先确认样本确实是"超预算"的那一类,否则这条测试没有意义
    expect(total).toBeGreaterThan(BUDGET);

    const { text, truncated } = clampDocumentText(raw, BUDGET / total);
    expect(truncated).toBe(true);

    // 截断后(含说明文字)必须回到预算内
    expect(estimateTokens(text)).toBeLessThanOrEqual(BUDGET * 1.02);
    // 且保留内容不能太少——至少要有一半预算的量,否则阈值定得太苛刻
    expect(estimateTokens(text)).toBeGreaterThan(BUDGET * 0.9);
  });

  test("预算换算:128K 窗口下附件可用约 3.6 万估算 token", () => {
    // 128K × 55% ÷ 2 = 36,045。对应真实约 7.2 万 token,加系统提示仍有余量。
    expect(Math.round(BUDGET)).toBe(36_045);
  });
});
