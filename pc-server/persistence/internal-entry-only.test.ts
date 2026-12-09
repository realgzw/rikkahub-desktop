// persistence/internal-entry-only.test.ts — 内网专用:供应商收敛 + 模型引用收口的回归。
//
// 锁住的语义(需求:固定一个服务器内部模型入口,其余通用接口全部隐藏):
//   ① 老 state 里的 22 家公网预置 + 用户自加的中转,加载后全部只剩内网入口一条;
//   ② 入口的地址/模型 id 以代码常量为准,但保留用户已填的 apiKey(现网在用的那个);
//   ③ 指向已删除公网模型的引用(chat/fast/compress/ocr/translate/promptOptimize)改指入口模型,
//      图像生成置空、助手级 modelId 同步;
//   ④ 幂等:重复收敛结果一致(备份恢复带回旧列表也自愈)。

import { describe, expect, test } from "bun:test";

import {
  INTERNAL_BASE_URL,
  INTERNAL_MODEL_ID,
  INTERNAL_MODEL_DISPLAY_NAME,
  INTERNAL_MODEL_NAME,
  INTERNAL_PROVIDER_ID,
  defaultProviders,
  internalProvider,
  legacyBuiltinProviders,
} from "../model-providers";
import { selfHostedContextWindow } from "../model-providers/model-limits";
import { applyInternalEntryOnly, normalizeState } from "./state-load";

function legacyStateWithExtra() {
  // 归一化后的老 state(24 条 = 22 家预置 + 2 个用户自加内网入口)
  const base = legacyBuiltinProviders();
  return normalizeState({
    settings: {
      providers: [
        ...base,
        {
          id: INTERNAL_PROVIDER_ID,
          name: "qwen4 35B Q5",
          baseUrl: INTERNAL_BASE_URL,
          type: "openai",
          apiKey: "live-key-from-state",
          enabled: true,
          models: [{ id: INTERNAL_MODEL_ID, modelId: "qwen4-35b-a3b-ud-q5_k_xl", displayName: "Q5" }],
        },
      ],
      chatModelId: "b7055fb4-39f9-4042-a88a-0d80ed76cf08", // 指向 OpenAI 预置模型(将被删)
      fastModelId: "b7055fb4-39f9-4042-a88a-0d80ed76cf08",
      compressModelId: "b7055fb4-39f9-4042-a88a-0d80ed76cf08",
      imageGenerationModelId: "some-image-model",
      assistants: [{ id: "a1", chatModelId: "b7055fb4-39f9-4042-a88a-0d80ed76cf08" }],
    } as never,
  } as never);
}

describe("内网专用:供应商收敛到唯一入口", () => {
  test("出厂清单只有内网入口一条(上游 22 家已移入 legacyBuiltinProviders)", () => {
    const providers = defaultProviders();
    expect(providers).toHaveLength(1);
    expect(providers[0].id).toBe(INTERNAL_PROVIDER_ID);
    expect(providers[0].baseUrl).toBe(INTERNAL_BASE_URL);
    expect(providers[0].enabled).toBe(true);
    expect(providers[0].models).toHaveLength(1);
    expect(providers[0].models?.[0]?.modelId).toBe(INTERNAL_MODEL_NAME);
    // 上游定义仍在(需求:代码保留),只是不再出厂铺开。
    expect(legacyBuiltinProviders().length).toBeGreaterThan(15);
  });

  test("入口的模型 id 稳定(不随机生成,老会话引用不断)", () => {
    expect(internalProvider().models?.[0]?.id).toBe(INTERNAL_MODEL_ID);
    expect(internalProvider().id).toBe(INTERNAL_PROVIDER_ID);
  });

  test("24 条老供应商 → 只剩 1 条内网入口", () => {
    const state = legacyStateWithExtra();
    expect(state.settings.providers.length).toBeGreaterThanOrEqual(20); // 前提:确实是老 state

    applyInternalEntryOnly(state);

    expect(state.settings.providers).toHaveLength(1);
    expect(state.settings.providers[0].id).toBe(INTERNAL_PROVIDER_ID);
    expect(state.settings.providers[0].baseUrl).toBe(INTERNAL_BASE_URL);
    expect(state.settings.providers[0].enabled).toBe(true);
  });

  test("保留现网在用的 apiKey(而不是代码里那份)", () => {
    const state = legacyStateWithExtra();
    applyInternalEntryOnly(state);
    expect(state.settings.providers[0].apiKey).toBe("live-key-from-state");
  });

  test("指向已删除模型的引用改指入口模型", () => {
    const state = legacyStateWithExtra();
    applyInternalEntryOnly(state);

    expect(state.settings.chatModelId).toBe(INTERNAL_MODEL_ID);
    expect(state.settings.fastModelId).toBe(INTERNAL_MODEL_ID);
    expect(state.settings.compressModelId).toBe(INTERNAL_MODEL_ID);
    expect(state.settings.assistants?.[0]?.chatModelId).toBe(INTERNAL_MODEL_ID);
  });

  test("图像生成置空(内网无图像模型)", () => {
    const state = legacyStateWithExtra();
    applyInternalEntryOnly(state);
    expect(state.settings.imageGenerationModelId).toBe("");
  });

  test("幂等:重复收敛结果一致", () => {
    const state = legacyStateWithExtra();
    applyInternalEntryOnly(state);
    const first = JSON.stringify(state.settings.providers);
    const chatFirst = state.settings.chatModelId;

    applyInternalEntryOnly(state);

    expect(JSON.stringify(state.settings.providers)).toBe(first);
    expect(state.settings.chatModelId).toBe(chatFirst);
  });
});

// MCP 页已随「拓展」摘掉,老 state 里的空壳条目没人能改,只能由加载期剔除——
// 否则启动探活判 config_error,弹一条"请前往设置检查"指向不存在的页面。
describe("内网专用:MCP 残渣收敛", () => {
  const emptyShell = {
    type: "streamable_http",
    url: "",
    id: "shell-1",
    commonOptions: {
      enable: true,
      name: "",
      headers: [],
      tools: [],
      lastSyncAt: null,
      lastSyncError: "",
      connected: false,
      oauth: null,
    },
  };
  const realServer = {
    type: "streamable_http",
    url: "https://mcp.example.com/mcp",
    id: "real-1",
    commonOptions: { enable: true, name: "内部检索", headers: [], tools: [] },
  };

  function stateWithServers(servers: unknown[]) {
    return normalizeState({ settings: { mcpServers: servers } } as never);
  }

  test("空壳服务器(无地址无名字)被剔除,真实服务器原样保留", () => {
    const state = stateWithServers([emptyShell, realServer]);
    expect(state.settings.mcpServers).toHaveLength(2); // 前提:归一化阶段不替我们清

    applyInternalEntryOnly(state);

    expect(state.settings.mcpServers.map((server) => (server as { id: string }).id)).toEqual(["real-1"]);
  });

  test("非 http(s) 地址同样剔除(引擎只认 http(s),留着只会反复失败)", () => {
    const state = stateWithServers([
      { ...realServer, id: "typo-1", url: "mcp.example.com/mcp" },
      { ...realServer, id: "stdio-1", type: "stdio", url: "", command: "npx" },
      realServer,
    ]);

    applyInternalEntryOnly(state);

    expect(state.settings.mcpServers.map((server) => (server as { id: string }).id)).toEqual(["real-1"]);
  });

  test("没有可保留的服务器时收敛成空表,不报错", () => {
    const state = stateWithServers([emptyShell]);
    expect(() => applyInternalEntryOnly(state)).not.toThrow();
    expect(state.settings.mcpServers).toEqual([]);
  });
});

// 内网专用:模型名动态同步(2026-12-09)的落盘缓存语义。
//
// 锁住:服务端换模型后客户端不必重装——启动收敛时把上次同步成功的模型名缝回模型行;
// 逻辑 id(model.id)恒定不动,历史会话的 modelId 引用才不会断链。
describe("内网专用:模型名同步缓存", () => {
  const syncedState = (sync: { modelId: string; displayName: string; contextWindow: number | null; syncedAt: number }) => {
    const state = legacyStateWithExtra();
    state.settings.internalModelSync = sync;
    applyInternalEntryOnly(state);
    return state;
  };

  test("有同步缓存 → 模型行用缓存名,不用代码常量", () => {
    const state = syncedState({
      modelId: "qwen4-35b-a3b-ud-q6_k",
      displayName: "Qwen4 35B (Q6_K)",
      contextWindow: 262_144,
      syncedAt: 1_700_000_000_000,
    });
    const row = state.settings.providers[0]?.models?.[0];
    expect(row?.modelId).toBe("qwen4-35b-a3b-ud-q6_k");
    expect(row?.displayName).toBe("Qwen4 35B (Q6_K)");
    // 逻辑 id 必须是常量:会话里存的是它,改名不能把历史断掉。
    expect(row?.id).toBe(INTERNAL_MODEL_ID);
  });

  test("缓存窗口注册进运行时表(用量环分母 / 自动压缩阈值读它)", () => {
    syncedState({
      modelId: "qwen4-35b-a3b-ud-q8_w-test",
      displayName: "",
      contextWindow: 65_536,
      syncedAt: 1,
    });
    expect(selfHostedContextWindow("qwen4-35b-a3b-ud-q8_w-test")).toBe(65_536);
  });

  test("缓存模型名是畸形串(换行/空格/超长)→ 拒绝,回落代码常量", () => {
    const state = syncedState({
      modelId: "evil\nX-Injected: 1",
      displayName: "pwned",
      contextWindow: 1_024,
      syncedAt: 1,
    });
    expect(state.settings.providers[0]?.models?.[0]?.modelId).toBe(INTERNAL_MODEL_NAME);
  });

  test("displayName 缺失 → 用 modelId 顶上(服务端不提供中文名)", () => {
    const state = syncedState({
      modelId: "llama-4-scout-q4",
      displayName: "   ",
      contextWindow: null,
      syncedAt: 1,
    });
    expect(state.settings.providers[0]?.models?.[0]?.displayName).toBe("llama-4-scout-q4");
  });

  test("没有缓存字段(老 state)→ 行为不变,仍用代码常量", () => {
    const state = legacyStateWithExtra();
    applyInternalEntryOnly(state);
    expect(state.settings.providers[0]?.models?.[0]?.modelId).toBe(INTERNAL_MODEL_NAME);
  });

  test("展示名退化成模型名(同步时顶上来的)且模型是出厂那个 → 换回出厂展示名", () => {
    const state = syncedState({
      modelId: INTERNAL_MODEL_NAME,
      displayName: INTERNAL_MODEL_NAME,
      contextWindow: 131_072,
      syncedAt: 1,
    });
    expect(state.settings.providers[0]?.models?.[0]?.displayName).toBe(INTERNAL_MODEL_DISPLAY_NAME);
  });
});
