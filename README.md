<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://img.alicdn.com/imgextra/i2/O1CN015ikiIKuEsCL2R3g7_!!6000000005216-49-tps-1200-471.webp" />
  <img src="https://img.alicdn.com/imgextra/i3/O1CN01SgEpgZAO8jB2R3g7_!!6000000006918-49-tps-1200-471.webp" width="460" alt="Mearl Mobile Provider" />
</picture>

<h1>Mearl Mobile Provider</h1>

<p><strong>让 AI Agent 直接操作和调试 Android / iOS / HarmonyOS 真机与模拟器。</strong></p>

<p>
  <a href="https://github.com/mearlhq/mearl"><img src="https://img.shields.io/github/stars/mearlhq/mearl?style=social&label=Mearl" alt="Mearl GitHub Stars" /></a>
  <a href="https://www.npmjs.com/package/@mearl/provider-mobile"><img src="https://img.shields.io/npm/v/@mearl/provider-mobile?color=2563eb" alt="npm version" /></a>
  <a href="https://www.npmjs.com/package/@mearl/provider-mobile"><img src="https://img.shields.io/npm/dm/@mearl/provider-mobile?color=2563eb" alt="npm downloads" /></a>
  <a href="https://github.com/mearlhq/provider-mobile/actions/workflows/ci.yml"><img src="https://github.com/mearlhq/provider-mobile/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/mearlhq/provider-mobile?color=64748b" alt="Apache-2.0 License" /></a>
</p>

<p>
  <b>简体中文</b> ·
  <a href="README.en.md">English</a> ·
  <a href="https://github.com/mearlhq/mearl">Mearl 主仓</a> ·
  <a href="https://mearlhq.github.io/mearl/installation.html">安装指南</a>
</p>

</div>

[Mearl](https://github.com/mearlhq/mearl) 官方手机 Provider：

- **开箱即用，手机端免装软件**：不用在手机安装辅助 App、WDA 或浏览器扩展；网页沿用原有登录态，`detach` 后原 App 和标签页保持不变。
- **USB 与 Wi-Fi 即连**：iPhone 首次插线后即可拔线在同局域网无线调试；Android 支持 USB 与内置 Wi-Fi 直连，开好无线调试就能连上。
- **原生、网页与实时画面统一**：一套 Mearl 命令覆盖 Android / iOS 原生界面、Safari / Chrome 和 App WebView，并可在 Codex / Antigravity 或浏览器中直接查看实时画面。

## 快速开始

### 1. 安装

需要已安装 [Mearl](https://github.com/mearlhq/mearl) ≥ 3.5.0：

```sh
npx @mearl/setup provider install @mearl/provider-mobile
```

### 2. 交给你的 Agent

连上手机（USB 或同局域网 Wi-Fi），直接在 **Claude Code、Codex、Antigravity、WorkBuddy** 等 Agent 中提问即可。Agent 会通过 `mearl mobile --help` 自动发现设备并提示缺失的权限或设置，不用手记命令参数：

- 「用 Mearl 看看我连上的手机，在 Safari 当前页抓一下刷新后的报错请求。」
- 「用 Mearl 在手机上打开设置页并截一张图。」
- 「打开手机的实时预览画面，让我边看边点按操作。」
- 「把移动端这个列表接口临时 Mock 成空数组，帮我验证空态展示。」

在 **Codex / Antigravity** 中可直接让 Agent 唤起嵌入式实时画面（支持预览、截屏以及原生界面的点按、拖动与返回）；也可在 **Mearl 浏览器管理器 → 新增 → Mobile** 点选设备，复制本地地址在浏览器中查看实时画面。

## 平台能力总览

| 目标 | 接入方式 | 核心能力 |
| --- | --- | --- |
| Android Chrome / WebView | USB / Wi-Fi + CDP | 标签管理、快照与交互、截图、日志/请求/埋点、Cookie、宿主请求、Mock、请求头规则、时区、上传/下载 |
| iOS Safari / WebView | USB / Wi-Fi / 模拟器 Web Inspector | 快照与交互（含 USB / Wi-Fi 可信触摸/键盘）、截图、日志/请求/埋点、Cookie、宿主请求、Mock、请求头规则、时区、上传/下载 |
| Android 原生界面 | USB / Wi-Fi | 无障碍树 + 宿主 OCR `@eN` 与坐标交互（单击/双击/长按）、纵向/横向滚动、输入（含 ADBKeyboard 中文输入）、按键、等待、截图、`logcat` 日志、带链接启动 App |
| iOS 原生界面 | USB / Wi-Fi（iOS 27+） / macOS 模拟器 XCTest | 无障碍树 + 宿主 OCR `@eN` 与坐标交互（单击/双击/长按）、纵向/横向滚动、输入、按键、等待、截图、`syslog` 日志、带链接启动 App |
| HarmonyOS 原生界面 | USB / TCP（HDC） | 无障碍树 + 宿主 OCR `@eN` 与坐标交互（单击/双击/长按）、纵向/横向滚动、UTF-8/中文输入、按键、等待、截图、`hilog` 日志、带链接启动 App、实时预览 |

各平台动作边界、上传下载环境变量、带链接启动与目标切换细节见 [平台能力与边界](https://github.com/mearlhq/provider-mobile/blob/main/docs/platforms.md)。

## 进阶说明

<details>
<summary>按平台首次连接说明（Android / iOS 真机 / iOS 模拟器）</summary>

- **Android**：
  - **无线连接**：在手机开启无线调试或 TCP 端口后，直接将 `<IP:端口>`（如 `192.168.1.20:5555`）传给 `deviceId` 或配置 `MEARL_ANDROID_WIFI_DEVICES`，走内置纯 Node.js 连接（不受 macOS 本地网络权限拦截，也兼容 `adb pair` / `adb connect`）。
  - **USB 连接**：开启 USB 调试并安装 [Android SDK Platform-Tools](https://developer.android.com/tools/releases/platform-tools)（自定义路径通过 `MEARL_ANDROID_ADB` 指定）。
- **iOS 真机**：首次在 Mac 上 USB 连接信任电脑、保持解锁，并开启「设置 → App → Safari → 高级 → Web 检查器」（首次 USB 接入时会自动开启 `EnableWifiConnections`）。拔线后在同局域网可无线调试网页与 iOS 27+ 原生界面；若企业网拦截 mDNS，或在 Linux / Windows / 无影云桌面等无 `usbmuxd` 环境下无线直连，将已配对 Mac 上的 `/var/db/lockdown/<UDID>.plist` 复制到目标机器的 `~/.mearl/ios-lockdown/<UDID>.plist`（`chmod 600`，可用 `MEARL_IOS_PAIRING_DIR` 覆盖），再传 `<UDID>@<IP>`（或 `<IP>`）给 `deviceId` 或配置 `MEARL_IOS_WIFI_DEVICES`。原生控制需 iOS 27+ 真机与开发者模式。
- **iOS 模拟器（macOS）**：完成 Xcode 首次设置并安装 iOS Simulator runtime，设备列表中标注为 `Simulator`。`launch` 可冷启动模拟器（CLI 预留 `--timeout 120`）；原生界面与可信输入使用 Xcode XCTest（需 iOS 17+ 模拟器，首次自动构建 Runner 并缓存于 `~/Library/Caches/mearl/ios-simulator`，预留 `--timeout 90`）。

</details>

<details>
<summary>手动 CLI 调用示例与从源码安装</summary>

运行 `mearl mobile --help` 查看完整帮助；仅一台可用设备时可省略 `deviceId`，可用 `mearl get_capabilities --browser '<browserId>'` 查看当前目标支持的能力：

```sh
mearl browser_list --local --payload '{"provider":"mobile","launchForm":{"variant":"ios","values":{}}}'
mearl browser_manage --local --payload '{"operation":"launch","provider":"mobile","providerOptions":{"platform":"ios","deviceId":"<deviceId>"}}'
mearl tab_list --browser '<browserId>'
mearl page_navigate --browser '<browserId>' --payload '{"tabId":12345,"url":"https://example.com/"}'
mearl page_snapshot --browser '<browserId>' --payload '{"tabId":12345,"mode":"interactive"}'
mearl browser_manage --browser '<browserId>' --payload '{"operation":"detach"}'
```

从源码构建安装：

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm build
pnpm pack
npx @mearl/setup provider install '@mearl/provider-mobile@file:/absolute/path/to/mearl-provider-mobile-<version>.tgz'
```

如需手动为 Codex / Antigravity 注册嵌入式实时画面插件（`mobile_screen` MCP App），可运行 `mearl-mobile-screen-mcp install`。

</details>

<details>
<summary>实机验证状态</summary>

已在 iPhone 真机（USB 与 Wi-Fi）验证接入、Web Inspector、原生界面（iOS 27.3 截图、无障碍树、触摸授权）、页面交互、标签开关、Cookie、Mock、iframe/Shadow DOM 快照及文件上传；已在 Android 16（USB 与内置 Wi-Fi 直连）及 Android 12（TCP ADB）验证原生界面，并在 Android 12（TCP ADB）验证 Android Chromium 调试与 App WebView。Android Chrome 网页下载仍待实机验证。

</details>

## 致谢

感谢 [pymobiledevice3](https://github.com/doronz88/pymobiledevice3) 和 [iphone-cli](https://github.com/HyunSeob/iphone-cli) 为 iOS 设备通信、网页调试和原生操作提供实现参考，[Pinky](https://github.com/DIYgod/pinky/blob/fc9b5e6ea400/internal/driver/ios/apps.go#L631-L657) 为 CoreDevice 的 URL 参数提供参考，[DeveloperDiskImage](https://github.com/doronz88/DeveloperDiskImage) 提供 Apple 开发者镜像的下载镜像，[inspect-webkit](https://github.com/EvanBacon/inspect-webkit) 提供模拟器 Web Inspector 传输参考，以及 [Appium WebDriverAgent](https://github.com/appium/appium-ios/tree/main/packages/webdriveragent) 提供 XCTest 多屏幕手势参考。

源码采用 [Apache-2.0](LICENSE) 许可证。
