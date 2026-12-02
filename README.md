# 手机浏览器 Provider

[简体中文](README.md) | [English](README.en.md)

通过 Mearl 调试 Android Chrome 和 iOS Safari 中已经打开的页面。页面在手机上运行，继续使用手机原有的登录态。调试结束后，断开接入会保留原来的浏览器和标签页。

已在 iPhone 真机通过 USB 验证接入、JavaScript 求值、网页截图、导航与刷新、同源历史前进后退、快照、点击、输入、滚动和等待。Android 及 Wi-Fi 接入仍待真机验证。

## 安装和准备

使用 Mearl 3.3 或更新版本。从 npm 安装：

```sh
npx @mearl/setup provider install @mearl/provider-mobile
```

两种平台只需要安装各自的工具：

- **Android Chrome**：安装 [Android SDK Platform-Tools](https://developer.android.com/tools/releases/platform-tools)。用 USB 连接时，在手机上允许 USB 调试。Android 11 及以上可在同一 Wi-Fi 下开启「无线调试」，按手机显示的地址运行 `adb pair <地址:配对端口>`。若 ADB 未自动连接，使用无线调试首页显示的连接端口运行 `adb connect <地址:连接端口>`。在手机上打开 Chrome 页面。
- **iOS Safari**：按 [pymobiledevice3 安装说明](https://doronz88.github.io/pymobiledevice3/latest/installation/) 安装 `pymobiledevice3`，使用支持 `webinspector cdp` 的版本。通过 USB 信任电脑，开启「设置 → App → Safari → 高级 → Web 检查器」，再打开 Safari 页面。使用 Wi-Fi 时，先用 USB [启用网络连接](https://webkit.org/blog/15865/webkit-features-in-safari-18-0/#web-inspector)，再通过 Mearl 设备列表检查连接方式。

如果 GUI 启动的 Mearl 找不到工具，可在宿主环境里用 `MEARL_ANDROID_ADB` 或 `MEARL_IOS_PYMOBILEDEVICE3` 指定可执行文件的绝对路径。

## 浏览器管理器

打开「浏览器管理器 → 新增 → 手机浏览器」，选择 Android Chrome 或 iOS Safari。只有一台可接入设备时会自动选中。设备列表标注连接方式，并提示尚未授权的 Android 设备。完成调试后，从对应实例的菜单选择「断开接入」。

## CLI 和 Agent

`mearl mobile --help` 显示 Provider 帮助。Agent 通过 `browser_list` 查询和 GUI 共用的设备列表，再通过 Mearl action 接入和操作页面。Provider 负责调用底层工具，整个流程可以在没有浏览器扩展的情况下运行。

```sh
mearl browser_list --local --payload '{"provider":"mobile","launchForm":{"variant":"android","values":{}}}'
mearl browser_manage --local --payload '{"operation":"attach","provider":"mobile","providerOptions":{"platform":"android","deviceId":"<id from devices>"}}'
mearl tab_list --browser '<browserId from attach>'
mearl page_navigate --browser '<browserId from attach>' --payload '{"tabId":12345,"url":"https://example.com/"}'
mearl page_snapshot --browser '<browserId from attach>' --payload '{"tabId":12345,"mode":"interactive"}'
mearl browser_manage --browser '<browserId from attach>' --payload '{"operation":"detach"}'
```

从 `discovery.launchForm.inputSchema.properties.deviceId.options` 选择未禁用的设备，把 `value` 作为 `deviceId`。iPhone 的 `variant` 和 `platform` 都填 `ios`。当所选平台恰好有一台可接入设备时，可以省略 `deviceId`。使用 `tab_list` 返回的 `tabId` 操作页面，用 `mearl get_capabilities --browser '<browserId>'` 查看可用能力。

iPhone 已接入而 `tab_list` 为空时，请解锁手机、确认 Web 检查器已开启，并把 Safari 网页留在前台，然后重新查询。

两端提供标签页列表、导航、页面快照、点击、输入、滚动、等待、JavaScript 求值、网页截图以及 Console 和 Network 诊断。开启采集后在手机上重现问题，再查看日志和请求。

Safari 的兼容范围如下。

- `page_snapshot` 从顶层文档的普通 DOM 推断文本和角色，返回 `source: "dom"`。CDP 桥缺少原生无障碍树和完整 DOM 快照接口，当前遍历范围省略 iframe 和 Shadow DOM。`includeWebMcp` 依赖 WebMCP 目录采集，Safari 快照路径未接入该能力。快照的 `@eN` 可用于点击、输入、滚动和 `rootRef`，页面重建元素后需重取快照。
- `page_click` 支持 CSS、文本、`@eN` 和视口坐标。Web Inspector 的输入由页面脚本合成，所以支持 `clickMode: "auto"` 或 `"dom"`，无法发送需要 `isTrusted` 的鼠标或触摸事件。
- `page_navigate` 支持 URL 和刷新。历史前进后退需要 Safari 26.2 或更新版本的 Navigation API，且目标必须是相邻的同源历史项。CDP 桥只返回当前历史项，Navigation API 也隐藏跨站历史，因此旧版本和跨站历史需要在 Safari 中操作。

## 从源码安装

在本仓库根目录运行以下命令。平台工具按上面的说明安装。

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm build
pnpm pack
npx @mearl/setup provider install '@mearl/provider-mobile@file:/absolute/path/to/mearl-provider-mobile-<version>.tgz'
```
