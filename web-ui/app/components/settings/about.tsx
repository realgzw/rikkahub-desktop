// components/settings/about.tsx — 关于页
// 内网专用(2026-12-09):「赞助」整页已删(打赏/国际渠道都要访问公网,与内网定位无关)。

import * as React from "react";
import { useTranslation } from "react-i18next";
import { Settings2, Smartphone } from "lucide-react";
import { getSystemInfo } from "~/lib/system-info";
import { APP_DISPLAY_NAME } from "~/lib/app-brand";
import { cn } from "~/lib/utils";
import { SettingsRows, SettingsStack } from "~/components/settings/shared";

// 静态行的水平内边距,左缘与分隔线对齐。
const STATIC_ROW = "flex w-full items-center px-3 py-3.5";

export function AboutSection() {
  const { t } = useTranslation();
  // 内网定制版独立编号:只作面向使用者的版本标识,与 package.json / Cargo.toml 的构建版本
  // (2.0.0-preview-v6)解耦——内网版不跟随上游迭代节奏,也不参与在线更新检查。
  const APP_VERSION = "1.0 preview-v2";

  // 真实系统版本(走 Tauri OS 插件),异步加载。
  const [systemSummary, setSystemSummary] = React.useState("");

  React.useEffect(() => {
    void getSystemInfo().then((info) => setSystemSummary(info.summary));
  }, []);

  // 内网版不再展示官网 / GitHub / 许可证三行:这些地址在内网既打不开,也与本工具
  // 的定位无关。上线检查更新同理——更新源在公网,内网必然超时,故一并移除。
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
      </SettingsRows>
    </SettingsStack>
  );
}
