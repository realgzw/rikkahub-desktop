import type { ComponentPropsWithRef } from "react";

import { cn } from "~/lib/utils";

/**
 * 品牌图形(2026-12-09 换标):原上游兔子 SVG 已弃用,统一用 public/app-icon.png。
 * 该 PNG 是全站图标的唯一来源——Tauri 的 icons/*.png、icons/icon.ico、public/favicon.ico
 * 都由它派生,换标只需替换这一张再重跑导出脚本。
 * 浅色背景下白底与页面底色同色,图案自然浮起。
 */
export default function Logo({ className, alt = "", ...props }: ComponentPropsWithRef<"img">) {
  return (
    <img
      src="/app-icon.png"
      alt={alt}
      draggable={false}
      className={cn("shrink-0 rounded-[22%]", className)}
      {...props}
    />
  );
}
