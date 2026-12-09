// pc-server/model-providers/index.ts — Provider/Model 配置与元数据
// 纪律：负责 Provider 和 Model 的默认值、能力推断、排序与迁移常量；不直接写 state.json。

import type { Assistant, JsonValue, Model, Provider } from "../foundation/types";
import { fetchWithTimeout } from "../foundation/net";
import { id, isRecord, mergeObjects, uniqueStrings } from "../foundation/utils";
import { hostOfProvider } from "../inference-engine/message-builder";
import { saveState, state } from "../persistence/json-store";
import { OAUTH_FLOWS } from "./auth/flows";
import { registerSelfHostedContextWindow } from "./model-limits";
import { isKimiK3Model, isKimiReasoningModel } from "./request-dialect";

// DEFAULT_AUTO_MODEL_ID(标题/翻译/压缩等辅助任务的兜底模型)挪到文件下半部的
// 内网入口常量块之后定义——它现在指向内部模型,而 const 有 TDZ,不能在这里前向引用。

export function inferModelAbilities(modelId: string): string[] {
  const name = modelId.toLowerCase();
  const abilities: string[] = [];
  if (/(^|[/:_-])(gpt-[4-6]|o[134]|claude|gemini|deepseek|qwen|qwq|qvq|glm|kimi|moonshot|doubao|hunyuan|hy[3-9]|grok|llama|mistral|mixtral|command|sonar|perplexity|mimo|minimax|longcat|step|muse)/i.test(modelId) || isKimiK3Model(modelId)) {
    abilities.push("TOOL");
  }
  // Reasoning detection mirrors Android's ModelRegistry. Note that Claude family names like
  // `claude-opus-4-6` don't contain literal "claude-4" as a substring (there's `opus` between),
  // so we match either the legacy `claude-3.7 / claude-4` patterns OR any modern variant of
  // claude-{opus,sonnet,haiku}-X to catch all Anthropic models 3.5+ which all support thinking.
  // Kimi 代际走方言谓词(K2.5 起全系支持思考;正则无 kimi 模式曾致能力位缺失,
  // UI 推理选项不显示、两引擎思考链路未激活)。存量模型由启动时 enrichModel 并集自愈。
  // gemini-4:2026-10 对齐安卓 ModelRegistry.GEMINI_4 抢先登记(彼时模型未发布,
  // 3.x 起全系 reasoning 的代际语义延续)。
  if (
    /(gpt-[56]|^o[134]|[/:_-]o[134]|reason|reasoning|thinking|deepseek-r1|deepseek-reasoner|deepseek-v4|deepseek.*v4|deepseek-flash|qwq|qvq|qwen3|glm-[45]|glm-z1|hunyuan-a13b|[/:_-]hy[3-9]|^hy[3-9]|mimo-v2|mimo-v3|minimax[-/_]?m[-._]?3|longcat|step[-._]?3|muse|claude-3[.-]7|claude-4|claude-(opus|sonnet|haiku)-(3[.-]7|[4-9]|\d{2,})|gemini-2[.-]5|gemini-[34]|grok-4)/i.test(
      name,
    ) ||
    isKimiReasoningModel(name)
  ) {
    abilities.push("REASONING");
  }
  return uniqueStrings(abilities);
}

export function inferModelTools(_modelId: string): JsonValue[] {
  // Previously this auto-tagged many models (gemini-2/sonar/perplexity/grok/glm-4.5/etc.)
  // with the built-in search tool, so the chat input's "model built-in search" toggle
  // started ON by default for fresh users. That violated the principle of "no surprise
  // network calls" — users could send a message and unwittingly trigger search billing /
  // upstream rate limits. Built-in search must be opt-in, configured per-model in the
  // model edit dialog → 内置工具 tab. Returning empty here means new fetched models
  // arrive with no tools and the toggle defaults OFF.
  return [];
}

export function inferInputModalities(modelId: string, raw?: any): string[] {
  const declared = [
    ...(Array.isArray(raw?.input_modalities) ? raw.input_modalities : []),
    ...(Array.isArray(raw?.inputModalities) ? raw.inputModalities : []),
  ].map((item) => String(item).toUpperCase());
  if (declared.length) return uniqueStrings(declared);
  // 视觉(图像输入)登记,逐家对齐安卓 ModelRegistry 的 visionInput()(2026-09-17 核对行号):
  //   deepseek-flash/v4.1(多模态,L311/318)、step-3 系(L454/460)、minimax-m3(L528)、
  //   mimo-v2.5/v3 系(L544/555/561)、longcat-2.0(L582)、qwen3.7/3.8 非 Max(L362/368)、
  //   gpt-5.6/gpt-6(经 gpt-4o 同款 token 命中,补 gpt-5/gpt-6)、glm-4v/5.3-flash。
  //   纯文本(刻意不收):hy3/hy4、qwen3.7/3.8-max、glm-5.2/5.3 普通版——安卓同样无 visionInput。
  //   Claude:官方 models overview「All current Claude models support text and image input…
  //   and vision」(2026-10-04 直抓)——5.x 系起 claude-3/claude-4 字面量接不住
  //   claude-opus-5 这类夹名变体,补 claude-(opus|sonnet|haiku)-\d 现代变体位。
  return /(vision|visual|vl|omni|gpt-4o|gpt-4\.1|gpt-5|gpt-6|gemini|claude-3|claude-4|claude-(opus|sonnet|haiku)-\d|qwen.*vl|qwen3[.-]?[78](?!.*max)|glm-4v|glm-5[.-]3[.-]?flash|deepseek.*(flash|v[-._]?4)|step[-._]?3|minimax[-._/]?m[-._]?3|longcat|mimo[-_./:]?v?2[-_./:]?5|mimo[-_./:]?v?2[-_./:]?omni|mimo[-_./:]?v?3|muse|grok-vision|llava|pixtral)/i.test(modelId) || isKimiK3Model(modelId)
    ? ["TEXT", "IMAGE"]
    : ["TEXT"];
}

export function inferOutputModalities(modelId: string, raw?: any): string[] {
  const declared = [
    ...(Array.isArray(raw?.output_modalities) ? raw.output_modalities : []),
    ...(Array.isArray(raw?.outputModalities) ? raw.outputModalities : []),
    ...(Array.isArray(raw?.modalities) ? raw.modalities : []),
  ].map((item) => String(item).toUpperCase());
  if (declared.length) return uniqueStrings(declared);
  return /(dall-e|gpt-image|image|imagen|flux|stable-diffusion|sd3|midjourney|recraft)/i.test(modelId)
    ? ["TEXT", "IMAGE"]
    : ["TEXT"];
}

export function enrichModel(input: Model, raw?: any): Model {
  const abilities = uniqueStrings([...(input.abilities ?? []), ...inferModelAbilities(input.modelId)]);
  const inputModalities = uniqueStrings([...(input.inputModalities ?? []), ...inferInputModalities(input.modelId, raw)]);
  const outputModalities = uniqueStrings([...(input.outputModalities ?? []), ...inferOutputModalities(input.modelId, raw)]);
  const tools = (input.tools?.length ? input.tools : inferModelTools(input.modelId)) as JsonValue[];
  return {
    ...input,
    abilities,
    inputModalities: inputModalities.length ? inputModalities : ["TEXT"],
    outputModalities: outputModalities.length ? outputModalities : ["TEXT"],
    tools,
  };
}

export function model(modelId: string, displayName = modelId): Model {
  return enrichModel({
    id: id(),
    modelId,
    displayName,
    type: "CHAT",
    inputModalities: ["TEXT"],
    outputModalities: ["TEXT"],
    abilities: [],
    tools: [],
  });
}

export function provider(input: Partial<Provider> & Pick<Provider, "id" | "name" | "baseUrl">): Provider {
  return {
    type: "openai",
    enabled: false,
    builtIn: true,
    shortDescription: "",
    description: "",
    apiKey: "",
    chatCompletionsPath: "/chat/completions",
    useResponseApi: false,
    // 对齐安卓 ProviderSetting.OpenAI.includeHistoryReasoning 默认值 (commit e63d017)
    includeHistoryReasoning: true,
    // promptCaching 不填:按端点取默认(prompt-cache-defaults.ts),预置的 Anthropic 行因此默认开。
    promptCacheTtl: "5m",
    promptCacheKey: false,
    // 出厂即视为连通、免手动测试的,只有 RikkaHub 内置供应商一条;它已下架(SUNSET),
    // 但条件保留——老用户 state 里若仍存着该内置供应商(配过 key 的),沿用出厂 testPassed。
    testPassed: input.id === "a8d2d463-e8c0-41f2-b89e-f5eb8e716cce",
    models: [],
    balanceOption: { enabled: false, apiPath: "/credits", resultPath: "data.total_usage" },
    ...input,
  };
}

// 一次性下架的预置供应商(合作终止或清单精简)。它们已从 defaultProviders/defaultTtsProviders
// 移除,但老用户 state 里可能还存着 —— normalize 时做一次清理:只删用户从未真正使用(未填
// apiKey)的;已配 key 的保留,避免静默删掉用户的接入凭据。
export const SUNSET_PROVIDER_IDS = new Set<string>([
  "1b1395ed-b702-4aeb-8bc1-b681c4456953", // AiHubMix
  "da020a90-f7b3-4c29-b90e-c511a0630630", // 小马算力
  "da93779f-3956-48cc-82ef-67bb482eaaf7", // 302.AI
  "53027b08-1b58-43d5-90ed-29173203e3d8", // AckAI
  "4da09554-8844-4cc8-a4a9-fe1b2515e91b", // UnifyLLM
  "a8d2d463-e8c0-41f2-b89e-f5eb8e716cce", // RikkaHub(内置模型,服务停维护下架;配过 key 的保留)
  "56a94d29-c88b-41c5-8e09-38a7612d6cf8", // 硅基流动(2026-09-26 精简预置清单下架;配过 key 的保留)
]);

// 1.1.1 供应商迁移用的固定 id。改名/补模型走 id 匹配,确保老用户 state 也生效。
export const TENCENT_PROVIDER_ID = "ef5d149b-8e34-404b-818c-6ec242e5c3c5";
export const NA_API_PROVIDER_ID = "e7a2b5c3-8f4d-4e6a-9b1c-3d5f7e8a2c04";
// 钠API 预置模型。仅当老用户从未配置过钠API(其 models 为空)时补上,已自定义的不覆盖。
export const NA_API_PRESET_MODELS = [
  "claude-opus-4-6",
  "gpt-5.5",
  "deepseek-ai/DeepSeek-V4-Flash",
  "deepseek-ai/DeepSeek-V4-Pro",
];

// ── 订阅制供应商预置(OAuth,方案 §6)────────────────────────────────────────
// 固定 UUID 一经发布不可改(老用户 state/备份引用它)。真值只在 auth/flows.ts 的
// OAUTH_FLOWS[*].presetProviderId 一处(登录起流 / pi 引擎内建身份 / restore 判定同源),
// 这里只是按 flow id 索引的投影,供预置清单与锚点表引用。
export const OAUTH_PROVIDER_IDS: Record<string, string> = Object.fromEntries(
  Object.values(OAUTH_FLOWS).map((flow) => [flow.id, flow.presetProviderId]),
);

// 订阅供应商「贴同家 API」的锚点(用户拍板 2026-09-25;2026-09-26 追加 Copilot→Vercel):
// 补插/归位时移到锚点之后。锚点 = 同家 API 预置的 id;锚点被用户删除/墓碑时归位跳过
// (保持补插的尾部默认位)。Copilot 无同家 API 预置,用户指定贴在 Vercel 之后。
// OpenAI 两行订阅是链式锚定(新版 ChatGPT→OpenAI、Codex→新版 ChatGPT):若两行都直接
// 锚 OpenAI,归位会互相争同一邻位(后处理的把先处理的挤走),链式保证稳定收敛为
// OpenAI, ChatGPT(新), ChatGPT(Codex) 的固定序列,幂等不震荡。
export const OAUTH_PROVIDER_ANCHOR_AFTER: Record<string, string> = {
  [OAUTH_PROVIDER_IDS["openai-chatgpt"]]: "1eeea727-9ee5-4cae-93e6-6fb01a4d051e", // → OpenAI
  [OAUTH_PROVIDER_IDS["openai-codex"]]: OAUTH_PROVIDER_IDS["openai-chatgpt"], // → ChatGPT(新版,链式)
  [OAUTH_PROVIDER_IDS["kimi-coding"]]: "d6c4d8c6-3f62-4ca9-a6f3-7ade6b15ecc3", // → 月之暗面
  [OAUTH_PROVIDER_IDS["xai"]]: "ff3cde7e-0f65-43d7-8fb2-6475c99f5990", // → xAI(P2)
  [OAUTH_PROVIDER_IDS["anthropic"]]: "b2c7e1a4-9f3d-4a6e-8c1b-5d7f9e2a3b14", // → Anthropic(P3)
  [OAUTH_PROVIDER_IDS["github-copilot"]]: "386e0f29-8228-4512-affe-8fd8add82d88", // → Vercel(P2)
};

// 预置供应商期望顺序(按 id;2026-09-26 用户重排:钠API 前置于 DeepSeek、智谱/月之暗面
// 紧随其后,MiniMax/MIMO 贴腾讯混元,硅基流动下架)。老用户也按此重排——内置(builtIn)
// 供应商排到对应位置,用户新增的自定义供应商不受影响,统一保留在内置供应商之后(保持其
// 相对顺序)。排序是幂等的:重复执行结果一致,不会反复改动已排好的 state。
const BUILTIN_PROVIDER_ORDER: readonly string[] = [
  "1eeea727-9ee5-4cae-93e6-6fb01a4d051e", // OpenAI
  "b2c7e1a4-9f3d-4a6e-8c1b-5d7f9e2a3b14", // Anthropic
  "6ab18148-c138-4394-a46f-1cd8c8ceaa6d", // Gemini
  "ff3cde7e-0f65-43d7-8fb2-6475c99f5990", // xAI
  "e7a2b5c3-8f4d-4e6a-9b1c-3d5f7e8a2c04", // 钠API
  "f099ad5b-ef03-446d-8e78-7e36787f780b", // DeepSeek
  "3bc40dc1-b11a-46fa-863b-6306971223be", // 智谱
  "d6c4d8c6-3f62-4ca9-a6f3-7ade6b15ecc3", // 月之暗面
  "f76cae46-069a-4334-ab8e-224e4979e58c", // 阿里云百炼
  "3dfd6f9b-f9d9-417f-80c1-ff8d77184191", // 火山引擎
  "ef5d149b-8e34-404b-818c-6ec242e5c3c5", // 腾讯混元
  // 对齐 APP 新增的 Claude 形 / OpenAI 形预置(APP 顺序追加在末尾,APP 的 MaruCode 赞助商不移植)。
  "b4deabea-20fb-4101-a74c-65679c7e4754", // MiniMax
  "a2bafe83-eaf8-47bf-a8c7-3dd82d89f637", // MIMO
  "f4f8870e-82d3-495b-9b64-d58e508b3b2c", // 阶跃星辰
  "d5734028-d39b-4d41-9841-fd648d65440e", // OpenRouter
  "386e0f29-8228-4512-affe-8fd8add82d88", // Vercel
];

export function builtinProviderRank(providerItem: Provider): number {
  const idx = BUILTIN_PROVIDER_ORDER.indexOf(providerItem.id);
  return idx === -1 ? Number.MAX_SAFE_INTEGER : idx;
}

// 订阅供应商「贴同家 API」邻接归位(方案 §6.1):把列表中每个有锚点的 OAuth 预置移到其
// 锚点供应商之后。仅当目标当前不在正确邻位时改动 → 幂等,不推翻用户已排好的其它供应商,
// 也不依赖 appliedMigrations(避免 pc-backup 恢复丢标记后复活重排,R1-12 教训)。
// 锚点缺失(被用户删除/墓碑)时该订阅供应商保持原位,不强行挪动。
export function placeOAuthProvidersAfterAnchors(providers: Provider[]): Provider[] {
  const list = [...providers];
  // 按锚点在列表中的先后序处理,保证多锚点归位互不覆盖相对位置。
  const entries = Object.entries(OAUTH_PROVIDER_ANCHOR_AFTER)
    .map(([oauthId, anchorId]) => ({ oauthId, anchorId, anchorIdx: list.findIndex((p) => p.id === anchorId) }))
    .filter((entry) => entry.anchorIdx !== -1)
    .sort((a, b) => a.anchorIdx - b.anchorIdx);
  for (const { oauthId, anchorId } of entries) {
    const oauthIdx = list.findIndex((p) => p.id === oauthId);
    if (oauthIdx === -1) continue; // 未补插(墓碑豁免/用户删除)——不动
    const anchorIdx = list.findIndex((p) => p.id === anchorId);
    if (anchorIdx === -1) continue; // 竞态防御(上面已过滤,双检)
    if (oauthIdx === anchorIdx + 1) continue; // 已在正确邻位——幂等短路
    const [moved] = list.splice(oauthIdx, 1);
    // 若 oauth 原本在锚点之前,删除后锚点下标前移一位,需用新下标定位插入点。
    const newAnchorIdx = list.findIndex((p) => p.id === anchorId);
    list.splice(newAnchorIdx + 1, 0, moved);
  }
  return list;
}

// ── 内网专用:唯一的模型入口 ────────────────────────────────────────────────
//
// 本项目是内网专用工具,只连单位自建推理服务(llama.cpp 的 OpenAI 兼容端点)。
// 上游的 22 家公网供应商定义仍保留在 legacyBuiltinProviders()(代码不删,便于对照与将来
// 回退),但不再进入任何默认/初始 state;老 state 里的其余供应商由 normalizeState 收敛掉。
//
// 三个 id 都是**固定值而非 id() 随机生成**:
//   - provider/model id 要跨重启、跨备份稳定,老会话的 modelId 引用才不会断;
//   - 值沿用用户此前手工添加的这一行,升级后历史会话仍指得到同一个模型。
// 换机器/换模型时改这里的常量并重新编译即可(需求:固定入口写在代码里)。
export const INTERNAL_PROVIDER_ID = "48bee627-0bb3-4a9c-bc86-5b9395201ace";
export const INTERNAL_MODEL_ID = "058d0123-b67d-4262-8807-e36fcb5dcc99";
export const INTERNAL_MODEL_NAME = "qwen4-35b-a3b-ud-q5_k_xl";
export const INTERNAL_MODEL_DISPLAY_NAME = "Qwen4 35B (Q5_K_XL)";
export const INTERNAL_BASE_URL = "http://192.168.1.86:8080/v1";
/** 服务端密钥(llama.cpp --api-key)。内网工具按需求写死在代码里;留空表示服务端不校验。 */
export const INTERNAL_API_KEY = "sk-strata-afpqDcdLPk7lalrvJiLbJTTYjmtYNzLQ";
/** 上下文窗口:llama.cpp /props 的 default_generation_settings.n_ctx 实测值。
 *  自建部署不在 models.dev 目录里,不在这里登记的话前端用量环没有分母、
 *  pi 自动压缩也只能退回默认值(80% 阈值就落不到实处)。 */
export const INTERNAL_CONTEXT_WINDOW = 131_072;

/** 标题/翻译/建议/压缩等辅助任务的兜底模型。上游此处用的是 OpenAI 预置里的一个
 *  model id;预置已不再铺开,兜底必须跟着指向内网入口,否则这些辅助功能全部找不到模型。 */
export const DEFAULT_AUTO_MODEL_ID = INTERNAL_MODEL_ID;

/** 内网模型入口。builtIn:false——不是"内置预置",避免被预置重排/改名/下架清理逻辑碰到。 */
export function internalProvider(): Provider {
  return provider({
    id: INTERNAL_PROVIDER_ID,
    name: "内网模型",
    baseUrl: INTERNAL_BASE_URL,
    enabled: true,
    builtIn: false,
    apiKey: INTERNAL_API_KEY,
    shortDescription: "单位自建推理服务(llama.cpp / OpenAI 兼容)",
    testPassed: true,
    models: [
      {
        id: INTERNAL_MODEL_ID,
        modelId: INTERNAL_MODEL_NAME,
        displayName: INTERNAL_MODEL_DISPLAY_NAME,
        type: "CHAT",
        inputModalities: ["TEXT", "IMAGE"],
        outputModalities: ["TEXT"],
        abilities: ["TOOL"],
        tools: [],
      },
    ],
  });
}

// ── 内网专用:模型名动态同步(2026-12-09)─────────────────────────────────────
//
// 问题:模型名写死在代码里,服务端换模型(改名、换量化档)就得重编译 → 打包 → 全员重装。
// 方案:**实时探测 + 缓存兜底**,三级取值。
//
//   ① 代码常量(出厂默认,服务端从没被探测成功过时用)
//   ② state.settings.internalModelSync(上次同步成功的值,探测失败时用)
//   ③ 启动后异步探测 llama.cpp `/v1/models` + `/props`(运行期事实)
//
// 为什么探测而不是读配置文件:llama.cpp 换模型时 `-m` 一变,`/v1/models` 自动就报出新
// 名字,不需要谁记得去改服务器上的某个 JSON。配置文件还得有人维护,反而多一个出错环节。
//
// 为什么不阻塞启动:探测放在界面可用之后(见 bootstrap 的 scheduleInternalModelSync),
// 失败静默——网关没起、网线没插都不该让用户开不了软件。

const MODEL_PROBE_TIMEOUT_MS = 8_000;

export interface InternalModelSyncResult {
  ok: boolean;
  modelId: string;
  displayName: string;
  contextWindow: number | null;
  syncedAt: number;
  /** 与探测前相比是否有变化(调用方据此提示"模型已更新")。 */
  changed: boolean;
  error?: string;
}

/** `/props` 挂在服务根上,而 INTERNAL_BASE_URL 以 `/v1` 结尾。 */
function internalRootUrl(): string {
  return INTERNAL_BASE_URL.replace(/\/v1\/?$/, "");
}

/** 读 `/v1/models` 拿服务端报出的真实模型名。llama.cpp 与 vLLM 都实现了这个接口。 */
async function probeModelName(apiKey: string): Promise<string> {
  const res = await fetchWithTimeout(`${INTERNAL_BASE_URL}/models`, {
    timeoutMs: MODEL_PROBE_TIMEOUT_MS,
    headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
  });
  if (!res.ok) throw new Error(`/v1/models 返回 ${res.status}`);
  const body = (await res.json()) as JsonValue;
  const list = isRecord(body) && Array.isArray(body.data) ? body.data : [];
  for (const item of list) {
    if (isRecord(item) && typeof item.id === "string" && item.id.trim()) return item.id.trim();
  }
  throw new Error("/v1/models 里没有可用模型");
}

/** 读 `/props` 的 `default_generation_settings.n_ctx`。拿不到返回 null(不是错误)。 */
async function probeContextWindow(apiKey: string): Promise<number | null> {
  try {
    const res = await fetchWithTimeout(`${internalRootUrl()}/props`, {
      timeoutMs: MODEL_PROBE_TIMEOUT_MS,
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
    });
    if (!res.ok) return null;
    const body = (await res.json()) as JsonValue;
    if (!isRecord(body)) return null;
    const settings = body.default_generation_settings;
    const nCtx = isRecord(settings) ? settings.n_ctx : body.n_ctx;
    return typeof nCtx === "number" && Number.isFinite(nCtx) && nCtx > 0 ? nCtx : null;
  } catch {
    // /props 是 llama.cpp 的扩展接口,vLLM/OpenAI 兼容网关没有——静默降级到目录/常量。
    return null;
  }
}

/**
 * 探测一次并把结果落到 state(可选持久化)。返回探测结果,不抛异常。
 *
 * `model.id`(逻辑 id)恒定不动——会话里存的是它,改名只动外层 modelId,历史不断链。
 */
export async function syncInternalModel(options?: { persist?: boolean }): Promise<InternalModelSyncResult> {
  const persist = options?.persist ?? true;
  const providerRow = state.settings.providers?.find((item) => item.id === INTERNAL_PROVIDER_ID);
  const apiKey = providerRow?.apiKey?.trim() || INTERNAL_API_KEY;
  const currentModel = providerRow?.models?.[0];
  const previous = state.settings.internalModelSync;
  const fallbackModelId = previous?.modelId || currentModel?.modelId || INTERNAL_MODEL_NAME;
  // 展示名优先取**当前模型行**而不是缓存:state-load 在启动时已经把"退化成模型名"的旧
  // 展示名洗回出厂值(见 applyInternalEntryOnly),缓存里那份可能还是洗之前的丑名字,
  // 用它会把刚修好的界面又盖回去。
  const fallbackDisplay = currentModel?.displayName || previous?.displayName || INTERNAL_MODEL_DISPLAY_NAME;
  const fallbackWindow = previous?.contextWindow ?? INTERNAL_CONTEXT_WINDOW;

  let modelId: string;
  try {
    modelId = await probeModelName(apiKey);
  } catch (err) {
    return {
      ok: false,
      modelId: fallbackModelId,
      displayName: fallbackDisplay,
      contextWindow: fallbackWindow,
      syncedAt: previous?.syncedAt ?? 0,
      changed: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const contextWindow = (await probeContextWindow(apiKey)) ?? fallbackWindow;
  // 展示名优先级:名字没变 → 沿用旧展示名;探测回来的正是出厂那个模型 → 用出厂展示名
  // (否则从旧别名切回真名时,界面会退化成一长串 qwen4-35b-a3b-ud-q5_k_xl);
  // 其余情况用原名顶上——服务端换成了什么就显示什么,宁可丑也不显示错的名字。
  const displayName = modelId === fallbackModelId
    ? fallbackDisplay
    : modelId === INTERNAL_MODEL_NAME
      ? INTERNAL_MODEL_DISPLAY_NAME
      : modelId;
  const changed = modelId !== fallbackModelId || contextWindow !== fallbackWindow;
  const syncedAt = Date.now();

  // 运行期立即生效:窗口表(用量环分母 + 自动压缩阈值)与模型行(请求体的 model 字段)。
  registerSelfHostedContextWindow(modelId, contextWindow);
  const target = state.settings.providers?.find((item) => item.id === INTERNAL_PROVIDER_ID);
  if (target?.models?.[0]) {
    target.models[0] = { ...target.models[0], modelId, displayName };
  }
  state.settings.internalModelSync = { modelId, displayName, contextWindow, syncedAt };

  if (persist) {
    try {
      saveState();
    } catch {
      // 落盘失败不影响本次运行(内存已是新值),下次启动重新探测即可。
    }
  }
  return { ok: true, modelId, displayName, contextWindow, syncedAt, changed };
}

/** 启动路径用:延迟到界面可用之后再探,失败静默。不返回 Promise(调用方不必 await)。 */
export function scheduleInternalModelSync(delayMs = 2_000): void {
  setTimeout(() => {
    void syncInternalModel().then((result) => {
      if (result.ok && result.changed) {
        console.log(`[internal-model] 已同步: ${result.modelId}(窗口 ${result.contextWindow})`);
      }
    });
  }, delayMs).unref?.();
}

/** 上游的 22 家公网供应商预置。代码保留(需求:只隐藏不删),但不再被 defaultProviders 引用。 */export function legacyBuiltinProviders(): Provider[] {
  return [
    provider({
      id: "1eeea727-9ee5-4cae-93e6-6fb01a4d051e",
      name: "OpenAI",
      baseUrl: "https://api.openai.com/v1",
      shortDescription: "OpenAI 官方 API",
      models: [model("gpt-4.1"), model("gpt-4.1-mini"), model("gpt-4o-mini")],
    }),
    // 订阅制供应商(authMode:"oauth"),紧跟同家 API 预置(用户拍板 2026-09-25:各家贴近各家)。
    // 出厂 enabled:false、apiKey:""、模型目录随包(catalog.ts 登录时铺入)。凭证只在登录后落 oauth 字段。
    provider({
      id: OAUTH_PROVIDER_IDS["openai-chatgpt"],
      name: "ChatGPT",
      baseUrl: "https://api.openai.com/v1",
      shortDescription: "使用 ChatGPT 订阅登录(Sign in with ChatGPT),无需 API Key",
      authMode: "oauth",
      useResponseApi: true,
    }),
    // 旧版 Codex 订阅轨(pi 上游已标 legacy;上游下线前保留,已登录用户不受影响)。
    // 目录与请求通道与新版不同(实验通道头+加密 reasoning 回传),不共用预置行。
    provider({
      id: OAUTH_PROVIDER_IDS["openai-codex"],
      name: "ChatGPT (Codex)",
      baseUrl: "https://chatgpt.com/backend-api/codex",
      shortDescription: "使用 ChatGPT Plus/Pro 订阅登录(旧版通道),无需 API Key",
      authMode: "oauth",
      useResponseApi: true,
    }),
    provider({
      id: "b2c7e1a4-9f3d-4a6e-8c1b-5d7f9e2a3b14",
      type: "claude",
      name: "Anthropic",
      baseUrl: "https://api.anthropic.com/v1",
      shortDescription: "Anthropic Claude 原生 API",
      // 2026-10 对齐当前代(官方已将 4.x 归 legacy;5.5 与 4.8 同价降档)。老用户 state 的
      // models 由 mergeById 保留,不受影响。
      models: [model("claude-opus-5-5"), model("claude-sonnet-5-5"), model("claude-haiku-4-5-20251001")],
    }),
    // Claude 订阅紧跟「Anthropic」(同家)。仅工作区可用(chatCapable:false,方案 §6 决策②):
    // 凭证要求 Claude Code 全套伪装(pi 内建),宿主聊天引擎不接(resolve 处闸门),模型也
    // 不进聊天选择器。登录卡须挂法律与合规提示。
    provider({
      id: OAUTH_PROVIDER_IDS["anthropic"],
      type: "claude",
      name: "Claude",
      baseUrl: "https://api.anthropic.com/v1",
      shortDescription: "使用 Claude Pro/Max 订阅登录,仅工作区可用",
      authMode: "oauth",
    }),
    provider({
      id: "6ab18148-c138-4394-a46f-1cd8c8ceaa6d",
      type: "google",
      name: "Gemini",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      enabled: true,
      shortDescription: "谷歌官方 Gemini API",
      models: [model("gemini-2.5-flash"), model("gemini-2.5-pro")],
    }),
    provider({ id: "ff3cde7e-0f65-43d7-8fb2-6475c99f5990", name: "xAI", baseUrl: "https://api.x.ai/v1", useResponseApi: true }),
    // Grok 订阅紧跟「xAI」(同家)。pi 口径:api.x.ai/v1 responses(scope 含 api:access)。
    provider({
      id: OAUTH_PROVIDER_IDS["xai"],
      name: "Grok",
      baseUrl: "https://api.x.ai/v1",
      shortDescription: "使用 SuperGrok / X Premium 订阅登录,无需 API Key",
      authMode: "oauth",
      useResponseApi: true,
    }),
    provider({
      id: "e7a2b5c3-8f4d-4e6a-9b1c-3d5f7e8a2c04",
      name: "钠API",
      baseUrl: "https://naapi.cc/v1",
      shortDescription: "钠 API 提供 ChatGPT、Claude、Gemini 等 100+ 全球顶级模型接口",
      description: "钠 API 提供 ChatGPT、Claude、Gemini 等 100+ 全球顶级模型接口,Focusing on competitive pricing and superior stability.",
      balanceOption: { enabled: true, apiPath: "/credits", resultPath: "data.total_credits" },
      models: [
        model("claude-opus-4-6"),
        model("gpt-5.5"),
        model("deepseek-ai/DeepSeek-V4-Flash"),
        model("deepseek-ai/DeepSeek-V4-Pro"),
      ],
    }),
    provider({
      id: "f099ad5b-ef03-446d-8e78-7e36787f780b",
      name: "DeepSeek",
      baseUrl: "https://api.deepseek.com/v1",
      shortDescription: "DeepSeek 官方 API",
      balanceOption: { enabled: true, apiPath: "/user/balance", resultPath: "balance_infos[0].total_balance" },
    }),
    provider({ id: "3bc40dc1-b11a-46fa-863b-6306971223be", name: "智谱", baseUrl: "https://open.bigmodel.cn/api/paas/v4" }),
    provider({
      id: "d6c4d8c6-3f62-4ca9-a6f3-7ade6b15ecc3",
      name: "月之暗面",
      baseUrl: "https://api.moonshot.cn/v1",
      balanceOption: { enabled: true, apiPath: "/users/me/balance", resultPath: "data.available_balance" },
    }),
    // Kimi Code 订阅紧跟「月之暗面」(同家)。
    provider({
      id: OAUTH_PROVIDER_IDS["kimi-coding"],
      type: "claude",
      name: "Kimi Code",
      baseUrl: "https://api.kimi.com/coding",
      shortDescription: "使用 Kimi 订阅登录,无需 API Key",
      authMode: "oauth",
    }),
    provider({ id: "f76cae46-069a-4334-ab8e-224e4979e58c", name: "阿里云百炼", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1" }),
    provider({ id: "3dfd6f9b-f9d9-417f-80c1-ff8d77184191", name: "火山引擎", baseUrl: "https://ark.cn-beijing.volces.com/api/v3" }),
    // 2026-10 对齐 APP 2.5.5(158f1f68):混元 API 迁腾讯 MaaS 聚合平台 TokenHub,新出厂
    // 指向 tokenhub(旧 api.hunyuan.cloud.tencent.com 冻结运营——官方公告「不再新增模型
    // 能力,已购服务可继续使用」)。Anthropic 兼容口=同 base 的 /v1/messages(②类,不在
    // 前端登记表单列);存量用户 state 里的旧地址不迁移(安卓同语义)。
    provider({ id: "ef5d149b-8e34-404b-818c-6ec242e5c3c5", name: "腾讯混元", baseUrl: "https://tokenhub.tencentmaas.com/v1" }),
    // 对齐 APP 新增的两家内置供应商(APP 的 MaruCode 为赞助商位,不移植)。沿用 APP 的稳定
    // UUID,使未来 merge/reorder 与 APP 对齐;均无出厂预置模型,配 key 后由 /models 拉取。
    provider({
      id: "b4deabea-20fb-4101-a74c-65679c7e4754",
      type: "claude",
      name: "MiniMax",
      baseUrl: "https://api.minimaxi.com/anthropic/v1",
      shortDescription: "MiniMax 官方 Anthropic 兼容端点",
    }),
    provider({
      id: "a2bafe83-eaf8-47bf-a8c7-3dd82d89f637",
      name: "MIMO",
      baseUrl: "https://api.xiaomimimo.com/v1",
      shortDescription: "小米 MiMo 官方 OpenAI 兼容 API",
    }),
    provider({ id: "f4f8870e-82d3-495b-9b64-d58e508b3b2c", name: "阶跃星辰", baseUrl: "https://api.stepfun.com/v1" }),
    provider({
      id: "d5734028-d39b-4d41-9841-fd648d65440e",
      name: "OpenRouter",
      baseUrl: "https://openrouter.ai/api/v1",
      shortDescription: "OpenRouter 中转站",
      balanceOption: { enabled: true, apiPath: "/credits", resultPath: "data.total_credits - data.total_usage" },
    }),
    provider({
      id: "386e0f29-8228-4512-affe-8fd8add82d88",
      name: "Vercel",
      baseUrl: "https://ai-gateway.vercel.sh/v1",
      shortDescription: "Vercel AI Gateway",
      balanceOption: { enabled: true, apiPath: "/credits", resultPath: "balance" },
    }),
    // GitHub Copilot 订阅:无同家 API 预置,用户指定贴 Vercel 之后(§6.1 锚点)。chat-completions
    // 形态;每账号 baseUrl 登录后由 access token 的 proxy-ep 推导(toAuth().baseUrl),此处是默认值。
    provider({
      id: OAUTH_PROVIDER_IDS["github-copilot"],
      name: "Copilot",
      baseUrl: "https://api.individual.githubcopilot.com",
      shortDescription: "使用 GitHub Copilot 订阅登录,无需 API Key",
      authMode: "oauth",
    }),
  ];
}

/**
 * 出厂供应商清单:只有内网入口一个。
 * 上游预置见 legacyBuiltinProviders()——保留代码、不进默认值,界面也不再暴露。
 */
export function defaultProviders(): Provider[] {
  return [internalProvider()];
}

export function findModel(modelId: string | null | undefined) {
  const wanted = modelId || state.settings.chatModelId;
  for (const provider of state.settings.providers) {
    const modelItem = provider.models.find((item) => item.id === wanted || item.modelId === wanted);
    if (modelItem) {
      // Per-model provider override: if this model carries a `providerOverwrite` object,
      // it replaces the parent provider entirely for outbound requests (baseUrl, apiKey,
      // type, etc.). Mirrors Android's `Model.findProvider()` (PreferencesStore.kt:648):
      //   if (providerOverwrite != null) return providerOverwrite.copyProvider(models=[])
      // We spread the override on top of the parent so any fields the override omits
      // (like `enabled`, `id`, `testPassed`) fall through to the parent — these are
      // bookkeeping fields the override doesn't need to redefine. `models: []` is also
      // forced because the override carries its own (irrelevant) model list in Android;
      // we use the parent's `modelItem` regardless.
      const overwrite = modelItem.providerOverwrite;
      if (overwrite && typeof overwrite === "object" && overwrite.type) {
        const effectiveProvider = { ...provider, ...overwrite, id: provider.id, models: [] } as Provider;
        return { provider: effectiveProvider, model: modelItem };
      }
      return { provider, model: modelItem };
    }
  }
  return { provider: state.settings.providers.find((item) => item.enabled) ?? state.settings.providers[0], model: model("auto", "Auto") };
}

// 对齐移动端:日志存完整请求/响应体(供前端 JsonTree 展开),默认不再字符级截断。
// 可选 limit 仅保留给少数需要硬截断的场景(如错误摘要)。
export function jsonBody(value: unknown, limit?: number): string {
  const text = JSON.stringify(value, null, 2);
  if (limit !== undefined && text.length > limit) return `${text.slice(0, limit)}\n\n... [truncated ${text.length - limit} chars]`;
  return text;
}

export function textBody(value: string, limit?: number): string {
  if (limit !== undefined && value.length > limit) return `${value.slice(0, limit)}\n\n... [truncated ${value.length - limit} chars]`;
  return value;
}

export function modelsEndpointFor(providerItem: Provider) {
  const base = providerItem.baseUrl.replace(/\/+$/, "");
  if (providerItem.type === "google") return `${base}/models?pageSize=100`;
  // claude 拼接标准化(A):同 endpointFor,剥尾部 /v1 拼 /v1/models,带不带 /v1 都能工作。
  if (providerItem.type === "claude") return `${base.replace(/\/v1$/, "")}/v1/models`;
  return `${base}/models`;
}

export function providerHeaders(providerItem: Provider) {
  const headers: Record<string, string> = {};
  if (providerItem.type === "openai") headers.Authorization = `Bearer ${providerItem.apiKey}`;
  // issue10: Gemini 鉴权统一走 x-goog-api-key 头（与安卓非 Vertex 路径、Cherry Studio 一致）。
  // 之前用 ?key= query，官方 API 两者都收，但主流中转网关只解析 header，query 会被判 invalid key。
  if (providerItem.type === "google") headers["x-goog-api-key"] = providerItem.apiKey;
  if (providerItem.type === "claude") {
    headers["x-api-key"] = providerItem.apiKey;
    headers["anthropic-version"] = "2023-06-01";
  }
  return headers;
}

export function customHeaderRecords(assistant: Assistant, modelItem?: Model) {
  return [
    ...(Array.isArray(assistant.customHeaders) ? assistant.customHeaders : []),
    ...(Array.isArray(modelItem?.customHeaders) ? modelItem.customHeaders : []),
  ].filter(isRecord);
}

// 会话身份头(台账 §7.4,对齐安卓 configureSessionHeaders):给每条 LLM 请求带当前会话 ID,
// 让能识别的上游(网关/聚合商)做会话亲和——前缀缓存更可能命中(更省钱更快)、请求关联与
// 限流分桶;不识别的上游静默忽略,无害。安卓对全 provider 发 X-Session-ID、opencode 另发
// x-opencode-session。
//
// 注入纪律(三条,缺一不可):
//  ① 每条请求都注入:conversationId 缺省时兜底随机 UUID(单次调用内稳定),不再是"辅助
//     调用整条不发"——OpenCode Zen 对缺头请求直接 400 MissingSessionID(安卓 #1902,
//     标题/翻译/压缩/OCR/连通性测试全中招;它只要求非空且稳定,不校验内容)。有会话
//     上下文的辅助调用(标题/压缩)应传真实 conversationId,由调用方负责。
//  ② ??= 而非 =:用户在 助手/模型自定义头 里显式配的同名头优先(与下方 X-Title/HTTP-Referer
//     同纪律)——我们不静默覆盖用户意图。
//  ③ 这是唯一注入点:applyRequestHeaders(会话流)与 applyModelRequestHeaders(pi 引擎注册头 +
//     辅助/测试)都过它;新引擎只要复用这两个汇聚函数之一就自动继承,无需各自记得加。
function applySessionHeaders(
  headers: Record<string, string>,
  baseUrl: string,
  conversationId: string | null | undefined,
) {
  const sessionId = conversationId || crypto.randomUUID();
  headers["X-Session-ID"] ??= sessionId;
  if (hostOfProvider({ baseUrl } as Provider) === "opencode.ai") {
    headers["x-opencode-session"] ??= sessionId;
  }
}

export function providerCustomHeaderRecords(providerItem: Provider) {
  return (Array.isArray((providerItem as { customHeaders?: unknown }).customHeaders)
    ? (providerItem as { customHeaders: JsonValue[] }).customHeaders
    : []
  ).filter(isRecord);
}

export function modelCustomHeaderRecords(modelItem?: Model) {
  return (Array.isArray(modelItem?.customHeaders) ? modelItem.customHeaders : []).filter(isRecord);
}

// 主机特例(对齐安卓 configureReferHeaders):applyModelRequestHeaders/applyRequestHeaders
// 共用这一份,不再两处各写一遍。
function applyHostSpecialHeaders(headers: Record<string, string>, providerItem: Provider) {
  const host = hostOfProvider(providerItem);
  if (host === "aihubmix.com") headers["APP-Code"] ??= "DKHA9468";
  if (host === "openrouter.ai") {
    headers["X-Title"] ??= "RikkaHub";
    headers["HTTP-Referer"] ??= "https://rikka-ai.com";
  }
}

export function applyModelRequestHeaders(
  headers: Record<string, string>,
  providerItem: Provider,
  modelItem?: Model,
  sessionId?: string | null,
) {
  // 三层链 provider < model(本函数无助手层;pi 引擎/图像生成等模型级路径)。供应商头
  // 先铺(同名被上层覆盖),对齐安卓 ProviderSetting.mergeCustomHeaders 的优先级语义。
  for (const header of [...providerCustomHeaderRecords(providerItem), ...modelCustomHeaderRecords(modelItem)]) {
    const name = String(header.name ?? header.key ?? "").trim();
    if (name) headers[name] = String(header.value ?? "");
  }
  applyHostSpecialHeaders(headers, providerItem);
  applySessionHeaders(headers, providerItem.baseUrl, sessionId);
  return headers;
}

export function applyRequestHeaders(
  headers: Record<string, string>,
  assistant: Assistant,
  providerItem: Provider,
  modelItem?: Model,
  sessionId?: string | null,
) {
  // 三层链 provider < assistant < model(对齐安卓 #1952):供应商头是全供应商请求的
  // 默认底座,助手/模型层的同名头覆盖它。主机特例与会话身份头仍 ??= 兜底,不覆盖任何
  // 用户显式配置。
  for (const header of [...providerCustomHeaderRecords(providerItem), ...customHeaderRecords(assistant, modelItem)]) {
    const name = String(header.name ?? header.key ?? "").trim();
    if (name) headers[name] = String(header.value ?? "");
  }
  applyHostSpecialHeaders(headers, providerItem);
  applySessionHeaders(headers, providerItem.baseUrl, sessionId);
  return headers;
}

export function decodeCustomBodyValue(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!trimmed) return "";
  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
}

export function applyCustomBody<T extends Record<string, any>>(body: T, assistant: Assistant, modelItem?: Model): T {
  const entries = [
    ...(Array.isArray(assistant.customBodies) ? assistant.customBodies : []),
    ...(Array.isArray(modelItem?.customBodies) ? modelItem.customBodies : []),
  ].filter(isRecord);
  if (entries.length === 0) return body;
  let next: Record<string, any> = { ...body };
  for (const entry of entries) {
    const key = String(entry.key ?? entry.name ?? "").trim();
    if (!key) continue;
    const value = decodeCustomBodyValue(entry.value);
    const existing = next[key];
    next[key] = isRecord(existing) && isRecord(value)
      ? mergeObjects(existing as Record<string, any>, value as Record<string, any>)
      : value;
  }
  return next as T;
}

export function applyModelCustomBody<T extends Record<string, any>>(body: T, modelItem?: Model): T {
  const entries = (Array.isArray(modelItem?.customBodies) ? modelItem.customBodies : []).filter(isRecord);
  if (entries.length === 0) return body;
  let next: Record<string, any> = { ...body };
  for (const entry of entries) {
    const key = String(entry.key ?? entry.name ?? "").trim();
    if (!key) continue;
    const value = decodeCustomBodyValue(entry.value);
    const existing = next[key];
    next[key] = isRecord(existing) && isRecord(value)
      ? mergeObjects(existing as Record<string, any>, value as Record<string, any>)
      : value;
  }
  return next as T;
}

export function customBodyEntriesForForm(modelItem?: Model) {
  return (Array.isArray(modelItem?.customBodies) ? modelItem.customBodies : [])
    .filter(isRecord)
    .map((entry: Record<string, JsonValue>) => ({
      key: String(entry.key ?? entry.name ?? "").trim(),
      value: decodeCustomBodyValue(entry.value),
    }))
    .filter((entry) => entry.key.length > 0);
}

export function customFormValue(value: unknown) {
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}

export function normalizeFetchedModels(providerItem: Provider, raw: any): Model[] {
  const items = providerItem.type === "google" ? raw.models ?? [] : raw.data ?? raw.models ?? [];
  const models = (Array.isArray(items) ? items : [])
    .map((item: any) => {
      const rawId = String(item.id ?? item.name ?? item.model ?? "").trim();
      const modelId = rawId.replace(/^models\//, "");
      if (!modelId) return null;
      const displayName = String(item.display_name ?? item.displayName ?? item.name ?? modelId).replace(/^models\//, "");
      return enrichModel(model(modelId, displayName || modelId), item);
    })
    .filter(Boolean) as Model[];
  const byId = new Map<string, Model>();
  for (const item of models) byId.set(item.modelId, item);
  return [...byId.values()].sort((a, b) => a.modelId.localeCompare(b.modelId));
}

export function firstProviderModel(providerItem: Provider, preferredModelId?: string, fetchedModels: Model[] = []) {
  const preferred = preferredModelId?.trim();
  if (preferred && preferred !== "auto") return preferred;
  const configured = providerItem.models.find((item) => item.modelId && item.modelId !== "auto")?.modelId;
  if (configured) return configured;
  const fetched = fetchedModels.find((item) => item.modelId && item.modelId !== "auto")?.modelId;
  if (fetched) return fetched;
  const fallback = providerItem.models.find((item) => item.modelId)?.modelId;
  if (fallback && fallback !== "auto") return fallback;
  throw new Error("No test model is available. Fetch the provider model list or select a model first.");
}

export function providerTestModel(providerItem: Provider, selectedModel: string, fetchedModels: Model[] = []) {
  return (
    providerItem.models.find((item) => item.modelId === selectedModel || item.id === selectedModel)
    ?? fetchedModels.find((item) => item.modelId === selectedModel || item.id === selectedModel)
    ?? model(selectedModel, selectedModel)
  );
}

export function providerTestCorePassed(checks: Array<{ mode: string; ok: boolean }>) {
  const nonStream = checks.find((item) => item.mode === "non_stream");
  const stream = checks.find((item) => item.mode === "stream");
  return nonStream?.ok === true || stream?.ok === true;
}
