# 手机 Provider

[![Mearl GitHub Stars](https://img.shields.io/github/stars/mearlhq/mearl?style=social&label=Mearl)](https://github.com/mearlhq/mearl)
[![npm](https://img.shields.io/npm/v/@mearl/provider-mobile?color=2563eb)](https://www.npmjs.com/package/@mearl/provider-mobile)
[![npm downloads](https://img.shields.io/npm/dm/@mearl/provider-mobile?color=2563eb)](https://www.npmjs.com/package/@mearl/provider-mobile)
[![CI](https://github.com/mearlhq/provider-mobile/actions/workflows/ci.yml/badge.svg)](https://github.com/mearlhq/provider-mobile/actions/workflows/ci.yml)
[![License](https://img.shields.io/github/license/mearlhq/provider-mobile?color=64748b)](LICENSE)

[简体中文](README.md) · [English](README.en.md) · [Mearl 主仓](https://github.com/mearlhq/mearl) · [安装指南](https://mearlhq.github.io/mearl/installation.html)

[Mearl](https://github.com/mearlhq/mearl) 官方手机 Provider，用于控制 Android 和 iOS 原生 App，并调试 Android Chrome、iOS Safari 及可调试的 App WebView。网页沿用手机原有登录态，`detach` 会保留原 App、浏览器和标签页。

> **实机验证状态**：已在 iPhone 真机（USB 与 Wi-Fi）验证接入、Web Inspector、原生界面（iOS 27.3 截图、无障碍树、触摸授权）、页面交互、标签开关、Cookie、Mock、iframe/Shadow DOM 快照及文件上传；已在 Android 16（USB 与零 adb 纯 Node.js Wi-Fi 直连）及 Android 12（TCP ADB）验证原生界面，并在 Android 12（TCP ADB）验证 Android Chromium 调试与 App WebView。Android Chrome 网页下载仍待实机验证。

## 安装与准备

需要 **Mearl ≥ 3.5.0**。从 npm 安装：

```sh
npx @mearl/setup provider install @mearl/provider-mobile
```

按平台准备工具：

- **Android**：USB 连接需安装 [Android SDK Platform-Tools](https://developer.android.com/tools/releases/platform-tools)（自定义路径可通过 `MEARL_ANDROID_ADB` 指定）并允许 USB 调试。无线调试支持两种方式：① 直接在 `deviceId` 传入 `<IP:端口>`（如 `192.168.1.20:5555`）或配置 `MEARL_ANDROID_WIFI_DEVICES`，走内置纯 Node.js ADB-over-TCP，**无需安装外部 `adb`** 且不受 macOS `adb` 本地网络权限拦截；② 传统 `adb pair <地址:配对端口>` / `adb connect <地址:连接端口>`。
- **iOS 真机**：USB 连接后信任电脑、保持解锁，并开启「设置 → App → Safari → 高级 → Web 检查器」（macOS 使用系统 usbmuxd，Linux 需运行 usbmuxd）。首次通过 USB 接入 Mearl 时会自动开启无线网络连接（`EnableWifiConnections`），之后拔线即可在同局域网下使用 Wi-Fi 调试网页与 iOS 27+ 原生界面；若企业网拦截 mDNS 广播，可直接把 iPhone IP 传给 `deviceId` 或配置 `MEARL_IOS_WIFI_DEVICES`。原生控制需 iOS 27+ 真机与开发者模式。
- **iOS 模拟器（macOS）**：完成 Xcode 首次设置并安装 iOS Simulator runtime，设备列表中标注为 `Simulator`。`launch` 可冷启动模拟器（CLI 预留 `--timeout 120`）；原生界面与可信输入使用 Xcode XCTest（需 iOS 17+ 模拟器，首次自动构建 Runner 并缓存在 `~/Library/Caches/mearl/ios-simulator`，预留 `--timeout 90`）。同一模拟器上的原生与网页接入共用测试进程，断开最后一个接入时退出。

## 使用

- **浏览器管理器**：打开「浏览器管理器 → 新增 → Mobile」，选择 Android Chrome、iOS Safari、App WebView 或原生界面（仅一台设备就绪时自动选中）；点击实例卡片上的「复制浏览器访问地址」按钮可按需获取本地实时画面链接并在浏览器中打开，结束后选择「断开接入」。
- **Codex / Antigravity 嵌入式实时画面（MCP App）**：内置轻量 MCP App 服务（仅暴露 1 个模型可见工具 `mobile_screen` 及 2 个界面专用工具），原生目标支持直接点按、拖动、滚轮滑动、Home/Back 与截图复制，网页目标支持实时预览、刷新与截图复制：

```sh
mearl-mobile-screen-mcp install           # 同时注册到 Antigravity 与 Codex
mearl-mobile-screen-mcp install codex     # 仅注册 Codex
mearl-mobile-screen-mcp install antigravity # 仅安装 Antigravity 插件
```

- **CLI 与 Agent**：运行 `mearl mobile --help` 查看帮助，通过 `browser_list` 发现设备（Android 将 `variant`/`platform` 设为 `android`；App WebView 使用 `android-webview` / `ios-webview`；原生界面传 `nativeApp: true`），再用 `browser_manage` 获取 `browserId`（全程无需浏览器扩展）：

```sh
mearl browser_list --local --payload '{"provider":"mobile","launchForm":{"variant":"ios","values":{}}}'
mearl browser_manage --local --payload '{"operation":"launch","provider":"mobile","providerOptions":{"platform":"ios","deviceId":"<deviceId>"}}'
mearl tab_list --browser '<browserId>'
mearl page_navigate --browser '<browserId>' --payload '{"tabId":12345,"url":"https://example.com/"}'
mearl page_snapshot --browser '<browserId>' --payload '{"tabId":12345,"mode":"interactive"}'
mearl browser_manage --browser '<browserId>' --payload '{"operation":"detach"}'
```

仅一台可用设备时可省略 `deviceId`；如发现结果含 `discovery.openOperation`，将其作为 `browser_manage` 的 `operation`。`tab_list` 为空时先在手机浏览器打开网页再重试；可用 `mearl get_capabilities --browser '<browserId>'` 查看目标支持的能力。

## 平台能力总览

| 目标 | 接入方式 | 核心能力 |
| --- | --- | --- |
| Android Chrome / WebView | USB / 无线 ADB + CDP | 标签管理、快照与交互、截图、日志/请求/埋点、Cookie、宿主请求、Mock、请求头规则、时区、上传/下载 |
| iOS Safari / WebView | USB / Wi-Fi / 模拟器 Web Inspector | 快照与交互（含 Mac USB / Wi-Fi 可信触摸/键盘）、截图、日志/请求/埋点、Cookie、宿主请求、Mock、请求头规则、时区、上传/下载 |
| Android 原生界面 | USB / 无线 ADB（无辅助 APK） | 无障碍树 `@eN` 与坐标交互、滚动、输入、按键、等待、截图、带链接启动 App |
| iOS 原生界面 | Mac USB / Wi-Fi（iOS 27+） / 模拟器 XCTest | 无障碍树 `@eN` 与坐标交互、滚动、输入、按键、等待、截图、带链接启动 App |

各平台动作边界、上传下载环境变量（如 `MEARL_IOS_SAFARI_DOWNLOAD_DIRECTORY` / `MEARL_IOS_SAFARI_DOWNLOAD_PICKER`）、原生命令示例及目标切换细节见 [平台能力与边界](https://github.com/mearlhq/provider-mobile/blob/main/docs/platforms.md)。

## 从源码安装

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm build
pnpm pack
npx @mearl/setup provider install '@mearl/provider-mobile@file:/absolute/path/to/mearl-provider-mobile-<version>.tgz'
```

## 致谢

感谢 [pymobiledevice3](https://github.com/doronz88/pymobiledevice3) 和 [iphone-cli](https://github.com/HyunSeob/iphone-cli) 为 iOS 设备通信、网页调试和原生操作提供实现参考，[Pinky](https://github.com/DIYgod/pinky/blob/fc9b5e6ea400/internal/driver/ios/apps.go#L631-L657) 为 CoreDevice 的 URL 参数提供参考，[DeveloperDiskImage](https://github.com/doronz88/DeveloperDiskImage) 提供 Apple 开发者镜像的下载镜像，[inspect-webkit](https://github.com/EvanBacon/inspect-webkit) 提供模拟器 Web Inspector 传输参考，以及 [Appium WebDriverAgent](https://github.com/appium/appium-ios/tree/main/packages/webdriveragent) 提供 XCTest 多屏幕手势参考。

源码采用 [Apache-2.0](LICENSE) 许可证。
