// updates/index.ts — 应用更新检查与下载
// 纪律：负责版本检查、下载源、缓存扫描，不依赖业务状态。

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { fetchWithTimeout } from "../foundation/net";
import { join } from "node:path";
import { skipVersionPath, updatesCacheDir } from "../foundation/paths";
import type { GithubRelease } from "../foundation/types";

// 访问都快(GitHub Release 在国内常需代理)。Windows 走 R2(Rikkahub_<tag>_x64-setup.exe);
// Linux R2 无预编译包,仍走 GitHub Release 直链。
export const UPDATE_R2_BASE = "https://pub-d26eee7d911c4bab937ebe1729a4cefe.r2.dev";

// ── 内网专用:发布源 ────────────────────────────────────────────────────────
// 单位的模型服务器同时充当发布服务器:静态目录 `~/www/intranet-ai/`,由用户级 systemd
// （intranet-ai-feed.service, python3 -m http.server 8081）提供 HTTP 下载。
// 客户端「检查更新」读这里,不再碰 GitHub——内网机器出不去,原来那套 GH API + 302 抓取
// 只会等到超时。目录布局与发布流程见 内网AI工具-更新与发布方案.md。
export const UPDATE_FEED_BASE = "http://192.168.1.86:8081";

/** 发布源 `latest.json` 的结构。publish 脚本生成,人工可改。 */
export interface IntranetReleaseFeed {
  version: string;
  pubDate?: string;
  /** 安装包文件名(ASCII,避免中文 URL 转义问题)。 */
  asset: string;
  size?: number;
  sha256?: string;
  notes?: string[];
}

export async function fetchIntranetFeed(): Promise<IntranetReleaseFeed> {
  // no-store:发布服务器是 python http.server,不带 no-cache 头;客户端侧也不该缓存清单,
  // 否则发版后要等浏览器/中间层过期才看得见新版本。
  const res = await fetchWithTimeout(`${UPDATE_FEED_BASE}/latest.json`, {
    timeoutMs: 8_000,
    cache: "no-store",
    headers: { Accept: "application/json" },
  });
  if (!res.ok) throw new Error(`发布源 latest.json 返回 ${res.status}`);
  const body = (await res.json()) as Partial<IntranetReleaseFeed> | null;
  const version = String(body?.version ?? "").trim().replace(/^v/i, "");
  const asset = String(body?.asset ?? "").trim();
  if (!version || !asset) throw new Error("发布源 latest.json 缺少 version 或 asset 字段");
  return {
    version,
    pubDate: body?.pubDate ? String(body.pubDate) : undefined,
    asset,
    size: typeof body?.size === "number" ? body.size : undefined,
    sha256: body?.sha256 ? String(body.sha256) : undefined,
    notes: Array.isArray(body?.notes) ? body.notes.map((n) => String(n)) : undefined,
  };
}

export function readSkippedVersion(): string {
  try { return readFileSync(skipVersionPath, "utf-8").trim(); } catch { return ""; }
}
export function writeSkippedVersion(version: string) {
  try { writeFileSync(skipVersionPath, version.trim()); } catch { /* best-effort */ }
}

// 版本号唯一修改入口：`bun run version:bump <x.y.z>`（scripts/bump-version.ts），
// 一次同步本处 + tauri.conf.json + Cargo.toml 三处；请勿手改单处（CI 的
// check-version-sync.ts 会红灯）。更新检查用本值对比 GitHub release tag，
// 关于页也原样展示。
export const APP_VERSION = "2.0.0-preview-v10";

export async function fetchGithubLatestRelease(repo: string): Promise<GithubRelease> {
  const res = await fetchWithTimeout(`https://api.github.com/repos/${repo}/releases/latest`, {
    headers: { Accept: "application/vnd.github+json", "User-Agent": "RikkaHub-PC" },
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`GitHub ${res.status}: ${text.slice(0, 300)}`);
  }
  return (await res.json()) as GithubRelease;
}

// Anonymous fallback when api.github.com refuses. github.com/<repo>/releases/latest is a
// regular HTML page that 302-redirects to /releases/tag/v<latest>. We follow the redirect
// manually and pull the tag out of the Location header. No API, no rate limit, no token.
export async function fetchLatestReleaseFromHtmlRedirect(repo: string): Promise<{ tag: string; htmlUrl: string }> {
  const url = `https://github.com/${repo}/releases/latest`;
  const res = await fetchWithTimeout(url, {
    method: "HEAD",
    redirect: "manual",
    headers: { "User-Agent": "RikkaHub-PC" },
  });
  // GitHub returns 302 with Location: /<owner>/<repo>/releases/tag/v<tag> on success.
  const location = res.headers.get("location") ?? "";
  if (!location) {
    throw new Error(`No redirect from ${url} (status ${res.status})`);
  }
  const match = location.match(/\/releases\/tag\/v?([^/?#]+)/i);
  if (!match) {
    throw new Error(`Unrecognized release redirect target: ${location}`);
  }
  const tag = match[1].replace(/^v/i, "");
  const absoluteHtmlUrl = location.startsWith("http") ? location : `https://github.com${location}`;
  return { tag, htmlUrl: absoluteHtmlUrl };
}

// Look for a previously-downloaded installer for this exact version in the temp dir so the
// UI can offer "直接安装" without re-downloading. Matched first by canonical filename, then
// by any *.exe whose name embeds the version tag (tolerates users moving/renaming files).
// Returns null if isNewer is false (don't surface stale installers).
//
// 仅 Windows 调用(buildResponse 里按平台过滤):Linux 的更新是 tar.gz,需要解压后才能
// apply,缓存的 tar.gz 没法直接用,所以 Linux 走"每次重新下载解压"的路径,见 update/download。
export function probeCachedInstaller(
  fileName: string,
  tag: string,
  isNewer: boolean,
  expected?: { size?: number; sha256?: string },
): string | null {
  if (!isNewer || !fileName) return null;
  const wantSize = Number(expected?.size ?? 0);
  const wantSha = String(expected?.sha256 ?? "").trim().toLowerCase();

  // 只认"清单里这一版、并且确实完整"的文件。
  //
  // 原来只判 size > 0,于是下载中断留下的半截包、上一版的残留、甚至别人手工丢进来的
  // 同名 exe 都会被当成"已下载完成"直接呈现给用户 —— 点下去才报 Installer not found,
  // 用户完全不知道该干什么。size 精确比对能挡住绝大多数情况,是 O(1) 的。
  //
  // sha256 不在这里现算:91MB 每次检查更新都哈希一遍太贵。下载完成时已把校验值写进
  // 同名 `.ok`,这里只比对标记 —— 没有标记就等于"没校验过",不认。
  const acceptable = (candidate: string): boolean => {
    try {
      const size = statSync(candidate).size;
      if (size <= 0) return false;
      if (wantSize > 0 && size !== wantSize) return false;
      if (!wantSha) return true;
      const okPath = `${candidate}.ok`;
      if (!existsSync(okPath)) return false;
      return readFileSync(okPath, "utf8").trim().toLowerCase() === wantSha;
    } catch {
      return false;
    }
  };

  try {
    const tmpDir = updatesCacheDir;
    if (!existsSync(tmpDir)) return null;
    const canonical = join(tmpDir, fileName);
    if (existsSync(canonical) && acceptable(canonical)) {
      return canonical;
    }
    for (const entry of readdirSync(tmpDir)) {
      if (!/\.exe$/i.test(entry)) continue;
      if (tag && !entry.includes(tag)) continue;
      const candidate = join(tmpDir, entry);
      if (acceptable(candidate)) return candidate;
    }
  } catch (cacheErr) {
    console.warn("[update/check] cache scan failed:", cacheErr);
  }
  return null;
}
