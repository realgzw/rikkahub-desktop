// api/handlers/update.ts — 应用更新路由（update/check|download|apply|skip）
// 纪律：检查走单位内网发布源（2026-12-09 改）；下载/覆盖安装流程沿用上游实现。

import { chmodSync, copyFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { updatesCacheDir } from "../../foundation/paths";
import { readWithIdleTimeout } from "../../foundation/net";
import { RUNNING_IN_CONTAINER, RUNTIME_PLATFORM } from "../../foundation/platform";
import { compareSemver, isReleaseVersion } from "../../foundation/utils";
import {
  APP_VERSION,
  fetchIntranetFeed,
  probeCachedInstaller,
  readSkippedVersion,
  UPDATE_FEED_BASE,
  UPDATE_R2_BASE,
  writeSkippedVersion,
} from "../../updates/index";
import { error, json, readJson, sseHeaders } from "../request";

export async function handleUpdateRoutes(request: Request, _url: URL, path: string): Promise<Response | null> {
  // -- Update check / download ---------------------------------------------------
  // Queries GitHub Releases for the latest published release of the PC repo, compares its
  // tag (e.g. "v1.0.1") to APP_VERSION, and returns the diff so the About page can decide
  // whether to prompt the user. Unauthenticated GitHub API is capped at 60 req/hr/IP and
  // can 403 when the user's IP (or anyone behind the same NAT) has been hammering GitHub;
  // when that happens we fall back to scraping the public `github.com/<repo>/releases/latest`
  // redirect, which doesn't hit the API and isn't rate-limited.
  // ── 内网专用:检查更新走单位发布源(2026-12-09)────────────────────────────
  // 原来查 GitHub Releases(HEAD 302 拿 tag + API 拿 asset 地址),内网机器出不去,只会
  // 等到超时。现在读 http://192.168.1.86:8081/latest.json——服务器静态目录里的清单,由
  // publish 脚本生成。只比版本号;下载与安装流程(update/download + Tauri launch_installer)
  // 原样沿用,只把 URL 白名单放行了内网发布源。
  if (path === "update/check" && request.method === "GET") {
    try {
      const feed = await fetchIntranetFeed();
      const latest = feed.version;
      // 清单版本号必须是 x.y.z。非法形态(带 prerelease 的 2.0.0-preview-v10)过去会让
      // 比较器按字典序给出"比 v9 旧"的结论,客户端于是静默收不到更新——报错比沉默好。
      if (!isReleaseVersion(latest)) {
        return error(`发布清单的版本号格式非法：「${latest}」。发布源应只使用三段数字（如 2.0.11）`, 502);
      }
      const isNewer = compareSemver(latest, APP_VERSION) > 0;
      const skipped = readSkippedVersion();
      const fields: Record<string, unknown> = {
        latest,
        title: `v${latest}`,
        // 清单里 notes 是字符串数组;对话框按纯文本渲染,拼成一段项目符号列表。
        notes: (feed.notes ?? []).map((line) => `• ${line}`).join("\n"),
        htmlUrl: `${UPDATE_FEED_BASE}/`,
        downloadUrl: `${UPDATE_FEED_BASE}/${encodeURIComponent(feed.asset)}`,
        fileName: feed.asset,
        size: feed.size ?? 0,
        sha256: feed.sha256 ?? "",
        source: "intranet",
        current: APP_VERSION,
        isNewer,
        isSkipped: isNewer && latest === skipped,
        platform: RUNTIME_PLATFORM,
        containerized: RUNNING_IN_CONTAINER,
      };
      // 缓存探测只对 Windows 有意义(.exe 安装器可直接启动);Linux 的 tar.gz 不能直接 apply。
      if (!RUNNING_IN_CONTAINER && RUNTIME_PLATFORM === "win") {
        fields.cachedInstallerPath = probeCachedInstaller(feed.asset, latest, isNewer && !fields.isSkipped, {
          size: feed.size,
          sha256: feed.sha256,
        });
      }
      return json(fields);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      return error(`检查更新失败:连不上内网发布服务器 ${UPDATE_FEED_BASE}(${detail})`, 502);
    }
  }

  // Downloads a release asset to the temp dir's rikkahub-updates subfolder and returns the
  // local path. Windows: the UI then asks the Tauri shell to launch the .exe installer.
  // Linux: the UI calls update/apply to swap the running binary. The user explicitly confirms
  // the restart so we don't race a process that's about to be replaced.
  if (path === "update/download" && request.method === "POST") {
    // 流式下载:响应是 text/event-stream,边下载边写盘边推 progress 事件,完成推 done(含
    // 本地路径)/error。前端用 fetch + ReadableStream 解析——之前用 arrayBuffer 一次性下完
    // 才返回,前端 XHR onprogress 下载期间收不到任何字节,进度条纹丝不动。
    let body: { url?: string; fileName?: string; sha256?: string };
    try {
      body = await readJson<{ url?: string; fileName?: string; sha256?: string }>(request);
    } catch {
      return error("Invalid request body", 400);
    }
    const expectedSha = String(body.sha256 ?? "").trim().toLowerCase();
    const url = String(body.url ?? "").trim();
    // 只放行内网发布源、GitHub 与自建 R2 镜像,缩小 URL 被篡改时的攻击面。
    // 批次二 R5-5:R2 侧此前用 pub-[a-f0-9]+\.r2\.dev 泛匹配,等于放行【任何人】的 R2
    // 公共桶——配合 probeCachedInstaller"文件名含版本号的 .exe 即缓存安装器",已授权
    // 客户端可诱导下载任意 exe 并在下次检查更新时被当作"直接安装"候选。收紧为
    // UPDATE_R2_BASE 的精确 host。
    //
    // 内网发布源(2026-12-09)是 http:// 而非 https://(内网不签证书),所以协议检查不能
    // 再一刀切要求 https:内网 host 允许 http,其余仍必须 https。
    const parsed = (() => {
      try {
        return new URL(url);
      } catch {
        return null;
      }
    })();
    const host = parsed?.host.toLowerCase() ?? "";
    const r2Host = new URL(UPDATE_R2_BASE).host.toLowerCase();
    const feedHost = new URL(UPDATE_FEED_BASE).host.toLowerCase();
    const isFeedHost = host === feedHost;
    const allowedProtocol = isFeedHost ? parsed?.protocol === "http:" || parsed?.protocol === "https:" : parsed?.protocol === "https:";
    if (!parsed || !allowedProtocol) return error("Invalid download URL", 400);
    if (host !== "github.com" && host !== r2Host && !isFeedHost && !/^[a-z0-9-]+(\.[a-z0-9-]+)*\.githubusercontent\.com$/.test(host)) {
      return error(`Refusing to download from untrusted host: ${host}`, 400);
    }
    const sanitized = String(body.fileName ?? "").replace(/[^A-Za-z0-9._\-]/g, "") || "rikkahub-update";
    // Windows: launch_installer 只认 .exe(lib.rs 路径检查);Linux: asset 是 tar.gz,保留原名。
    const fileName = RUNTIME_PLATFORM === "win"
      ? (/\.exe$/i.test(sanitized) ? sanitized : `${sanitized}.exe`)
      : sanitized;
    mkdirSync(updatesCacheDir, { recursive: true });
    const targetPath = join(updatesCacheDir, fileName);

    // 批次二 R5-5:下载流补 cancel 处理。此前客户端断开后 fetch/写盘循环只能靠 enqueue
    // 抛错间接终止,Bun 的 file writer 不走 end(),半截文件+句柄一直留到 GC。现在:
    //   cancel → abort 上游 fetch → 读循环立刻抛 AbortError → finally 统一收尾。
    // 半截文件必须删:probeCachedInstaller 把"文件名含版本号且 size>0 的 .exe"当作可
    // 直接安装的缓存安装器,残留的半截安装包会在下次检查更新时被当成完整品提供给用户。
    const abort = new AbortController();
    const stream = new ReadableStream({
      async start(controller) {
        const encoder = new TextEncoder();
        const send = (obj: Record<string, unknown>) => {
          try {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(obj)}\n\n`));
          } catch { /* 客户端已断开(cancel 已触发),丢弃事件 */ }
        };
        let writer: ReturnType<ReturnType<typeof Bun.file>["writer"]> | null = null;
        let downloadComplete = false;
        try {
          // 专题7:下载流空闲看门狗。CDN 静默挂死(TCP 通但不回字节)时,若无上限,
          // 响应头等待或 reader.read() 永久悬挂,前端进度条永久卡住且无错误提示。
          // 超时抛错后走下方 catch:推 error 事件、abort 掉底层连接、finally 删半截文件。
          const res = await readWithIdleTimeout(
            () => fetch(url, { redirect: "follow", headers: { "User-Agent": "RikkaHub-PC" }, signal: abort.signal }),
            30_000,
            "下载连接超时：30s 内未收到服务器响应",
          );
          if (!res.ok || !res.body) {
            // D2(复查):错误分支的正文读取同样要看门狗——非 2xx 头到达后服务器悬挂不回
            // 正文时 res.text() 会永久挂起,进度条卡死且无报错。超时/失败都按空文案处理。
            const text = res.ok
              ? "no response body"
              : await readWithIdleTimeout(() => res.text(), 10_000, "error body timeout").catch(() => "");
            send({ type: "error", message: `Download failed: ${res.status} ${String(text).slice(0, 200)}` });
            return;
          }
          const total = Number(res.headers.get("content-length") || 0);
          const reader = res.body.getReader();
          writer = Bun.file(targetPath).writer();
          let received = 0;
          while (true) {
            const { done, value } = await readWithIdleTimeout(
              () => reader.read(),
              60_000,
              "下载停滞：60s 未收到任何数据，已中断（网络或下载源异常，请重试）",
            );
            if (done) break;
            await writer.write(value);
            received += value.length;
            const percent = total > 0 ? Math.round((received / total) * 100) : 0;
            send({ type: "progress", loaded: received, total, percent });
          }
          await writer.end();
          writer = null;

          // 落盘后立刻按发布清单校验 sha256。内网是明文 http，中间还可能被代理或缓存
          // 改坏；"下完了但包是坏的"比"下载失败"更难查——用户点安装才炸，而且报的不
          // 是下载错误。校验不过就删掉，让重试重新下。
          if (expectedSha) {
            const actual = new Bun.CryptoHasher("sha256")
              .update(await Bun.file(targetPath).arrayBuffer())
              .digest("hex");
            if (actual !== expectedSha) {
              try { unlinkSync(targetPath); } catch { /* 可能已被删 */ }
              send({ type: "error", message: "安装包校验失败（与发布清单不一致），请重试；反复失败请联系管理员重新发布" });
              return;
            }
            // 校验通过就写同名 .ok 标记。检查更新据此认定"这一版完整可用"，不必每次都
            // 把 91MB 哈希一遍（见 updates/index.ts 的 probeCachedInstaller）。
            try { writeFileSync(`${targetPath}.ok`, expectedSha, "utf8"); } catch { /* 标记写不了最多下次重下 */ }
          }
          downloadComplete = true;

          if (RUNTIME_PLATFORM === "win") {
            // targetPath 指向 .exe 安装器,前端交给 Tauri launch_installer。
            send({ type: "done", path: targetPath, size: received });
            return;
          }
          // Linux: 下载的是 tar.gz(二进制 + 前端资源),解压后返回内部二进制路径,
          // update/apply 据此连同同目录的 web-ui 一起替换。
          const extractBase = fileName.replace(/\.tar\.gz$/i, "") || "rikkahub-pc";
          const extractDir = join(updatesCacheDir, `extracted-${extractBase}`);
          try { rmSync(extractDir, { recursive: true, force: true }); } catch { /* 清理上一次解压残留 */ }
          mkdirSync(extractDir, { recursive: true });
          const tar = Bun.spawnSync(["tar", "xzf", targetPath, "-C", extractDir]);
          if (tar.exitCode !== 0) {
            send({ type: "error", message: `解压更新包失败：${tar.stderr?.toString().trim() || `tar exited ${tar.exitCode}`}` });
            return;
          }
          // 解压后约定结构:extractDir/rikkahub-pc/rikkahub-pc (+ extractDir/rikkahub-pc/web-ui/)
          const innerExe = join(extractDir, "rikkahub-pc", "rikkahub-pc");
          if (!existsSync(innerExe) || statSync(innerExe).size === 0) {
            send({ type: "error", message: "解压后未找到可执行文件（更新包结构异常）" });
            return;
          }
          try { chmodSync(innerExe, 0o755); } catch { /* best-effort */ }
          send({ type: "done", path: innerExe, size: received });
        } catch (err) {
          // 看门狗超时后底层 fetch 仍挂着(race 无法取消 promise),显式 abort 释放连接。
          try { abort.abort(); } catch { /* 已 abort 或未发起 */ }
          send({ type: "error", message: err instanceof Error ? err.message : String(err) });
        } finally {
          if (writer) {
            try { await writer.end(); } catch { /* 尽力关句柄 */ }
          }
          if (!downloadComplete) {
            try { unlinkSync(targetPath); } catch { /* 可能尚未创建 */ }
          }
          try { controller.close(); } catch { /* cancel 后流已关闭 */ }
        }
      },
      cancel() {
        abort.abort();
      },
    });
    return new Response(stream, { headers: sseHeaders({ "Cache-Control": "no-store" }) });
  }
  // Linux only: 把刚下载并解压的新版本(二进制 + 前端资源)原地替换到当前应用目录。
  // download 已把 tar.gz 解压到 <tmp>/rikkahub-updates/extracted-*/rikkahub-pc/,其中含新
  // 二进制和 web-ui。这里:
  //   1. 用 staging + rename 原子替换 web-ui 目录(routeStatic 每次请求重读,换完立即生效)
  //   2. rename 新二进制覆盖正在运行的二进制(Linux 允许,旧进程继续用旧 inode 直到退出)
  // 替换成功后前端提示用户重启;systemd 配 Restart=always 的会自动拉起新版本。
  //
  // Windows 走 Tauri NSIS 安装器,macOS 暂不支持原地更新 —— 都在此拒绝。Docker 也不行
  // (容器重建即丢失替换),应 docker pull。
  if (path === "update/apply" && request.method === "POST") {
    if (RUNTIME_PLATFORM !== "linux") return error("仅 Linux 支持原地更新", 400);
    if (RUNNING_IN_CONTAINER) return error("容器化部署无法原地更新，请通过 docker pull 升级镜像", 400);
    try {
      const body = await readJson<{ path?: string }>(request);
      const srcExe = String(body.path ?? "").trim();
      if (!srcExe) return error("缺少更新文件路径", 400);
      const resolvedSrcExe = resolve(srcExe);
      if (!existsSync(resolvedSrcExe)) return error("更新文件不存在", 404);
      if (statSync(resolvedSrcExe).size === 0) return error("更新文件为空", 400);

      // Security: srcExe 必须在我们的受信任更新目录树内(download 解压到这里),否则一个构造
      // 的请求可能让我们把任意文件拷到可执行路径上。
      const updatesDir = resolve(updatesCacheDir);
      const rel = relative(updatesDir, resolvedSrcExe);
      if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
        return error("更新文件路径不在受信任目录内", 400);
      }

      const currentExe = resolve(process.execPath);
      const currentAppDir = dirname(currentExe);
      if (!existsSync(currentExe)) return error(`当前可执行文件路径无效：${currentExe}`, 500);

      // 新应用目录 = 解压出的 rikkahub-pc/(新二进制的同级目录,含新 web-ui)。
      const newAppDir = dirname(resolvedSrcExe);

      // ── 1. 替换随包资源目录 (web-ui / icons / fonts) ────────────────────
      // 拷到 .<name>.new 再原子 rename 覆盖。cp 失败不致命(新版本可能没改该目录):记
      // warning 后继续 —— 避免资源替换的小问题阻塞整个更新;但 rename 交换半途失败意味着
      // 旧目录已被挪走、状态不确定,必须回滚。返回值区分这两种失败,由调用侧决定后果:
      // web-ui 交换失败要中止更新(二进制换了前端没换,重启后前后端版本错位);
      // icons/fonts 是 8-5 起随包分发的品牌图标/内置字体,失败只降级显示,不阻塞。
      const swapAppResourceDir = (name: string): "ok" | "copy_failed" | "swap_failed" => {
        const currentDir = join(currentAppDir, name);
        const newDir = join(newAppDir, name);
        if (!existsSync(newDir)) return "ok"; // 更新包不带该目录(老包):跳过
        const staging = join(currentAppDir, `.${name}.new`);
        const bak = join(currentAppDir, `.${name}.bak`);
        try {
          if (existsSync(staging)) rmSync(staging, { recursive: true, force: true });
          const cp = Bun.spawnSync(["cp", "-r", newDir, staging]);
          if (cp.exitCode !== 0) {
            console.warn(`[update/apply] cp ${name} to staging failed:`, cp.stderr?.toString().trim());
            return "copy_failed";
          }
          if (existsSync(currentDir)) {
            if (existsSync(bak)) rmSync(bak, { recursive: true, force: true });
            try { renameSync(currentDir, bak); } catch { /* 首次安装可能没有旧目录 */ }
            try {
              renameSync(staging, currentDir);
              try { rmSync(bak, { recursive: true, force: true }); } catch { /* */ }
            } catch (swapErr) {
              console.warn(`[update/apply] ${name} swap failed, rolling back:`, swapErr);
              try { if (existsSync(bak)) renameSync(bak, currentDir); } catch { /* */ }
              return "swap_failed";
            }
          } else {
            // 当前没有该目录(异常状态或老部署),直接把 staging 就位。
            renameSync(staging, currentDir);
          }
          return "ok";
        } catch (err) {
          console.warn(`[update/apply] ${name} update skipped:`, err);
          return "copy_failed";
        }
      };

      if (swapAppResourceDir("web-ui") === "swap_failed") {
        return error("替换前端资源失败，更新未完成", 500);
      }
      swapAppResourceDir("icons");
      swapAppResourceDir("fonts");

      // ── 2. 备份 + 原子替换二进制 ───────────────────────────────────────
      // 必须同时绕开两个 Linux 约束:
      //   (a) currentExe 正在运行:Linux 禁止 write/open 它(ETXTBSY),但同文件系统内的
      //       rename(2) 可以覆盖它——rename 只改目录项,旧 inode 留给运行中的进程直到退出,
      //       下次启动即用新版本。这是 Linux 自更新二进制的标准机制。
      //   (b) 下载的新二进制在 /tmp,常与安装目录(/home/...)不在同一文件系统,跨设备
      //       rename 直接 EXDEV。
      // 旧逻辑"rename(源→目标),失败 fallback copy"两头堵死:跨设备 rename→EXDEV,
      // fallback 直接 copy 目标→ETXTBSY(运行中)。正解:先 copy 到安装目录下的临时文件
      // (跨设备 copy 合法,目标是新文件不触发 ETXTBSY),再在同文件系统内 rename 覆盖当前
      // 二进制(同设备不 EXDEV,且能覆盖运行中的二进制)。与上面 web-ui 的 staging+rename
      // 同构。
      const backupPath = `${currentExe}.bak`;
      try {
        if (existsSync(backupPath)) unlinkSync(backupPath);
        copyFileSync(currentExe, backupPath);
      } catch (backupErr) {
        console.warn("[update/apply] binary backup skipped:", backupErr);
      }
      const stagingExe = `${currentExe}.new`;
      try {
        copyFileSync(resolvedSrcExe, stagingExe);
        try { chmodSync(stagingExe, 0o755); } catch { /* */ }
        renameSync(stagingExe, currentExe);
      } catch (swapErr) {
        try { if (existsSync(stagingExe)) unlinkSync(stagingExe); } catch { /* */ }
        console.warn("[update/apply] binary swap failed:", swapErr);
        return error(`替换二进制失败：${swapErr instanceof Error ? swapErr.message : String(swapErr)}`, 500);
      }

      return json({ status: "ok", exePath: currentExe, backupPath: existsSync(backupPath) ? backupPath : null, needRestart: true });
    } catch (err) {
      return error(`应用更新失败：${err instanceof Error ? err.message : String(err)}`, 500);
    }
  }
  if (path === "update/skip" && request.method === "POST") {
    const body = await readJson<{ version?: string }>(request);
    const version = String(body.version ?? "").trim().replace(/^v/i, "");
    if (!version) return error("Missing version", 400);
    writeSkippedVersion(version);
    return json({ status: "ok", skipped: version });
  }
  return null;
}
