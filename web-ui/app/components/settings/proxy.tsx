// components/settings/proxy.tsx — 网络 › 端口与请求:服务端口(重启生效)、出站 User-Agent。
//
// 内网专用(2026-12-09):原「网络 › 代理」页已删——内网机器出不去,代理没有意义,出站一律直连
// (老 state 由 state-load 的 applyInternalEntryOnly 拉回 direct)。本文件只保留端口与 UA 两项;
// UA 仍写 settings/proxy(后端字段级合并,只提交 userAgent 一个字段)。

import * as React from "react";
import { useTranslation } from "react-i18next";
import { Loader2, RotateCcw } from "lucide-react";
import type { ProxyConfig, Settings } from "~/types";
import { toast } from "sonner";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Notice } from "~/components/ui/notice";
import { useAutosaveDraft } from "~/hooks/use-autosave-draft";
import { patchSettingsLocal } from "~/lib/settings-patch";
import { isTauriEnvironment } from "~/lib/system-info";
import api from "~/services/api";
import {
  SettingsField,
  SettingsGroup,
  SettingsRow,
  SettingsRows,
  SettingsStack,
} from "~/components/settings/shared";
import { AutosaveStatusRow } from "~/components/settings/autosave-status";

interface ProxyStatus {
  // 当前 mode 与容器标记(后端 proxyStatusPayload 返回)。containerMode=true 时 UI 锁定端口只读。
  containerMode: boolean;
  // 实际运行端口(顺延后可能与 preferredPort 不同), 端口 Card 显示
  runningPort: number | null;
  // 平台默认端口(容器 8080/桌面冷门默认,后端 proxyStatusPayload 下发)——端口说明与
  // 输入框占位符的唯一来源,前端不写死端口号
  defaultPort: number;
  // 品牌默认 UA(后端 proxyStatusPayload 返回),UA 输入框占位符/重置目标。
  defaultUserAgent: string;
}

type ProxySaveResult = { config: ProxyConfig } & ProxyStatus;

function statusOf(result: ProxySaveResult): ProxyStatus {
  return {
    containerMode: result.containerMode,
    runningPort: result.runningPort,
    defaultPort: result.defaultPort,
    defaultUserAgent: result.defaultUserAgent,
  };
}

/**
 * 网络运行态(容器标记、端口、默认 UA)。挂载即拉、之后 3s 轮询——后端 readSystemProxy 有
 * 2s TTL 缓存,轮询命中缓存的成本几乎为零。setStatus 供保存响应直接写回。
 */
function useProxyStatus() {
  const [status, setStatus] = React.useState<ProxyStatus | null>(null);
  React.useEffect(() => {
    let cancelled = false;
    const refresh = async () => {
      try {
        const next = await api.get<ProxyStatus>("settings/proxy/status");
        if (!cancelled) setStatus(next);
      } catch (err) {
        console.warn("[proxy] failed to load status", err);
      }
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 3_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, []);
  return { status, setStatus };
}

/** 保存:只 POST 本页拥有的字段(后端字段级合并),乐观更新基于 store 最新快照。 */
async function saveProxyFields(fields: Partial<ProxyConfig>): Promise<ProxySaveResult> {
  const result = await api.post<ProxySaveResult>("settings/proxy", fields);
  patchSettingsLocal({ proxyConfig: result.config });
  return result;
}

function parsePort(raw: string): number | null | "invalid" {
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  const parsed = Number(trimmed);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535 ? parsed : "invalid";
}

/** 网络 › 端口与请求:服务端口(重启生效)、出站 User-Agent。 */
export function PortRequestSection({ settings }: { settings: Settings; onSettings: (settings: Settings) => void }) {
  const { t } = useTranslation();
  const uaId = React.useId();
  const portId = React.useId();
  const { status, setStatus } = useProxyStatus();
  // 状态到达前不知道是否在容器里(容器内端口由部署方决定、不可改),输入框先禁用。
  const portLocked = status === null || status.containerMode;

  // ── 服务端口 ──────────────────────────────────────────────────────────
  // 端口是启动期配置:写入后要重启应用才生效。600ms 防抖自动保存,走独立的 settings/port
  // 端点(它做范围校验并返回 requiresRestart 提示)。
  const initialPort = settings.preferredPort ?? null;
  const [portDraft, setPortDraft] = React.useState<string>(initialPort == null ? "" : String(initialPort));
  const portAutosave = useAutosaveDraft(
    async () => {
      const parsed = parsePort(portDraft);
      if (parsed === "invalid") throw new Error(t("settings:proxy.port_invalid"));
      await api.post<{ preferredPort: number | null }>("settings/port", { port: parsed });
      patchSettingsLocal({ preferredPort: parsed });
    },
    {
      delayMs: 600,
      onSaveError: (error) =>
        toast.error(error instanceof Error ? error.message : t("settings:proxy.port_save_failed")),
    },
  );
  React.useEffect(() => {
    // 用户正在输入时不让 SSE 回推覆盖,避免吞掉刚敲的字符。
    if (portAutosave.isDirty()) return;
    setPortDraft(initialPort == null ? "" : String(initialPort));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialPort]);

  // ── User-Agent ───────────────────────────────────────────────────────
  // 与代理同在 proxyConfig 里,但本页只提交 userAgent 一个字段(后端字段级合并)。
  const initialUa = settings.proxyConfig.userAgent ?? "";
  const [uaDraft, setUaDraft] = React.useState(initialUa);
  const uaAutosave = useAutosaveDraft(
    async () => {
      setStatus(statusOf(await saveProxyFields({ userAgent: uaDraft })));
    },
    {
      delayMs: 600,
      onSaveError: (error) =>
        toast.error(error instanceof Error ? error.message : t("settings:proxy.save_failed")),
    },
  );
  React.useEffect(() => {
    if (uaAutosave.isDirty()) return;
    setUaDraft(initialUa);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialUa]);
  const patchUa = (value: string) => {
    uaAutosave.markDirty();
    setUaDraft(value);
  };

  // ── 专题10-⑤:立即重启(仅 Tauri 桌面壳渲染按钮) ────────────────────
  // 端口是启动期配置,此前改完只能手动退出再启动。顺序至关重要:
  // 1) 先拿到 relaunch 再停机——若插件不可用,绝不能先把后端停掉造成死页面;
  // 2) 冲刷未到期的端口草稿(600ms 防抖),否则重启丢本次修改;
  // 3) POST app/shutdown 让后端体面停机(全部状态落盘,200 后 ~100ms 自退,
  //    释放端口与数据目录实例锁)——直接 relaunch 会让新旧 sidecar 竞争锁与端口;
  // 4) 短暂等待后 relaunch,旧壳退出钩子发现 sidecar 已退,kill 是空操作。
  const isTauri = isTauriEnvironment();
  const [restarting, setRestarting] = React.useState(false);
  const restartApp = async () => {
    setRestarting(true);
    try {
      const { relaunch } = await import("@tauri-apps/plugin-process");
      if (portAutosave.isDirty()) {
        // 重启前预检草稿合法性:非法端口下保存会失败,若继续重启用户会错过提示且白重启一次。
        if (parsePort(portDraft) === "invalid") {
          toast.error(t("settings:proxy.port_invalid"));
          setRestarting(false);
          return;
        }
        await portAutosave.saveNow({ force: true });
      }
      try {
        await api.post("app/shutdown", {});
      } catch {
        // 停机请求可能因服务端立即退出而断开——属预期,继续重启。
      }
      await new Promise((resolve) => window.setTimeout(resolve, 600));
      await relaunch();
    } catch (err) {
      setRestarting(false);
      toast.error(t("settings:proxy.restart_failed"));
      console.warn("[port] restart failed", err);
    }
  };

  return (
    <SettingsStack>
      <SettingsGroup
        title={t("settings:proxy.port_title")}
        description={t("settings:proxy.port_desc", { port: status?.defaultPort ?? "…" })}
        action={<AutosaveStatusRow status={portAutosave.status} onRetry={() => void portAutosave.saveNow()} />}
        fields
      >
        <SettingsRows className="-mt-3">
          <SettingsRow
            label={t("settings:proxy.port_number")}
            htmlFor={portId}
            description={
              status?.runningPort != null
                ? t("settings:proxy.port_running", { port: status.runningPort })
                : t("settings:proxy.port_number_hint", { port: status?.defaultPort ?? "…" })
            }
            control={
              <Input
                id={portId}
                className="w-28"
                type="number"
                inputMode="numeric"
                disabled={portLocked}
                value={portDraft}
                onChange={(event) => {
                  portAutosave.markDirty();
                  setPortDraft(event.target.value);
                }}
                placeholder={status?.defaultPort != null ? String(status.defaultPort) : ""}
                min={1}
                max={65535}
                step={1}
              />
            }
          />
        </SettingsRows>
        {status?.containerMode ? (
          <div className="text-xs text-[var(--ds-text-secondary)]">{t("settings:proxy.port_container_locked")}</div>
        ) : status ? (
          <Notice
            tone="warning"
            action={
              isTauri ? (
                <Button type="button" variant="tertiary" size="compact" onClick={() => void restartApp()} disabled={restarting}>
                  {restarting ? <Loader2 className="animate-spin" /> : <RotateCcw />}
                  {t("settings:proxy.restart_now")}
                </Button>
              ) : undefined
            }
          >
            {t("settings:proxy.port_restart_note")}
          </Notice>
        ) : null}
      </SettingsGroup>

      <SettingsGroup
        title={t("settings:proxy.ua_title")}
        description={t("settings:proxy.ua_desc")}
        action={<AutosaveStatusRow status={uaAutosave.status} onRetry={() => void uaAutosave.saveNow()} />}
        fields
      >
        <SettingsField
          label={t("settings:proxy.ua_label")}
          htmlFor={uaId}
          trailing={
            uaDraft ? (
              <Button type="button" variant="ghost" size="compact" onClick={() => patchUa("")}>
                <RotateCcw />
                {t("settings:proxy.ua_reset")}
              </Button>
            ) : null
          }
        >
          <Input
            id={uaId}
            className="font-mono text-sm"
            value={uaDraft}
            onChange={(event) => patchUa(event.target.value)}
            placeholder={status?.defaultUserAgent ?? ""}
            autoComplete="off"
            spellCheck={false}
          />
        </SettingsField>
      </SettingsGroup>
    </SettingsStack>
  );
}
