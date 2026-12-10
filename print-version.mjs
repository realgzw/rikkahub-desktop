// print-version.mjs — 输出当前版本号，供 publish.cmd 使用。
//
// 版本号只有一个事实源：web-ui/src-tauri/tauri.conf.json。
//
// 以前 publish.cmd 要求把人已经把版本号再手打一次（publish.cmd 2.0.0-preview-v10 "..."），
// 那是一个纯粹的手误风险面：打错一位就会发出版本号倒退的包——所有人都收不到更新，而且
// 发布源、安装包、下载页三处看起来都"正常"，没有任何报错。第二次输入的版本号不该存在。

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const confPath = join(root, "web-ui", "src-tauri", "tauri.conf.json");

let version = "";
try {
  version = String(JSON.parse(readFileSync(confPath, "utf8"))?.version ?? "").trim();
} catch (err) {
  console.error(`[print-version] 读不到 ${confPath}: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}

if (!/^\d+\.\d+\.\d+$/.test(version)) {
  console.error(`[print-version] tauri.conf.json 的版本号非法：「${version}」，只能是三段数字 x.y.z`);
  process.exit(1);
}

process.stdout.write(version);
