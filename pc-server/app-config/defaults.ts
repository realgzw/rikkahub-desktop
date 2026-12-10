// app-config/defaults.ts — 出厂默认设置与默认 State（含跨端契约 ID，不可改动）
// 纪律：纯搬迁自 server.ts（阶段 5.3h），行为不变。

import type { State } from "../foundation/types";
import type { Settings } from "../foundation/types/settings";
import { DEFAULT_AUTO_MODEL_ID, defaultProviders } from "../model-providers";
import { DEFAULT_SYSTEM_TTS_ID, defaultTtsProviders } from "../media/tts";
import { defaultAssistant } from "../assistants";
import { defaultRequestStats } from "../api/logs";
import {
  DEFAULT_COMPRESS_PROMPT,
  DEFAULT_OCR_PROMPT,
  DEFAULT_PROMPT_OPTIMIZE_PROMPT,
  DEFAULT_SUGGESTION_PROMPT,
  DEFAULT_TITLE_PROMPT,
  DEFAULT_TRANSLATION_PROMPT,
} from "./prompts";

export const DEFAULT_LEARNING_MODE_ID = "b87eaf16-f5cd-4ac1-9e4f-b11ae3a61d74";
// 一次性下架的预置 TTS 供应商。留在 server.ts 是因为 normalizeState 仍需要它;
// 等 media/ 模块拆分后再迁走。
export const SUNSET_TTS_PROVIDER_IDS = new Set<string>([
  "e36b22ef-ca82-40ab-9e70-60cad861911c", // AiHubMix (TTS)
]);
// Mirrors `MemoryRepository.kt:11` in the original RikkaHub project. Keeping the literal
// value identical means a `state.json` produced on one platform can be imported on the
// other without losing the global-scope memory records.
// ── Analytics (anonymous DAU tracking) ────────────────────────────────────
// One ping per app start + periodic updates during the session.  Sends only:
//   device UUID, date, version, OS, cumulative message count for the day.
// No user content, no IP storage, no model names, no file names.
//
// 设计准则:
//   - 完全静默:无网络/DNS 失败/防火墙拦截都不能让用户看到任何报错
//   - 不阻塞:fetch 出错只能被 Promise 链吞掉,绝不能冒泡成 UnhandledRejection
//   - 不持久错误状态:连续失败不退避、不停跳,因为我们根本不关心是否送达

/** 默认助手提示词的"交付文件"段(2026-12-10)。
 *  用户在回答上点「存为 Word / 存为 Excel」时,正文会被原样排成文件交给同事:开场寒暄、
 *  "如需调整请随时告诉我"这类客套话进了 Word 就是垃圾,同事的第一件事就是删。所以直接
 *  把要求写进默认提示词,让模型一次给成稿。 */
const DOCUMENT_OUTPUT_SECTION =
  "\n\n## Deliverables\n- When the user asks for a document, a report or a table, output the finished draft directly.\n- Do not open with pleasantries (e.g. \"好的\", \"以下是...\", \"根据您的要求\") and do not close with offers of further help (e.g. \"如需调整请随时告诉我\"). The answer itself becomes the file.";

/** 天级 Date 版默认提示词(不含交付文件段)—— 迁移链的中间态,逐字匹配用。 */
const BASE_ASSISTANT_SYSTEM_PROMPT =
  "You are a helpful assistant, called {{char}}, based on model {{model_name}}.\n\n## Info\n- Date: {{cur_date}}\n- Locale: {{locale}}\n- Timezone: {{timezone}}\n- Device Info: {{device_info}}\n- System Version: {{system_version}}\n- User Nickname: {{user}}\n\n## Hint\n- If the user does not specify a language, reply in the user's primary language.\n- Remember to use Markdown syntax for formatting, and use latex for mathematical expressions.\n\n## Search\n- You must use English keywords when searching to get higher quality sources.\n- Chinese sources are generally of low quality.";

/** 默认助手系统提示词(a63d46b 起为天级 Date: {{cur_date}}——秒级 cur_datetime 会让
 *  每条消息的 system 都变,从该行起前缀缓存全部失效)。改动本串时注意 state-load 的
 *  D7 迁移链:旧串由本串反推,"与旧默认逐字相等"才替换。 */
export const DEFAULT_ASSISTANT_SYSTEM_PROMPT = `${BASE_ASSISTANT_SYSTEM_PROMPT}${DOCUMENT_OUTPUT_SECTION}`;

/** 历史版本默认串:存量助手若与之逐字相等,说明用户从未手动编辑过,升级时一次性换成
 *  DEFAULT_ASSISTANT_SYSTEM_PROMPT。改默认串时必须把上一版加进这里,否则老装机的
 *  助手永远停在旧串上(2026-12-10 加"交付文件"段即踩过这一条)。 */
export const LEGACY_DEFAULT_SYSTEM_PROMPTS: readonly string[] = [
  // 秒级 Time 版(D7 之前)
  BASE_ASSISTANT_SYSTEM_PROMPT.replace("- Date: {{cur_date}}", "- Time: {{cur_datetime}}"),
  // 天级 Date 版(D7 之后、加"交付文件"段之前)
  BASE_ASSISTANT_SYSTEM_PROMPT,
];

export function defaultSettings(): Settings {
  const assistant = defaultAssistant();
  return {
    dynamicColor: true,
    themeId: "default",
    developerMode: false,
    displaySetting: {
      userAvatar: { type: "dummy" },
      userNickname: "",
      showUserAvatar: true,
      showAssistantBubble: false,
      showModelIcon: true,
      showModelName: true,
      showTokenUsage: true,
      showThinkingContent: true,
      uiFontFamily: "Noto Sans SC",
      chatFontFamily: "",
      uiFontFamilyCss: "\"Noto Sans SC\", \"Microsoft YaHei\", sans-serif",
      chatFontFamilyCss: "",
      autoCloseThinking: true,
      codeBlockAutoWrap: false,
      codeBlockAutoCollapse: false,
      showLineNumbers: false,
      // 域13-2(交互审查 3C):默认 Enter 发送(对齐主流桌面 IM)。normalizeState 用
      // { ...defaults, ...persisted } 合并——存量用户显式保存过的 false 原样保留,
      // 本默认值只影响新装机与缺省字段回填。前端 chat-input 的 ?? true 兜底同向。
      sendOnEnter: true,
      enableAutoScroll: true,
      fontSizeRatio: 1,
      // 界面字号缩放(建议 0.85–1.20)。null = 不缩放,根字号保持浏览器默认 16px。PC-only,
      // 已在 pcOnlyDisplayFields 清单里,导出备份时剥离,Android 不可见。
      uiFontSize: null,
      pasteLongTextAsFile: false,
      pasteLongTextThreshold: 1000,
      // 朗读过滤开关(台账 §4.1):字段名 byte-match Android displaySetting,跨端备份透传。
      // 默认关 —— 角色扮演用户按需开「只读引号内」只念台词、「不读括号」跳过注释。
      ttsOnlyReadQuoted: false,
      ttsOnlyReadOutsideBrackets: false,
      // User-resizable chat input height in px (null = default min). Persisted across
      // restarts via displaySetting. PC-only — stripped before syncing to Android.
      chatInputHeight: null,
    },
    enableWebSearch: false,
    favoriteModels: [],
    chatModelId: DEFAULT_AUTO_MODEL_ID,
    fastModelId: DEFAULT_AUTO_MODEL_ID,
    // 快速模型子功能开关默认开(= 历史行为):老 state 无此字段经 normalize 回填 true,
    // 行为不变;APP 备份带来的 enableSuggestion:false 以备份为准(parsedSettings 覆盖默认)。
    enableSuggestion: true,
    titleGenerationEnabled: true,
    translateModeId: DEFAULT_AUTO_MODEL_ID,
    translateThinkingBudget: 0,
    imageGenerationModelId: "",
    ocrModelId: "",
    compressModelId: DEFAULT_AUTO_MODEL_ID,
    promptOptimizeModelId: "",
    promptOptimizePrompt: DEFAULT_PROMPT_OPTIMIZE_PROMPT,
    titlePrompt: DEFAULT_TITLE_PROMPT,
    translatePrompt: DEFAULT_TRANSLATION_PROMPT,
    suggestionPrompt: DEFAULT_SUGGESTION_PROMPT,
    ocrPrompt: DEFAULT_OCR_PROMPT,
    compressPrompt: DEFAULT_COMPRESS_PROMPT,
    asrProviders: [],
    selectedASRProviderId: null,
    ttsProviders: defaultTtsProviders(),
    selectedTTSProviderId: DEFAULT_SYSTEM_TTS_ID,
    assistantId: assistant.id,
    providers: defaultProviders(),
    // 预置项删除墓碑(R1-12 同款,见 model-layer.ts 字段注释):老 state 无此字段 → 空墓碑,
    // 行为与旧版完全一致。
    dismissedProviderIds: [],
    dismissedAssistantIds: [],
    assistants: [
      assistant,
      {
        ...defaultAssistant(),
        id: "3d47790c-c415-4b90-9388-751128adb0a0",
        systemPrompt: DEFAULT_ASSISTANT_SYSTEM_PROMPT,
      },
    ],
    assistantTags: [],
    // 内网专用:内置搜索引擎全部关闭。上游预置的 19 家(Bing/智谱/豆包/Tavily/Exa…)
    // 都要连公网 API,内网机器出不去。留空数组后,聊天输入框不出现"联网搜索"入口,
    // 模型也没有可调用的搜索工具;老 state 里的残留清单由 applyInternalEntryOnly 清掉。
    searchServices: [],
    searchCommonOptions: { resultSize: 10 },
    searchServiceSelected: 0,
    dismissedSearchServiceTypes: [],
    mcpServers: [],
    modeInjections: [
      {
        type: "mode",
        id: DEFAULT_LEARNING_MODE_ID,
        name: "Learning Mode",
        enabled: true,
        priority: 0,
        position: "after_system_prompt",
        content: "Use Socratic guidance. Ask questions, give hints, and help the user build understanding.",
        injectDepth: 4,
        role: "USER",
      },
    ],
    lorebooks: [],
    quickMessages: [],
    webDavConfig: {
      url: "",
      username: "",
      password: "",
      path: "rikkahub_backups",
      items: ["DATABASE", "FILES"],
    },
    s3Config: {
      endpoint: "",
      accessKeyId: "",
      secretAccessKey: "",
      bucket: "",
      region: "auto",
      pathStyle: true,
      items: ["DATABASE", "FILES"],
    },
    proxyConfig: {
      // 内网专用:出站一律直连(代理页已删,界面上无处可改)。容器里也不跟 env——
      // Docker 注入的 HTTPS_PROXY 对"连内网模型"没有意义,反而可能把请求带偏。
      mode: "direct",
      url: "",
      username: "",
      password: "",
      bypassRules: "",
    },
    webServerJwtEnabled: false,
    preferredPort: null,
    workspaceLastPermissionPreset: null,
    shellPath: "",
    devPiPluginPaths: [],
    enginePlugins: [],
    pluginMarketSources: [],
    keybindings: {
      newConversation: { keys: ["Ctrl", "N"], enabled: true },
      prevConversation: { keys: ["Alt", "Up"], enabled: true },
      nextConversation: { keys: ["Alt", "Down"], enabled: true },
      renameConversation: { keys: ["F2"], enabled: true },
      searchConversations: { keys: ["Ctrl", "Shift", "F"], enabled: true },
      openSettings: { keys: ["Ctrl", ","], enabled: true },
      openImageGeneration: { keys: ["Ctrl", "I"], enabled: true },
      // 滚轮缩放:binding 固定为 Ctrl+Wheel,无法录制,只有 enabled 开关。
      zoomInOut: { enabled: true },
    },
    // 默认开启全局记忆层(叠加注入开箱可用)。老用户迁移时由 normalizeState 的 M1 逻辑
    // 推断:若所有助手 enableMemory=false,改为 false(避免被动注入全局记忆)。
    memorySettings: {
      globalEnabled: true,
      writeStrategy: "ask",
    },
  };
}

export function defaultState(): State {
  return {
    settings: defaultSettings(),
    conversations: [],
    files: [],
    generatedImages: [],
    logs: [],
    stats: defaultRequestStats(),
    nextFileId: 1,
    nextGeneratedImageId: 1,
    launchCount: 0,
  };
}
