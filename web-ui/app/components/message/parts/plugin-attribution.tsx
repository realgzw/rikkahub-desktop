// 插件署名(方案 P6.3):工具卡与插件界面上的「来自插件 X」,D14 的「被插件 X 拒绝:原因」。
// 工具卡的数据挂在 metadata.attribution(P6.1,事件桥写入);插件显示名取设置里的插件记录。
// 内网专用(2026-12-09):「拓展 › 插件」管理页已下线,原来通往该页的两个跳转入口(署名链接、
// 否决通知里的「插件设置」按钮)一并摘掉——留着就是点不到的死链。插件运行时本身还在,
// 所以署名与否决原因照常显示,只是不再提供配置入口。
import { Puzzle, ShieldBan } from "lucide-react";
import { useTranslation } from "react-i18next";

import { pluginDisplayName } from "~/components/settings/extensions/plugins/model";
import { cn } from "~/lib/utils";
import { useSettingsStore } from "~/stores/app-store";
import type { ToolCardAttribution, ToolPart } from "~/types";

type Veto = NonNullable<ToolCardAttribution["blockedBy"]>;

/** 读工具卡的署名;没有或形状不对返回 null(落库数据按不可信解析)。 */
export function readToolAttribution(tool: Pick<ToolPart, "metadata">): ToolCardAttribution | null {
  const raw = tool.metadata?.attribution;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const { pluginId, blockedBy } = raw as Record<string, unknown>;
  const veto = blockedBy && typeof blockedBy === "object" && !Array.isArray(blockedBy) ? (blockedBy as Record<string, unknown>) : null;
  const result: ToolCardAttribution = {
    ...(typeof pluginId === "string" && pluginId ? { pluginId } : {}),
    ...(veto && typeof veto.pluginId === "string" && veto.pluginId
      ? { blockedBy: { pluginId: veto.pluginId, reason: typeof veto.reason === "string" ? veto.reason.trim() : "" } }
      : {}),
  };
  return result.pluginId || result.blockedBy ? result : null;
}

/** 插件显示名;id 为空串(认领不到来源)时返回空串。 */
export function usePluginName(pluginId: string): string {
  const records = useSettingsStore((state) => state.settings?.enginePlugins);
  return pluginId ? pluginDisplayName(records, pluginId) : "";
}

/** 「来自插件 X」的文案;认领不到来源时只写「来自插件」。 */
export function usePluginFromLabel(pluginId: string): string {
  const { t } = useTranslation("message");
  const name = usePluginName(pluginId);
  return name ? t("plugin.from", { plugin: name }) : t("plugin.from_unknown");
}

/** 「来自插件 X」:纯文字,可以放进整行可点的步骤行里(不嵌套交互元素)。 */
export function PluginSourceTag({ pluginId, className }: { pluginId: string; className?: string }) {
  const label = usePluginFromLabel(pluginId);
  return (
    <span className={cn("inline-flex min-w-0 max-w-40 items-center gap-1 text-mini text-muted-foreground", className)} title={label}>
      <Puzzle className="size-3 shrink-0" aria-hidden />
      <span className="truncate">{label}</span>
    </span>
  );
}

/** 「来自插件 X」:插件管理页下线后不再是可点链接,保留导出名让两处调用方不用改。 */
export function PluginSourceLink({ pluginId }: { pluginId: string }) {
  const label = usePluginFromLabel(pluginId);
  return <p className="text-xs text-muted-foreground">{label}</p>;
}

/** 「被插件 X 拒绝:原因」。原本附带的「插件设置」跳转随插件管理页一起下线。 */
export function PluginVetoNotice({ veto, className }: { veto: Veto; className?: string }) {
  const { t } = useTranslation("message");
  const plugin = usePluginName(veto.pluginId);
  return (
    <div className={cn("flex flex-wrap items-start gap-x-2.5 gap-y-1 text-xs", className)}>
      <span className="inline-flex min-w-0 items-start gap-1.5 text-destructive">
        <ShieldBan className="mt-px size-3.5 shrink-0" aria-hidden />
        <span className="whitespace-pre-wrap break-words">
          {veto.reason ? t("plugin.blocked", { plugin, reason: veto.reason }) : t("plugin.blocked_no_reason", { plugin })}
        </span>
      </span>
    </div>
  );
}
