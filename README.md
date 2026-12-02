# 手机浏览器 Provider

[简体中文](README.md) | [English](README.en.md)

通过 Mearl 调试 Android Chrome 和 iOS Safari 中已经打开的页面。页面在手机上运行，继续使用手机原有的登录态。调试结束后，断开接入会保留原来的浏览器和标签页。

已验证 iPhone USB 接入、JavaScript 操作和网页截图。Android 及 Wi-Fi 接入仍待真机验证。

## 安装和准备

使用 Mearl 3.3 或更新版本。安装公开发布的包时运行：

```sh
npx @mearl/setup provider install '@mearl/provider-mobile@https://github.com/mearlhq/provider-mobile/releases/download/v0.1.0-beta.1/mearl-provider-mobile-0.1.0-beta.1.tgz'
```

两种平台只需要安装各自的工具：

- **Android Chrome**：安装 [Android SDK Platform-Tools](https://developer.android.com/tools/releases/platform-tools)。用 USB 连接时，在手机上允许 USB 调试。Android 11 及以上可在同一 Wi-Fi 下开启「无线调试」，按手机显示的地址运行 `adb pair <地址:配对端口>`。若 ADB 未自动连接，使用无线调试首页显示的连接端口运行 `adb connect <地址:连接端口>`。在手机上打开 Chrome 页面。
- **iOS Safari**：按 [pymobiledevice3 安装说明](https://doronz88.github.io/pymobiledevice3/latest/installation/) 安装 `pymobiledevice3`，使用支持 `webinspector cdp` 的版本。通过 USB 信任电脑，开启「设置 → App → Safari → 高级 → Web 检查器」，再打开 Safari 页面。使用 Wi-Fi 时，先用 USB [启用网络连接](https://webkit.org/blog/15865/webkit-features-in-safari-18-0/#web-inspector)。设备必须出现在 `pymobiledevice3 usbmux list --network --simple` 中。

如果 GUI 启动的 Mearl 找不到工具，可在宿主环境里用 `MEARL_ANDROID_ADB` 或 `MEARL_IOS_PYMOBILEDEVICE3` 指定可执行文件的绝对路径。

## 浏览器管理器

打开「浏览器管理器 → 新增 → 手机浏览器」，选择 Android Chrome 或 iOS Safari。只有一台可接入设备时会自动选中。设备列表标注连接方式，并提示尚未授权的 Android 设备。完成调试后，从对应实例的菜单选择「断开接入」。

## CLI 和 Agent

首先列出设备。命令可在没有浏览器扩展的情况下使用，输出 JSON。省略 `--platform` 可同时检查两端。

```sh
mearl-mobile devices --platform android
mearl browser_manage --local --payload '{"operation":"attach","provider":"mobile","providerOptions":{"platform":"android","deviceId":"<id from devices>"}}'
mearl tab_list --browser '<browserId from attach>'
mearl page_eval --browser '<browserId from attach>' --payload '{"tabId":12345,"expression":"document.title"}'
mearl browser_manage --browser '<browserId from attach>' --payload '{"operation":"detach"}'
```

使用 `devices[].id` 和 `tab_list` 返回的 `tabId`。iPhone 使用 `platform: "ios"`。当所选平台恰好有一台可接入设备时，CLI 可以省略 `deviceId`。需要了解目标能力时，运行 `mearl get_capabilities --browser '<browserId>'`。

只用 Mearl CLI 时，也可以查询和 GUI 共用的设备列表：

```sh
mearl browser_list --local --payload '{"provider":"mobile","launchForm":{"variant":"android","values":{}}}'
```

设备 ID 位于 `discovery.launchForm.inputSchema.properties.deviceId.options[].value`。

两端提供标签页列表、JavaScript 求值、浏览器截图以及 Console 和 Network 诊断。Android Chrome 还提供页面快照和页面交互。iOS 可通过 `page_eval` 读取 DOM。开启采集后在手机上重现问题，再查看日志和请求。

## 从源码安装

在本仓库根目录运行以下命令。平台工具按上面的说明安装。

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm build
pnpm pack
npx @mearl/setup provider install '@mearl/provider-mobile@file:/absolute/path/to/mearl-provider-mobile-<version>.tgz'
```
