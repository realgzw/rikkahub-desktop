// updates/cache-probe.test.ts — 缓存安装器探测:只认"清单里这一版、并且确实完整"的文件
//
// 回归的现场(2026-12-10):用户点"重启并更新"报 `Installer not found:
// ...\pc-data\updates\IntranetAI-Setup-2.0.0-preview-v8.exe`。根源是探测只判 size > 0:
// 目录里任何带版本号的 exe 都会被当成"已下载完成"推给 UI,点下去才发现是半截包或残留。
// 对用户来说这是个死胡同——报错讲的是一句他读不懂的英文,也没有任何可做的动作。

import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { updatesCacheDir } from "../foundation/paths";
import { probeCachedInstaller } from "./index";

const SHA = "a".repeat(64);
const ASSET = "IntranetAI-Setup-9.9.9-preview-v9.exe";

function resetCacheDir(): void {
  rmSync(updatesCacheDir, { recursive: true, force: true });
  mkdirSync(updatesCacheDir, { recursive: true });
}

function putExe(name: string, bytes: number, sha?: string): string {
  const path = join(updatesCacheDir, name);
  writeFileSync(path, Buffer.alloc(bytes, 7));
  if (sha) writeFileSync(`${path}.ok`, sha, "utf8");
  return path;
}

afterAll(() => {
  rmSync(updatesCacheDir, { recursive: true, force: true });
});

describe("缓存安装器探测", () => {
  test("完整文件 + 匹配的 .ok 标记才算可安装", () => {
    resetCacheDir();
    const path = putExe(ASSET, 1024, SHA);
    expect(probeCachedInstaller(ASSET, "9.9.9-preview-v9", true, { size: 1024, sha256: SHA })).toBe(path);
  });

  test("半截文件(下载中断的残留)不能冒充已下载", () => {
    resetCacheDir();
    putExe(ASSET, 700, SHA);
    // 清单说 1024,盘上只有 700 —— 收下它就是让用户点安装时才炸。
    expect(probeCachedInstaller(ASSET, "9.9.9-preview-v9", true, { size: 1024, sha256: SHA })).toBeNull();
  });

  test("大小对但没有校验标记:不算(没校验过就不能说可用)", () => {
    resetCacheDir();
    putExe(ASSET, 1024);
    expect(probeCachedInstaller(ASSET, "9.9.9-preview-v9", true, { size: 1024, sha256: SHA })).toBeNull();
  });

  test("标记里的校验值对不上(上一版残留、或被改过)不认", () => {
    resetCacheDir();
    putExe(ASSET, 1024, "b".repeat(64));
    expect(probeCachedInstaller(ASSET, "9.9.9-preview-v9", true, { size: 1024, sha256: SHA })).toBeNull();
  });

  test("没给清单校验值时退回大小比对(兼容旧调用)", () => {
    resetCacheDir();
    const path = putExe(ASSET, 1024);
    expect(probeCachedInstaller(ASSET, "9.9.9-preview-v9", true, { size: 1024 })).toBe(path);
  });

  test("版本不更新或无文件名时一律不返回", () => {
    resetCacheDir();
    putExe(ASSET, 1024, SHA);
    expect(probeCachedInstaller(ASSET, "9.9.9-preview-v9", false, { size: 1024, sha256: SHA })).toBeNull();
    expect(probeCachedInstaller("", "9.9.9-preview-v9", true, { size: 1024, sha256: SHA })).toBeNull();
  });

  test("文件名不规整时,按 tag(完整版本串)认版本并要求同样的完整性", () => {
    resetCacheDir();
    const renamed = putExe(`Copy of ${ASSET}`, 2048, SHA);
    expect(probeCachedInstaller(ASSET, "9.9.9-preview-v9", true, { size: 2048, sha256: SHA })).toBe(renamed);
    // 名字里没有完整版本串的一律不认:同目录可能还有别的版本的包
    putExe("Setup (1) v9 副本.exe", 2048, SHA);
    expect(probeCachedInstaller(ASSET, "1.0.0", true, { size: 2048, sha256: SHA })).toBeNull();
  });
});
