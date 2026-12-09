// components/settings/extensions/selection-lists.tsx — 「用哪些拓展」的逐类选择列表(D19,方案 §5.12)。
//
// 助手的「拓展管理」弹窗(写助手的默认)与输入框的「拓展」选择器(写会话)共用:入参是一份选择与
// 变更回调,列表不知道结果写到哪里。每类只列全局可用的条目。按类别表的 id 做 Record,漏一类编译不过。
//
// 内网专用(2026-12-09):类别表只剩提示词注入与快捷短语,MCP / 技能 / 插件三类的列表组件已随
// 类别一起删除。选择数据(selection 里的 mcpServers / enabledSkills / enginePluginIds)仍留在类型与
// 后端里——只摘 UI,不动数据。

import * as React from "react";
import { useTranslation } from "react-i18next";
import { ExternalLink } from "lucide-react";
import { Button } from "~/components/ui/button";
import { Switch } from "~/components/ui/switch";
import { SettingsLink } from "~/components/settings/settings-link";
import { SettingsEmpty } from "~/components/settings/shared";
import type { ExtensionCategoryId } from "~/components/settings/extensions/categories";
import { getDisplayName } from "~/lib/display";
import { cn } from "~/lib/utils";
import type { Settings } from "~/types";
import type { ExtensionSelection } from "@server/assistants/extension-selection";

export interface SelectionListProps {
  settings: Settings;
  selection: ExtensionSelection;
  onChange: (patch: Partial<ExtensionSelection>) => void;
  disabled?: boolean;
  /** 空状态里点了「去拓展页添加」(调用方借此关掉自己的弹窗 / 弹层)。 */
  onNavigate?: () => void;
  /** 选择写给哪种会话:true = 聊天会话,false = 工作区会话,缺省 = 不限(助手的默认)。 */
  chatConversation?: boolean;
}

type CountInput = Pick<SelectionListProps, "settings" | "selection" | "chatConversation">;

function enabledOnly<T extends { id: string; enabled?: boolean }>(items: readonly T[] | undefined): T[] {
  return (items ?? []).filter((item) => typeof item?.id === "string" && item.enabled !== false);
}

function sendableQuickMessages(settings: Settings) {
  return (settings.quickMessages ?? []).filter((item) => typeof item?.id === "string" && item.content?.trim());
}

function toggled(ids: readonly string[], id: string, on: boolean): string[] {
  if (on) return ids.includes(id) ? [...ids] : [...ids, id];
  return ids.filter((item) => item !== id);
}

function countIn(ids: readonly string[], available: readonly { id: string }[]): number {
  const known = new Set(available.map((item) => item.id));
  return ids.filter((id) => known.has(id)).length;
}

function SelectionGroup({ title, children }: { title?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="space-y-1.5">
      {title ? <h3 className="px-1 text-xs font-medium text-[var(--ds-text-secondary)]">{title}</h3> : null}
      <div className="divide-y divide-[var(--ds-divider)] rounded-[var(--ds-radius-md)] border">{children}</div>
    </section>
  );
}

function SelectionRow({
  title,
  description,
  checked,
  disabled,
  onCheckedChange,
}: {
  title: React.ReactNode;
  description?: React.ReactNode;
  checked: boolean;
  disabled?: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  const id = React.useId();
  return (
    <div className="px-3 py-2.5">
      <div className="flex items-center gap-3">
        <label htmlFor={id} className={cn("min-w-0 flex-1", !disabled && "cursor-pointer")}>
          <div className="truncate text-sm font-medium text-[var(--ds-text-primary)]">{title}</div>
          {description ? (
            <div className="mt-0.5 line-clamp-1 text-xs text-[var(--ds-text-secondary)]">{description}</div>
          ) : null}
        </label>
        <Switch id={id} checked={checked} disabled={disabled} onCheckedChange={onCheckedChange} />
      </div>
    </div>
  );
}

function SelectionEmpty({
  category,
  hint,
  onNavigate,
}: {
  category: ExtensionCategoryId;
  hint?: string;
  onNavigate?: () => void;
}) {
  const { t } = useTranslation();
  return (
    <SettingsEmpty size="md">
      <span>{t(`settings:extension_select.empty.${category}`)}</span>
      {hint ? <span className="text-xs text-[var(--ds-text-tertiary)]">{hint}</span> : null}
      <Button asChild variant="tertiary" size="compact" className="mt-1">
        <SettingsLink search={`?section=extensions&sub=${category}`} onClick={() => onNavigate?.()}>
          <ExternalLink />
          {t("settings:extension_select.go_add")}
        </SettingsLink>
      </Button>
    </SettingsEmpty>
  );
}

function InjectionSelectionList({ settings, selection, onChange, disabled, onNavigate }: SelectionListProps) {
  const { t } = useTranslation();
  const modes = enabledOnly(settings.modeInjections);
  const lorebooks = enabledOnly(settings.lorebooks);
  if (modes.length === 0 && lorebooks.length === 0) {
    return <SelectionEmpty category="injection" hint={t("settings:extension_select.enabled_only")} onNavigate={onNavigate} />;
  }
  return (
    <div className="space-y-4">
      {modes.length > 0 ? (
        <SelectionGroup title={t("settings:mcp.tab.mode")}>
          {modes.map((item) => (
            <SelectionRow
              key={item.id}
              title={getDisplayName(item.name, t("settings:mcp.tab.mode"))}
              checked={selection.modeInjectionIds.includes(item.id)}
              disabled={disabled}
              onCheckedChange={(checked) =>
                onChange({ modeInjectionIds: toggled(selection.modeInjectionIds, item.id, checked) })
              }
            />
          ))}
        </SelectionGroup>
      ) : null}
      {lorebooks.length > 0 ? (
        <SelectionGroup title={t("settings:mcp.tab.lorebook")}>
          {lorebooks.map((item) => (
            <SelectionRow
              key={item.id}
              title={getDisplayName(item.name, t("settings:mcp.tab.lorebook"))}
              description={item.description}
              checked={selection.lorebookIds.includes(item.id)}
              disabled={disabled}
              onCheckedChange={(checked) => onChange({ lorebookIds: toggled(selection.lorebookIds, item.id, checked) })}
            />
          ))}
        </SelectionGroup>
      ) : null}
    </div>
  );
}

function QuickMessageSelectionList({ settings, selection, onChange, disabled, onNavigate }: SelectionListProps) {
  const { t } = useTranslation();
  const items = sendableQuickMessages(settings);
  if (items.length === 0) return <SelectionEmpty category="quick" onNavigate={onNavigate} />;
  return (
    <SelectionGroup>
      {items.map((item) => (
        <SelectionRow
          key={item.id}
          title={getDisplayName(item.title, t("settings:mcp.tab.quick"))}
          description={item.content}
          checked={selection.quickMessageIds.includes(item.id)}
          disabled={disabled}
          onCheckedChange={(checked) =>
            onChange({ quickMessageIds: toggled(selection.quickMessageIds, item.id, checked) })
          }
        />
      ))}
    </SelectionGroup>
  );
}

export const SELECTION_LISTS: Record<ExtensionCategoryId, React.ComponentType<SelectionListProps>> = {
  injection: InjectionSelectionList,
  quick: QuickMessageSelectionList,
};

/** 各类此刻可选的条目数(选择器据此决定初始页签、全空时不出现)。 */
export const AVAILABLE_COUNTS: Record<ExtensionCategoryId, (input: Omit<CountInput, "selection">) => number> = {
  injection: ({ settings }) => enabledOnly(settings.modeInjections).length + enabledOnly(settings.lorebooks).length,
  quick: ({ settings }) => sendableQuickMessages(settings).length,
};

/** 各类已选、且此刻可用的条目数(页签角标、选择器按钮的徽标)。 */
export const SELECTION_COUNTS: Record<ExtensionCategoryId, (input: CountInput) => number> = {
  injection: ({ settings, selection }) =>
    countIn(selection.modeInjectionIds, enabledOnly(settings.modeInjections)) +
    countIn(selection.lorebookIds, enabledOnly(settings.lorebooks)),
  quick: ({ settings, selection }) => countIn(selection.quickMessageIds, sendableQuickMessages(settings)),
};
