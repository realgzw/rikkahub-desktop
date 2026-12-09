// extension-selection-lists.test.tsx — 内网版拓展选择列表(只剩提示词注入 / 快捷短语):
// 类别表与三张映射表同步、可用/已选计数的过滤规则、两类列表的渲染。
// 原来测的「MCP 逐工具设置」随 MCP 类别一起下线,故整份重写。
import { beforeEach, describe, expect, test } from "bun:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { EXTENSION_CATEGORIES } from "~/components/settings/extensions/categories";
import {
  AVAILABLE_COUNTS,
  SELECTION_COUNTS,
  SELECTION_LISTS,
} from "~/components/settings/extensions/selection-lists";
import i18n from "~/i18n";
import type { Settings } from "~/types";
import type { ExtensionSelection } from "@server/assistants/extension-selection";

const selection = {
  mcpServers: [],
  mcpToolOverrides: {},
  enabledSkills: [],
  enginePluginIds: [],
  modeInjectionIds: ["mode-1"],
  lorebookIds: [],
  quickMessageIds: ["quick-1"],
} as unknown as ExtensionSelection;

const settings = {
  modeInjections: [
    { id: "mode-1", name: "常用设定", enabled: true },
    { id: "mode-2", name: "关掉的", enabled: false },
  ],
  lorebooks: [],
  quickMessages: [
    { id: "quick-1", title: "打招呼", content: "你好" },
    { id: "quick-2", title: "空内容", content: "  " },
  ],
} as unknown as Settings;

beforeEach(async () => {
  await i18n.changeLanguage("zh-CN");
});

describe("内网版拓展类别", () => {
  test("类别表只剩提示词注入与快捷短语", () => {
    expect(EXTENSION_CATEGORIES.map((item) => item.id)).toEqual(["injection", "quick"]);
  });

  test("列表 / 计数三张映射表的键与类别表完全一致", () => {
    const ids = EXTENSION_CATEGORIES.map((item) => item.id).sort();
    for (const table of [SELECTION_LISTS, AVAILABLE_COUNTS, SELECTION_COUNTS]) {
      expect(Object.keys(table).sort()).toEqual(ids);
    }
  });
});

describe("可用 / 已选计数", () => {
  test("只算启用且有内容的条目,停用的模式注入与空快捷短语不计", () => {
    expect(AVAILABLE_COUNTS.injection({ settings })).toBe(1);
    expect(AVAILABLE_COUNTS.quick({ settings })).toBe(1);
  });

  test("已选计数只认此刻仍可用的 id", () => {
    expect(SELECTION_COUNTS.injection({ settings, selection })).toBe(1);
    expect(SELECTION_COUNTS.quick({ settings, selection })).toBe(1);
    const stale = { ...selection, modeInjectionIds: ["gone"], lorebookIds: ["gone"], quickMessageIds: ["gone"] };
    expect(SELECTION_COUNTS.injection({ settings, selection: stale })).toBe(0);
    expect(SELECTION_COUNTS.quick({ settings, selection: stale })).toBe(0);
  });
});

describe("两类选择列表", () => {
  const render = (category: "injection" | "quick") =>
    renderToStaticMarkup(
      React.createElement(SELECTION_LISTS[category], {
        settings,
        selection,
        onChange: () => undefined,
      }),
    );

  test("提示词注入列出启用项,快捷短语列出有内容的项", () => {
    const injection = render("injection");
    expect(injection).toContain("常用设定");
    expect(injection).not.toContain("关掉的");
    const quick = render("quick");
    expect(quick).toContain("打招呼");
    expect(quick).not.toContain("空内容");
  });
});
