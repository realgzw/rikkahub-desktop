// components/settings/about.tsx — 关于页
// 内网专用(2026-12-09):「赞助」整页已删(打赏/国际渠道都要访问公网,与内网定位无关)。
// 同一天把「检查更新」接回内网发布源,并加上模型同步状态——两件事都得让用户看得见。

import * as React from "react";
import { useTranslation } from "react-i18next";
import { Loader2, RefreshCw, Settings2, Smartphone, Sparkles } from "lucide-react";
import { toast } from "sonner";
import api from "~/services/api";
import { getSystemInfo } from "~/lib/system-info";
import { APP_DISPLAY_NAME } from "~/lib/app-brand";
import { cn } from "~/lib/utils";
import { SettingsRows, SettingsStack } from "~/components/settings/shared";
import { UpdateDialog, type UpdateInfo } from "~/components/update-dialog";

// 静态行的水平内边距,左缘与分隔线对齐。
const STATIC_ROW = "flex w-full items-center px-3 py-3.5";

/** 后端 internal-model 路由的返回形状(见 api/handlers/system.ts)。 */
type InternalModelStatus = {
  modelId: string;
  displayName: string;
  contextWindow: number | null;
  /** 上次同步成功的 epoch 毫秒;0 = 从没同步过(此时用代码里的出厂常量)。 */
  syncedAt: number;
  baseUrl: string;
};

type SyncResult = {
  ok: boolean;
  modelId: string;
  displayName: string;
  contextWindow: number | null;
  syncedAt: number;
  changed: boolean;
  error?: string;
};

function formatWindow(tokens: number | null): string {
  if (!tokens) return "—";
  return tokens >= 1024 ? `${Math.round(tokens / 1024)}K` : String(tokens);
}

export function AboutSection() {
  const { t, i18n } = useTranslation();
  // 内网定制版独立编号:只作面向使用者的版本标识,与 package.json / Cargo.toml 的构建版本
  // (2.0.0-preview-v6)解耦——内网版不跟随上游迭代节奏。
  const APP_VERSION = "2.0.0-preview-v10";

  // 真实系统版本(走 Tauri OS 插件),异步加载。
  const [systemSummary, setSystemSummary] = React.useState("");

  React.useEffect(() => {
    void getSystemInfo().then((info) => setSystemSummary(info.summary));
  }, []);

  // ── 检查更新(内网发布源)────────────────────────────────────────────────
  const [checking, setChecking] = React.useState(false);
  const [update, setUpdate] = React.useState<UpdateInfo | null>(null);

  const checkUpdate = React.useCallback(async () => {
    setChecking(true);
    try {
      const info = await api.get<UpdateInfo>("update/check");
      if (info.isNewer) setUpdate(info);
      else toast.success(t("settings:about.up_to_date", { version: info.current }));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setChecking(false);
    }
  }, [t]);

  // ── 模型同步状态 ───────────────────────────────────────────────────────
  const [model, setModel] = React.useState<InternalModelStatus | null>(null);
  const [syncing, setSyncing] = React.useState(false);

  React.useEffect(() => {
    let cancelled = false;
    api
      .get<InternalModelStatus>("internal-model")
      .then((status) => {
        if (!cancelled) setModel(status);
      })
      .catch(() => {
        /* 后端启动窗口内可能还没就绪,保持占位 */
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const syncNow = React.useCallback(async () => {
    setSyncing(true);
    try {
      const result = await api.post<SyncResult>("internal-model/sync");
      if (result.ok) {
        setModel((prev) => ({
          modelId: result.modelId,
          displayName: result.displayName,
          contextWindow: result.contextWindow,
          syncedAt: result.syncedAt,
          baseUrl: prev?.baseUrl ?? "",
        }));
        toast.success(
          result.changed
            ? t("settings:about.sync_changed", { model: result.modelId })
            : t("settings:about.sync_unchanged", { model: result.modelId }),
        );
      } else {
        toast.error(t("settings:about.sync_failed", { error: result.error ?? "—" }));
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSyncing(false);
    }
  }, [t]);

  const syncedLabel = model?.syncedAt
    ? new Date(model.syncedAt).toLocaleString(i18n.language)
    : t("settings:about.never_synced");

  // 内网版不再展示官网 / GitHub / 许可证三行:这些地址在内网既打不开,也与本工具
  // 的定位无关。「检查更新」保留,源已改到单位服务器。
  const aboutRows = [
    {
      key: "version",
      label: t("settings:about.version"),
      value: APP_VERSION,
      icon: Settings2,
    },
    {
      key: "system",
      label: t("settings:about.system"),
      value: systemSummary || "—",
      icon: Smartphone,
    },
  ];

  return (
    <SettingsStack>
      <div className="flex flex-col items-center gap-3 py-4 text-center">
        <img src="/app-icon.png" alt={APP_DISPLAY_NAME} className="size-24 rounded-full shadow-sm" />
        <div className="text-2xl font-semibold tracking-normal">{APP_DISPLAY_NAME}</div>
        <p className="max-w-md px-4 text-sm leading-relaxed text-[var(--ds-text-secondary)]">
          {t("settings:about.intro")}
        </p>
      </div>
      <SettingsRows>
        {aboutRows.map((row) => {
          const Icon = row.icon;
          return (
            <div
              key={row.key}
              data-settings-item=""
              className={cn(STATIC_ROW, "justify-between gap-4")}
            >
              <div className="flex min-w-0 items-center gap-3">
                <Icon className="size-4 shrink-0 text-muted-foreground" />
                <div data-settings-label="" className="font-medium">
                  {row.label}
                </div>
              </div>
              <div className="flex min-w-0 items-center gap-2 text-sm text-muted-foreground">
                <span className="truncate">{row.value}</span>
              </div>
            </div>
          );
        })}

        {/* 检查更新:读内网发布源的 latest.json,有新版才弹安装对话框。 */}
        <button
          type="button"
          data-settings-item=""
          onClick={() => void checkUpdate()}
          disabled={checking}
          className={cn(
            STATIC_ROW,
            "justify-between gap-4 text-left transition-colors hover:bg-[var(--ds-bg-hover)] disabled:opacity-60",
          )}
        >
          <div className="flex min-w-0 items-center gap-3">
            {checking ? (
              <Loader2 className="size-4 shrink-0 animate-spin text-muted-foreground" />
            ) : (
              <Sparkles className="size-4 shrink-0 text-muted-foreground" />
            )}
            <div data-settings-label="" className="font-medium">
              {t("settings:about.check_update")}
            </div>
          </div>
          <span className="shrink-0 text-sm text-muted-foreground">
            {checking ? t("settings:about.checking") : ""}
          </span>
        </button>

        {/* 模型同步:显示服务端实测的模型名与上次同步时间,可手动重探。 */}
        <div data-settings-item="" className="flex w-full flex-col gap-2 px-3 py-3.5">
          <div className="flex items-center justify-between gap-4">
            <div className="flex min-w-0 items-center gap-3">
              <RefreshCw
                className={cn("size-4 shrink-0 text-muted-foreground", syncing && "animate-spin")}
              />
              <div data-settings-label="" className="font-medium">
                {t("settings:about.model")}
              </div>
            </div>
            <button
              type="button"
              onClick={() => void syncNow()}
              disabled={syncing}
              className="shrink-0 rounded-md border border-[var(--ds-border)] px-2.5 py-1 text-xs font-medium transition-colors hover:bg-[var(--ds-bg-hover)] disabled:opacity-60"
            >
              {syncing ? t("settings:about.syncing") : t("settings:about.sync_now")}
            </button>
          </div>
          <div className="pl-7 text-xs leading-relaxed text-muted-foreground">
            <div className="truncate font-mono text-[var(--ds-text-primary)]">
              {model?.modelId ?? "—"}
            </div>
            <div>
              {t("settings:about.model_window", { window: formatWindow(model?.contextWindow ?? null) })}
              {" · "}
              {t("settings:about.model_synced_at", { time: syncedLabel })}
            </div>
          </div>
        </div>
      </SettingsRows>

      {update ? <UpdateDialog info={update} open={true} onClose={() => setUpdate(null)} /> : null}
    </SettingsStack>
  );
}
