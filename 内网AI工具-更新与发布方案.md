# 内网 AI 工具 · 更新与发布方案

> 2026-12-09 · 针对两个问题：① 模型改名后怎么最快同步到各客户端 ② 安装包怎么分发与迭代

---

## 一、现状（为什么现在模型改名很麻烦）

模型名是**编译期常量**：

```ts
// pc-server/model-providers/index.ts
export const INTERNAL_MODEL_NAME = "qwen4-35b-a3b-ud-q5_k_xl";
export const INTERNAL_CONTEXT_WINDOW = 131_072;
```

而且 `applyInternalEntryOnly()` 每次启动都会**用这个常量覆盖** `state.json` 里的值。所以服务器换了模型别名，结果是：

- 改一行代码 → `bun run compile`（30s）→ 打安装包（4.5min）→ 逐个通知同事重装
- 中间任何一步漏掉，客户端就报"模型不存在"

一套流程半小时起步，还得所有人都重装一次 91MB 的包。

---

## 二、三种做法对比

| | 静态常量（现状） | 动态**配置文件** | 动态**探测服务器** |
|---|---|---|---|
| 换模型要做什么 | 改代码 + 重打包 + 全员重装 | 改服务器上一个 JSON，客户端下次启动生效 | 什么都不用做，服务器一重启客户端自动跟上 |
| 改的延迟 | 半小时 + 全员 | 下次启动（或手动刷新） | 下次启动 / 手动刷新 |
| 客户端改动量 | 0 | 中（新增拉取逻辑 + 缓存） | 中（同上，但不用人维护文件） |
| 失败风险 | 无 | 文件写错 → 全员起不来 | 服务器挂了 → 必须靠缓存兜底 |
| 额外好处 | — | 能带显示名、上下文、开关等任意字段 | `/v1/models` 是 OpenAI 标准接口，零维护 |

**推荐：动态探测 + 配置文件兜底，二者合并成同一套机制。**

理由：`/v1/models` 本来就是 llama.cpp 提供的标准接口，模型换别名它自动跟着变，不需要任何人记得去改文件。而"配置文件"真正有价值的地方不是模型名（那个能探测），是那些探测不出来的东西——中文显示名、上下文窗口、是否开放某功能。

---

## 三、推荐方案：三级兜底

```
① 代码常量（出厂默认）  ← 永远存在，保证离线也能启动
        ↓ 启动后异步覆盖
② state.json 缓存（上次同步成功值）  ← 服务器连不上时用这个
        ↓ 启动后 2s 异步探测
③ 服务器实时值（/v1/models + /props）
```

### 为什么必须"异步 + 三级"

内网客户端第一步是能打开。如果启动时同步等服务器，网关一抽风，全公司打不开软件。所以探测必须放在**界面已经可用之后**，失败就静默保留缓存，绝不能阻塞、不能弹错。

### 具体行为

| 时机 | 动作 |
|---|---|
| 启动后 2 秒 | `GET http://192.168.1.86:8080/v1/models`，取第一个 id；与当前不同则更新 `provider.models[0].modelId`，落盘，广播 settings 事件（前端即时刷新显示名） |
| 同上 | `GET /props`（llama.cpp 专有）取 `default_generation_settings.n_ctx` → 更新 `INTERNAL_CONTEXT_WINDOW` 的运行值，用量环和自动压缩的分母跟着准 |
| 设置 › 模型 | 加一行「当前模型 · 上次同步 14:32」+「立即检测」按钮 |
| 请求返回 404 / model not found | 触发一次立即重探（模型刚换、缓存还旧的情况），成功则自动重试原请求一次 |

### 关键设计：模型引用为什么不会断

模型有三层 id，改名只动第 3 层：

| 层 | 值 | 谁在用 |
|---|---|---|
| provider id | `48bee627-…` | 固定不变 |
| model id（逻辑） | `058d0123-…` | **聊天记录、`chatModelId` 都存这个** |
| `modelId`（真实名） | `qwen4-35b-a3b-ud-q5_k_xl` | 只在发出请求时拼进 body |

所以改真实模型名，历史会话一条都不会断——这也是现在这套结构的最大优点，动态同步只是把"改常量重编译"换成"改一个字段"。

### 显示名怎么办

`/v1/models` 只有 id，没有中文名。两级：

1. 默认：显示名 = 模型 id（够用，不会错）
2. 需要中文名：服务器放 `client-config.json`，字段可选覆盖

```json
{
  "displayName": "Qwen4 35B (Q5_K_XL)",
  "contextWindow": 131072,
  "notes": "2026-12 更换为 Q5 量化版"
}
```

客户端拉不到这个文件也不影响，只是显示 id。

### 改动清点（预估）

| 文件 | 改动 |
|---|---|
| `model-providers/index.ts` | `INTERNAL_MODEL_NAME` 从"唯一真值"降为"出厂默认"；新增 `syncInternalModel()` |
| `persistence/state-load.ts` | `applyInternalEntryOnly()` 改为：**保留**上次同步的 modelId，不再无条件覆盖 |
| `bootstrap.ts` | 启动完成后注册一次延迟探测（非阻塞） |
| `api/handlers/settings.ts` | 加 `POST settings/model/refresh` 手动检测 |
| 前端 `settings/models` | 显示当前模型 + 同步时间 + 刷新按钮 |

工作量约半天，全部有测试兜底（`internal-entry-only.test.ts` 已有 10 条回归）。

---

## 四、安装包分发与迭代

### 服务器布局

```
/srv/intranet-ai/
├── index.html                      下载页
├── latest.json                     更新清单（客户端读这个）
├── app-icon.png
└── releases/
    ├── IntranetAI-Setup-2.0.0-preview-v6.exe
    └── IntranetAI-Setup-2.0.0-preview-v7.exe   ← 历史版本保留，便于回滚
```

中文文件名在 URL 里要转义、贴到聊天里也容易乱码，所以发布时统一重命名成 ASCII。

### 访问地址（已上线）

| 用途 | 地址 |
|---|---|
| 下载页 | `http://192.168.1.86:8081/` |
| 更新清单 | `http://192.168.1.86:8081/latest.json` |
| 直链 | `http://192.168.1.86:8081/IntranetAI-Setup-<version>.exe` |

端口选 8081：8080 是模型服务（Stratra 的 python 进程），不动。

### HTTP 服务（已落地）

服务器实况：Ubuntu 24.04，无 nginx、无 node/bun、`gzw` 无免密 sudo。所以走最轻的路：

| 项 | 值 |
|---|---|
| 发布目录 | `/home/gzw/www/intranet-ai/` |
| 服务脚本 | `~/www/intranet-ai-feed.py`（`ThreadingHTTPServer` + 访问日志） |
| systemd | 用户级 `intranet-ai-feed.service`，`Restart=always` |
| 启动 | `systemctl --user enable --now intranet-ai-feed.service` |

> **注意 `Linger=no`**：服务器重启后要等 `gzw` 登录才会自启。要开机即起，需 root 执行一次 `loginctl enable-linger gzw`。目前重启后需要人工登一次。

### 发布流程（两条命令）

```cmd
bun run version:bump 2.0.11                                  rem 先改版本号（pc-server 下）
publish.cmd "修复 xxx;新增 yyy"                                rem 构建 + 上传
publish.cmd "只改配置" --skip-build                            rem 只收集 + 上传
```

内部做五件事：
1. `bun run compile`（后端 → dist/rikkahub-pc.exe），顺手还原构建噪音文件
2. 前端 build（先删 build 目录，安全策略会拦批量删除）
3. `tauri build` 出 NSIS
4. 重命名 ASCII + 算 SHA-256 + 生成 `latest.json`
5. scp 到服务器 + curl 自检

**版本号只有一个入口，且不在发布命令里**：`bun run version:bump <x.y.z>` 一次改四处（`updates/index.ts` 的 `APP_VERSION`、`tauri.conf.json`、`Cargo.toml`、`about.tsx`），`publish.cmd` 再用 `print-version.mjs` 从 `tauri.conf.json` 读回来，命令行不接受版本号参数。

这条约束是 2026-12-10 换来的：以前版本号要在发布命令里再手打一次，打错一位就发出版本号倒退的包——所有人都收不到更新，而发布源、安装包、下载页三处看起来都正常。

**版本号只用三段数字（`2.0.11`）**，不带 `preview` 之类后缀。带后缀的形态（`2.0.0-preview-v10`）在比较时按什么规则排序取决于实现，2026-12-10 就因此把 v10 判成了比 v9 旧，导致所有旧版客户端收不到更新。`version:bump` 和 `latest.json` 生成都硬校验这一点。

### 客户端"检查更新"（已改到内网源）

`api/handlers/update.ts` 的 `update/check` 读 `latest.json`，版本号比 `APP_VERSION` 大就提示。下载走内网直链，URL 白名单只放行发布源 host（http 允许，其余仍要求 https）。

关于页「检查更新」已加回，点一下就能升，不用再挨个发链接。

---

## 五、需要拍板的三件事

1. **动态同步做不做**：推荐做，半天工作量，之后换模型零操作
2. **HTTP 服务用哪个**：等 SSH 通了看服务器现状再定，倾向 nginx（稳、同事浏览器兼容好）
3. **客户端自动更新改不改成内网源**：推荐改，否则每次发版还得手动通知

---

## 六、当前进度

- [x] 安装包已打包：`内网专用AI工具_2.0.0-preview-v6_x64-setup.exe`（91,108,265 字节）
- [x] 发布页与 `latest.json` 已生成（本地 `dist/release/`）
- [ ] 上传服务器 — **阻塞：SSH 密钥未被服务器接受**
- [ ] HTTP 服务配置
- [ ] 客户端检查更新指向内网
- [ ] 模型名动态同步
