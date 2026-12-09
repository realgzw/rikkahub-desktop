// 拓展类别表:「拓展」有哪几类、按什么顺序,只在这里改(D19)。纯数据,零组件依赖——
// settings-nav.ts 直接拿它当拓展一级的二级清单;助手的「拓展管理」弹窗与输入框的
// 「拓展」选择器按它排页签,各自的组件映射用 Record<ExtensionCategoryId, …>,
// 漏登记一类即编译不过。
//
// 内网专用:已删 MCP / 技能 / 插件三类(2026-12-09)。它们要么指向公网服务(MCP 服务器、
// 插件市场),要么依赖外部生态;内网机器用不上,留着入口只会让人配到一个必定失败的功能。
// 删这类是「删一行、三处同时收敛」——设置页标签栏、助手弹窗、输入框选择器同源。
export const EXTENSION_CATEGORIES = [
  { id: "injection", labelKey: "settings:subnav.extensions.injection" },
  { id: "quick", labelKey: "settings:subnav.extensions.quick" },
] as const;

export type ExtensionCategoryId = (typeof EXTENSION_CATEGORIES)[number]["id"];
