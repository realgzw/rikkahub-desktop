// lib/app-brand.ts — 应用显示名单一来源
//
// 为什么集中:原名散落在侧边栏、关于页、加载页、导出图片 alt、Tauri 窗口标题五处
// (外加语言包 9 条文案),改一次名要翻六个文件、漏一处就出现"半边新名半边旧名"。
// 这里定成常量,组件全部引用它;语言包无法 import,那 9 条文案按同一字符串手改,
// 由 src-tauri/tauri.conf.json 的 productName 与之保持一致(编译期无法交叉校验)。
//
// 注意:只改"给人看的名字"。以下标识一律不动,动了会伤数据或构建:
//   - identifier(com.rikkahub.pc):决定数据目录与安装登记,改了老用户数据"消失";
//   - externalBin 的 rikkahub-server:pc-server 编译产物的 sidecar 文件名;
//   - NSIS 脚本里的 RIKKAHUB_* 变量/函数名:安装器内部标识,非用户可见。
export const APP_DISPLAY_NAME = "内网专用AI工具";

/** 导出图片右下角的水印署名(留一个短英文标记,避免中文在图片上换行难看)。 */
export const APP_WATERMARK = "内网专用AI工具";
