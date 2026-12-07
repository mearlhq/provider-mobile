# 手机浏览器 Provider

[简体中文](README.md) | [English](README.en.md)

通过 Mearl 启动和调试 Android Chrome、iOS Safari。页面在手机上运行，继续使用手机原有的登录态。调试结束后，断开接入会保留原来的浏览器和标签页。

已在 iPhone 真机通过 USB 验证接入、常规页面动作、新建和关闭调试标签、Cookie、Mock、iframe 与 Shadow DOM 快照及网页附件选择。Android WebView 和文件传输有模拟测试，Android 真机及两端 Wi-Fi 接入仍待验证。

## 安装和准备

使用 Mearl 3.3 或更新版本。从 npm 安装：

```sh
npx @mearl/setup provider install @mearl/provider-mobile
```

两种平台只需要安装各自的工具：

- **Android Chrome**：安装 [Android SDK Platform-Tools](https://developer.android.com/tools/releases/platform-tools)。用 USB 连接时，在手机上允许 USB 调试。Android 11 及以上可在同一 Wi-Fi 下开启「无线调试」，按手机显示的地址运行 `adb pair <地址:配对端口>`。若 ADB 未自动连接，使用无线调试首页显示的连接端口运行 `adb connect <地址:连接端口>`。
- **iOS Safari / App WebView**：USB 连接时，在 iPhone 上信任电脑，开启「设置 → App → Safari → 高级 → Web 检查器」，并保持手机解锁。App WebView 需要由 App 开放检查。macOS 使用系统的 usbmuxd，Linux 需要已运行的 usbmuxd。Wi-Fi 需要先用 USB [启用网络连接](https://webkit.org/blog/15865/webkit-features-in-safari-18-0/#web-inspector)，并由本机 usbmuxd 报告该设备。

Android 工具安装在其他位置时，用 `MEARL_ANDROID_ADB` 指定可执行文件的绝对路径。

## 浏览器管理器

打开「浏览器管理器 → 新增 → 手机浏览器」，选择 Android Chrome、iOS Safari 或对应系统的 App WebView。只有一台可接入设备时会自动选中。设备列表标注连接方式，并提示尚未授权的 Android 设备。接入 App WebView 前，在手机上打开目标网页。完成调试后，从对应实例的菜单选择「断开接入」。

## CLI 和 Agent

`mearl mobile --help` 显示 Provider 帮助。Agent 通过 `browser_list` 查询和 GUI 共用的设备列表，再用标准的 `browser_manage launch` 启动浏览器并取得 `browserId`。Provider 负责调用底层工具，整个流程可以在没有浏览器扩展的情况下运行。

```sh
mearl browser_list --local --payload '{"provider":"mobile","launchForm":{"variant":"ios","values":{}}}'
mearl browser_manage --local --payload '{"operation":"launch","provider":"mobile","providerOptions":{"platform":"ios","deviceId":"<deviceId>"}}'
mearl tab_list --browser '<browserId>'
mearl page_navigate --browser '<browserId>' --payload '{"tabId":12345,"url":"https://example.com/"}'
mearl page_navigate --browser '<browserId>' --payload '{"tabId":12345,"history":"back"}'
mearl page_snapshot --browser '<browserId>' --payload '{"tabId":12345,"mode":"interactive"}'
mearl browser_manage --browser '<browserId>' --payload '{"operation":"detach"}'
```

从 `discovery.launchForm.inputSchema.properties.deviceId.options` 选择未禁用的设备，把 `value` 作为 `deviceId`。发现结果包含 `discovery.openOperation` 时，把它作为 `browser_manage` 的 `operation`。Android 设备的 `variant` 和 `platform` 都填 `android`。当所选平台恰好有一台可接入设备时，可以省略 `deviceId`。使用 `tab_list` 返回的 `tabId` 操作页面，用 `mearl get_capabilities --browser '<browserId>'` 查看可用能力。

接入 Android App WebView 时，查询 `android-webview` 启动表单，并在 `launchForm.values` 中填入选定的 `deviceId`。从 `inputSchema.properties.webview.options` 取得网页端点，再在 `providerOptions` 中传入 `platform: "android"`、`deviceId` 和 `webview`。App 必须开启 WebView 调试。`tab_list` 会显示找到的 App 归属。

接入已经打开的 iOS App 网页时，选择 `ios-webview` 启动表单，或通过 `providerOptions` 传入 `platform: "ios"` 和 `attachExisting: true`，以保留 App 的前台状态。

如果 `tab_list` 为空，请在手机浏览器中先打开一个网页，再重新查询。Safari 的空列表会返回 `hint`，提示解锁 iPhone、开启 Web 检查器并打开网页。普通 Safari 网页调试只需开启 Web 检查器并信任电脑，开发者模式可保持关闭。

## 调试能力

两端都支持导航、页面快照、点击、拖拽、按键、输入、滚动、等待、JavaScript 求值和网页截图。用 `page_frames` 枚举 iframe，用 `page_inspect` 查看 CSS 选择器或快照 `@eN` 对应元素的布局和样式。用 `run_actions` 顺序执行当前浏览器支持的步骤，可以直接调用或带上 Mearl 控制会话。批次在第一条失败的步骤停止。

`get_logs`、`get_requests` 和 `get_events` 分别查询控制台、网络请求和 Mearl 已识别的埋点事件。开启采集后在手机上重现问题，再查询记录。

### Android Chrome

- `tab_open` 和 `tab_close` 可以新建、复用和关闭 Chrome 标签页。Chrome 可能会把新标签页切到前台。
- 支持 `page_hover`、`page_drag` 和浏览器原生 JavaScript 弹窗。弹窗打开时，通过 `page_snapshot` 取得 `dialog.id`，再用 `page_press` 的 `dialogId` 配合 Enter 或 Escape 处理。
- 支持 Cookie 读写、响应 Mock、请求头规则和页面时区覆盖。请求规则使用 CDP 的 `modifyHeaders`；`send_request` 由 Mearl 宿主发起，可以复用手机 Chrome 的 Cookie。
- `page_upload` 会通过 ADB 暂存附件并选择文件输入框。设备在断开 Mearl 接入时仍可访问的话，Provider 会尝试清理暂存目录。`page_download` 需要 Chrome 返回共享存储中的下载路径，Mobile Provider 会拉回文件，保留手机上的下载原件。

### iOS Safari

Safari 页面和 App 开放的 WebView 可通过 Web Inspector 接入。`tab_open` 需要已有的普通 Safari 网页作为来源，新标签会在前台打开。`tab_close` 可关闭本次连接通过 `tab_open` 创建的标签。第一张可调试网页需要在手机上打开。

如果新标签在首次被 Web Inspector 列出前已重定向，`tab_open` 可能超时。此时先用 `tab_list` 检查是否已打开。未确认归属的标签需要在手机上关闭。

支持 Cookie 读写、宿主发请求、响应 Mock 和 CDP 请求头规则。用 `tabId` 指定 Safari 或 App 的 Cookie 存储。`page_upload` 可向网页的文件输入框选择附件，每批最多 32 MiB。

调试连接期间，Provider 会尽量阻止 iPhone 因空闲进入系统休眠，断开后停止续期。自动锁屏仍由系统管理，锁屏后请解锁手机再继续调试。

- `page_snapshot` 从 DOM 推断文本和角色，包含开放的 Shadow DOM，`full` 和 `dom` 模式也包含可访问的 iframe。使用 `@eN` 时会回到元素所属的文档。页面重建元素后需重取快照。Safari 快照不提供 WebMCP 目录。
- `page_click` 支持 CSS、文本、`@eN` 和视口坐标。Web Inspector 的输入由页面脚本合成，所以支持 `clickMode: "auto"` 或 `"dom"`，无法发送需要 `isTrusted` 的鼠标或触摸事件。
- `page_drag` 支持 CSS、`@eN` 和视口坐标。`auto` 和 `dom` 模式发送合成触摸与指针事件。依赖可信手势或浏览器原生拖放的页面仍需要在手机上操作。
- `page_press` 的 `auto` 和 `dom` 模式发送页面键盘事件。需要可信键盘事件或操作原生弹窗时，请在手机上完成。
- `page_hover` 发送合成的鼠标事件。Safari 的原生指针状态及 CSS `:hover` 仍由浏览器管理。
- `page_navigate` 支持 URL、刷新及 `history: "back" | "forward"`。Safari 能读取相邻历史项时会校验目标项，其余情况调用页面的 History API，并在观察到实际跳转后返回 URL 和标题。如果无法确认，请先查看当前页，再决定是否重试。

标签页录制在两端均未接入，Safari 也没有接入系统下载回传和时区覆盖。通过 `get_capabilities` 查询当前连接公开的 action。

### iOS 原生界面

在 macOS 上用 USB 接入已信任本机的 iOS 27 或更新版本设备。原生控制需要开发者模式和兼容的开发者镜像。开关关闭时，Provider 会先尝试显示它，再提示到「设置 → 隐私与安全性 → 开发者模式」打开，并在重启后确认。

```sh
mearl browser_manage --local --payload '{"operation":"launch","provider":"mobile","providerOptions":{"platform":"ios","nativeApp":true}}'
mearl tab_list --browser '<browserId>'
mearl page_snapshot --browser '<browserId>' --payload '{"tabId":1}'
mearl page_screenshot --browser '<browserId>' --payload '{"tabId":1}' --output screen.png
```

`page_snapshot` 读取 iPhone 的无障碍树。竖屏时，可用 `page_click` 点击当前快照中带 `@eN` 的控件，也可按视口坐标点击、拖动或滚动。取过截图后，坐标输入沿用当前截图的像素尺寸。可用 `page_type` 和 `selector: ":focus"` 向已聚焦的输入框输入。指定 `appId` 可启动并接入原生 App，传入 `attachExisting: true` 可接入已在前台的指定 App。`detach` 保留 App。由 Provider 启动的 App 实例可用 `close` 退出。

如需启动 App 后继续控制当前设备屏幕，同时传入 `nativeMode: "screen"` 和 `appId`。此模式由 CoreDevice 打开指定 App，控制范围是设备屏幕。用 `detach` 断开连接。

`page_type` 临时使用系统剪贴板，并通过无障碍树确认输入。若 App 隐藏或改写输入，Mearl 可能提示结果无法确认。此时先检查界面，再决定是否重试。

## 从源码安装

在本仓库根目录运行以下命令。平台工具按上面的说明安装。

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm build
pnpm pack
npx @mearl/setup provider install '@mearl/provider-mobile@file:/absolute/path/to/mearl-provider-mobile-<version>.tgz'
```

## 致谢

感谢 [pymobiledevice3](https://github.com/doronz88/pymobiledevice3) 和 [iphone-cli](https://github.com/HyunSeob/iphone-cli) 为 iOS 设备通信、网页调试和原生操作提供实现参考。
