// make-download-page.mjs — 从 latest.json 生成下载页 index.html
//
// 为什么要脚本生成:下载页上的版本号、大小、SHA-256、更新说明都来自同一份清单,
// 手改容易漏(上一版发完还挂着旧版本号和旧校验值)。publish.cmd 在生成 latest.json
// 之后调用本脚本,两边永远一致。
//
// 用法: node make-download-page.mjs [dist/release 目录]

import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const dir = resolve(process.argv[2] ?? join(import.meta.dirname, "dist", "release"));
// PowerShell 5.1 的 `Set-Content -Encoding UTF8` 会写 BOM,JSON.parse 不认,先剥掉。
const feed = JSON.parse(readFileSync(join(dir, "latest.json"), "utf8").replace(/^\uFEFF/, ""));

const sizeMb = feed.size ? (feed.size / 1048576).toFixed(1) : "—";
const pubDate = feed.pubDate ? String(feed.pubDate).slice(0, 10) : "";
const notes = Array.isArray(feed.notes) ? feed.notes : [];
const escapedNotes = notes.map((n) => `      <li>${String(n).replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" }[c]))}</li>`).join("\n");

const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>内网专用 AI 工具 · 下载</title>
<style>
  :root {
    --bg: #f5f7fb;
    --card: #ffffff;
    --text: #1b2434;
    --muted: #6b7789;
    --line: #e3e9f3;
    --brand: #1e4fa3;
    --brand-soft: #eaf1ff;
    --accent: #e07a2f;
  }
  * { box-sizing: border-box; }
  /* 页面加了软件简介后比视口高,不能再靠 flex 垂直居中——内容超出时顶部会被裁掉。
     改成普通块流 + 卡片自身水平居中,顶部永远可见。 */
  body {
    margin: 0;
    min-height: 100vh;
    padding: 24px;
    background: radial-gradient(1200px 600px at 50% -10%, #ffffff 0%, var(--bg) 60%);
    background-attachment: fixed;
    color: var(--text);
    font-family: "Noto Sans SC", "Microsoft YaHei", system-ui, -apple-system, sans-serif;
  }
  .card {
    width: 100%;
    max-width: 560px;
    margin: 0 auto;
    background: var(--card);
    border: 1px solid var(--line);
    border-radius: 18px;
    padding: 32px 32px 26px;
    box-shadow: 0 12px 40px rgba(30, 79, 163, .08);
  }
  .head { display: flex; align-items: center; gap: 14px; margin-bottom: 6px; }
  .logo { width: 52px; height: 52px; border-radius: 12px; background: #fff; border: 1px solid var(--line); object-fit: contain; }
  h1 { font-size: 20px; margin: 0; letter-spacing: .2px; }
  .sub { margin: 2px 0 0; font-size: 13px; color: var(--muted); }
  .meta { display: flex; flex-wrap: wrap; gap: 8px 18px; margin: 20px 0 22px; font-size: 13px; color: var(--muted); }
  .meta b { color: var(--text); font-weight: 600; }
  .btn {
    display: flex; align-items: center; justify-content: center; gap: 8px;
    width: 100%; padding: 14px 18px;
    background: var(--brand); color: #fff; text-decoration: none;
    border-radius: 11px; font-size: 15px; font-weight: 600;
    transition: filter .15s ease;
  }
  .btn:hover { filter: brightness(1.08); }
  .hint { margin: 10px 0 24px; font-size: 12px; color: var(--muted); text-align: center; }
  h2 { font-size: 13px; color: var(--muted); font-weight: 600; margin: 0 0 10px; letter-spacing: .3px; }
  ul { margin: 0 0 22px; padding-left: 18px; font-size: 13.5px; line-height: 1.85; }
  li::marker { color: var(--accent); }
  .sha {
    font-family: ui-monospace, Consolas, monospace; font-size: 11.5px; line-height: 1.6;
    word-break: break-all; background: var(--brand-soft); color: #274472;
    padding: 10px 12px; border-radius: 9px; border: 1px solid #d8e5fb;
  }
  .foot { margin-top: 22px; padding-top: 16px; border-top: 1px solid var(--line); font-size: 12px; color: var(--muted); }
  .foot .contact { color: var(--text); font-weight: 600; font-size: 13px; }
  .about p { margin: 0 0 11px; font-size: 13.5px; line-height: 1.9; color: #3a4553; }
  .about p:last-child { margin-bottom: 22px; }
  @media (max-width: 480px) { .card { padding: 24px 20px 20px; } h1 { font-size: 18px; } }
</style>
</head>
<body>
  <main class="card">
    <div class="head">
      <img class="logo" src="/app-icon.png" alt="标识">
      <div>
        <h1>内网专用 AI 工具</h1>
        <p class="sub">单位内网 · 桌面客户端</p>
      </div>
    </div>

    <div class="meta">
      <span>版本 <b>${feed.version}</b></span>
      <span>大小 <b>${sizeMb} MB</b></span>
      <span>平台 <b>Windows x64</b></span>
      ${pubDate ? `<span>发布 <b>${pubDate}</b></span>` : ""}
    </div>

    <a class="btn" href="${feed.asset}" download>下载安装包</a>
    <p class="hint">已装旧版的机器，打开软件 → 设置 › 关于 › 检查更新，可直接升级</p>

    <h2>软件简介</h2>
    <div class="about">
      <p>「内网专用 AI 工具」是面向单位内部的大模型对话客户端，Windows 桌面程序，背后连的是单位自建的模型服务（Qwen4 35B）。它不访问外部网络，对话内容与上传的文件全部留在内网，适合处理不宜外发的材料。</p>
      <p>用法和常见的 AI 助手一样：把问题打进去，或者把文档拖进来，让它读、让它改、让它总结。支持常见的表格与文档格式，可以就一份表格直接提问，也能让它按你的要求整理成段落或清单。上下文 128K，一次装得下十几万字，写长材料、读长报告都够用；对话变长后会自动压缩，不必手动清理。</p>
      <p>适合的场景有：起草与润色材料、读长报告提要点、整理表格数据、翻译改写、把零散记录归并成结构化文档。不太适合的：需要联网查最新信息（内网出不去）、需要生成图片、以及不能接受早期细节被压缩的超长对话。</p>
      <p>和公网工具不同的是，模型入口固定且只读，只有单位这一套。换来的是不用申请账号、不用配代理，装完就能用，数据处理全程在内网闭环。服务器端更换模型时，客户端会在启动后自动同步模型名与上下文长度，不需要重装，也不用重新要安装包。</p>
      <p>安装包约 87 MB，双击安装，装在本机用户目录下，不需要管理员权限。若提示选择安装路径，之前装过旧版的请改回原来的目录，否则会出现两份程序。聊天记录和上传过的文件存在程序目录的 pc-data 文件夹里，换电脑时整个拷过去就能接着用。</p>
      <p>已经装过的同事不必重新下载。打开软件 → 设置 › 关于 › 检查更新，有新版本会提示，确认后自动下载安装。</p>
    </div>

    <h2>本次更新</h2>
    <ul>
${escapedNotes || "      <li>—</li>"}
    </ul>

    <h2>文件校验（SHA-256）</h2>
    <div class="sha">${feed.sha256 ?? "—"}</div>

    <div class="foot">
      <div class="contact">问题反馈请联系研发运维部</div>
      <div style="margin-top:6px">本页仅限单位内网访问</div>
    </div>
  </main>
</body>
</html>
`;

writeFileSync(join(dir, "index.html"), html, "utf8");
console.log(`index.html 已生成: ${feed.version} (${sizeMb} MB)`);
