# 手机 Provider

[简体中文](README.md) | [English](README.en.md)

通过 Mearl 控制 Android 和 iOS 原生 App，并调试 Android Chrome、iOS Safari 及可调试的 App WebView。网页继续使用手机原有的登录态。调试结束后，断开接入会保留原来的 App、浏览器和标签页。

已在 iPhone 真机通过 USB 验证接入、常规页面动作、新建和关闭调试标签、Cookie、Mock、iframe 与 Shadow DOM 快照及网页附件选择；已在 Android 12 设备通过 TCP ADB 验证 Android 原生界面、Android Chromium 网页调试（标签开关、快照、交互、截图、日志、请求、Cookie、宿主请求、请求头规则、Mock、时区与附件上传）及 Android App WebView。Android Chrome 网页下载、USB 物理连接与 iOS Wi-Fi 接入仍待实机验证。

## 安装和准备

需要 Mearl 3.5.0 或更新版本。从 npm 安装：

```sh
npx @mearl/setup provider install @mearl/provider-mobile
```

两种平台只需要安装各自的工具：

- **Android Chrome**：安装 [Android SDK Platform-Tools](https://developer.android.com/tools/releases/platform-tools)。用 USB 连接时，在手机上允许 USB 调试。Android 11 及以上可在同一 Wi-Fi 下开启「无线调试」，按手机显示的地址运行 `adb pair <地址:配对端口>`。若 ADB 未自动连接，使用无线调试首页显示的连接端口运行 `adb connect <地址:连接端口>`。
- **iOS Safari / App WebView**：USB 连接时，在 iPhone 上信任电脑，开启「设置 → App → Safari → 高级 → Web 检查器」，并保持手机解锁。App WebView 需要由 App 开放检查。macOS 使用系统的 usbmuxd，Linux 需要已运行的 usbmuxd。Wi-Fi 需要先用 USB [启用网络连接](https://webkit.org/blog/15865/webkit-features-in-safari-18-0/#web-inspector)，并由本机 usbmuxd 报告该设备。

Android 工具安装在其他位置时，用 `MEARL_ANDROID_ADB` 指定可执行文件的绝对路径。

### iOS 模拟器

在 Mac 上完成 Xcode 的首次启动设置，并安装 iOS Simulator runtime。Mobile Provider 会在原有的 iOS 设备列表中标注 `Simulator`。`launch` 可以先启动已关机的模拟器，CLI 可为冷启动预留 `--timeout 120`。接入已有的 Safari、WebView 或原生界面时，请先启动模拟器并打开目标。

Safari 和可检查的 App WebView 使用模拟器自带的 Web Inspector。原生界面、可信触摸和键盘输入使用 Xcode 的 XCTest，需要 iOS 17 或更新版本的模拟器。首次需要 XCTest 时，Provider 会自动构建 Runner，CLI 可预留 `--timeout 90`。产物缓存在 `~/Library/Caches/mearl/ios-simulator`，同一台 Mac 上的模拟器可共用。缓存缺失或 Runner 源码、Xcode、SDK 变更时会重新构建。

同一模拟器上的原生和网页接入共用测试进程。断开最后一个使用它的接入时，测试进程会退出，模拟器与 App 会保持运行。下次接入可直接启动缓存中的 Runner。

## 浏览器管理器

打开「浏览器管理器 → 新增 → 手机设备」，选择 Android Chrome、iOS Safari、App WebView 或原生界面。只有一台可接入设备时会自动选中。设备列表标注连接方式，并提示尚未授权的 Android 设备。接入 App WebView 前，在手机上打开目标网页。完成调试后，从对应实例的菜单选择「断开接入」。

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

接入 Android App WebView 时，查询 `android-webview` 表单，并在 `launchForm.values` 中填入选定的 `deviceId`。从 `inputSchema.properties.webview.options` 取得网页端点，再用 `browser_manage attach`，在 `providerOptions` 中传入 `platform: "android"`、`deviceId` 和 `webview`。App 必须开启 WebView 调试。`tab_list` 会显示找到的 App 归属。

接入已经打开的 iOS App 网页时，选择 `ios-webview` 表单，或用 `browser_manage attach` 并传入 `platform: "ios"`，以保留 App 的前台状态。

如果 `tab_list` 为空，请在手机浏览器中先打开一个网页，再重新查询。Safari 的空列表会返回 `hint`，提示解锁 iPhone、开启 Web 检查器并打开网页。普通 Safari 网页调试只需开启 Web 检查器并信任电脑，开发者模式可保持关闭。

## 调试能力

两端都支持导航、页面快照、点击、拖拽、按键、输入、滚动、等待、JavaScript 求值和网页截图。用 `page_frames` 枚举 iframe，用 `page_inspect` 查看 CSS 选择器或快照 `@eN` 对应元素的布局和样式。用 `run_actions` 顺序执行当前浏览器支持的步骤，可以直接调用或带上 Mearl 控制会话。批次在第一条失败的步骤停止。

`get_logs`、`get_requests` 和 `get_events` 分别查询控制台、网络请求和 Mearl 已识别的埋点事件。开启采集后在手机上重现问题，再查询记录。

### Android Chrome

- `tab_open` 和 `tab_close` 可以新建、复用和关闭 Chrome 标签页。Chrome 可能会把新标签页切到前台。
- 支持 `page_hover`、`page_drag` 和浏览器原生 JavaScript 弹窗。弹窗打开时，通过 `page_snapshot` 取得 `dialog.id`，再用 `page_press` 的 `dialogId` 配合 Enter 或 Escape 处理。
- 支持 Cookie 读写、响应 Mock、请求头规则和页面时区覆盖。请求规则使用 CDP 的 `modifyHeaders`；`send_request` 由 Mearl 宿主发起，可以复用手机 Chrome 的 Cookie。
- `page_upload` 优先通过 ADB 暂存附件并选择文件输入框；在 Android 11 及以上分区存储阻止浏览器读取 ADB 暂存文件时，会立即清理设备侧副本并回退到页面内 `DataTransfer` 分块注入（单次最多 32 MiB）。设备在断开 Mearl 接入时仍可访问的话，Provider 会尝试清理残留暂存目录。`page_download` 需要 Chrome 返回共享存储中的下载路径，Mobile Provider 会拉回文件，保留手机上的下载原件。

### Android App WebView

网页工作在 App 自己的调试上下文中。Cookie 和宿主请求要求传 WebView 的 `tabId`，Mock、请求头规则、时区覆盖和附件上传使用该 WebView 的调试协议。`page_upload` 通过 ADB 放置文件，需要目标 App 可读取暂存路径。App 负责创建 WebView 和处理系统下载。

### iOS Safari

Safari 页面和 App 开放的 WebView 可通过 Web Inspector 接入。`tab_open` 需要已有的普通 Safari 网页作为来源，新标签会在前台打开。`tab_close` 可关闭本次连接通过 `tab_open` 创建的标签。第一张可调试网页需要在手机上打开。

如果新标签在首次被 Web Inspector 列出前已重定向，`tab_open` 可能超时。此时先用 `tab_list` 检查是否已打开。未确认归属的标签需要在手机上关闭。

支持 Cookie 读写、宿主发请求、响应 Mock 和请求头规则。用 `tabId` 指定 Safari 或 App 的 Cookie 存储。`set_rule` 沿用 Mearl 的 `modifyHeaders` 过滤和优先级，作用于当前 Web Inspector 连接中已接入的网页。调试标签较多时，传入前台网页的 `tabId` 来安装规则。`page_upload` 可向网页的文件输入框选择附件，每批最多 32 MiB。

调试连接期间，Provider 会尽量阻止 iPhone 因空闲进入系统休眠，断开后停止续期。自动锁屏仍由系统管理，锁屏后请解锁手机再继续调试。

- `page_snapshot` 从 DOM 推断文本和角色，包含开放的 Shadow DOM，`full` 和 `dom` 模式也包含可访问的 iframe。使用 `@eN` 时会回到元素所属的文档。页面重建元素后需重取快照。Safari 快照不提供 WebMCP 目录。
- `page_click` 的 `auto` 和 `dom` 支持 CSS、文本、`@eN` 和视口坐标。需要可信触摸时，用 `clickMode: "touch"` 加 CSS 或 `@eN`，将当前网页和 App 保持在前台。
- `page_drag` 的 `auto` 和 `dom` 发送合成触摸与指针事件。`dragMode: "touch"` 使用两个可见的 CSS 目标或 `@eN` 发送真实触摸。
- `page_press` 的 `auto` 和 `dom` 发送页面键盘事件。`pressMode: "keyboard"` 向当前聚焦的 iOS 网页发送原生按键。若原生弹窗阻塞了 Web Inspector，且 Mearl 能确认该标签所属的前台 App，可在原来的 `browserId` 和 `tabId` 上用 `page_snapshot` 的 `full` 模式查看原生控件，并按 `@eN` 点击或输入。每次原生操作后取新的快照。
- `page_hover` 发送合成的鼠标事件。Safari 的原生指针状态及 CSS `:hover` 仍由浏览器管理。
- `page_navigate` 支持 URL、刷新及 `history: "back" | "forward"`。Safari 能读取相邻历史项时会校验目标项，其余情况调用页面的 History API，并在观察到实际跳转后返回 URL 和标题。如果无法确认，请先查看当前页，再决定是否重试。

可信输入需要支持 iOS 原生控制的 Mac USB 连接。触摸在页面元素和手机无障碍树之间核对同一个控件。操作结束会恢复临时无障碍标签。

`page_download` 可以回传同源 HTTP(S) 附件与同源 Blob 直链，也可以点击下载控件后接收 Web Inspector 能读取的 HTTP 附件。Web Inspector 路径每个文件最多 4 MiB。可以传入 `url` 限定期待的附件。

Safari 若把附件交给系统下载，Provider 可以从已同步到 Mac 的 [iCloud Drive 下载目录](https://support.apple.com/en-us/102440)回传文件。将运行 Provider 的宿主环境变量 `MEARL_IOS_SAFARI_DOWNLOAD_DIRECTORY` 设为这个目录的绝对路径，并按需要设置 `page_download.timeout` 预留同步时间。该路径只复制同一次动作中确认的、操作前未存在的同名附件，最大 256 MiB。仅保存在 iPhone 本地的附件可通过系统文件选择器回传。将 Provider 宿主环境变量 `MEARL_IOS_SAFARI_DOWNLOAD_PICKER` 设置为 `1`，调用 `page_download` 时预留选择文件的时间，例如 `timeout: 90000`。Safari 会打开独立的选择标签页，用户确认文件后由 Web Inspector 分段回传，原下载文件保留在 iPhone 上。该路径使用 Safari 暴露的空白隔离标签页。若 Web Inspector 没有报告附件文件名，可用 `url` 指定文件名可从路径识别的下载地址。

`set_timezone` 覆盖当前标签内页面 JavaScript 的 Date 和 Intl 时区。用 IANA 时区，如 `Asia/Shanghai`。空字符串恢复设备时区。系统和浏览器原生界面保留原时区。Web Inspector 暂未接入标签页录制。

### iOS 原生界面

真机在 macOS 上使用 USB 接入已信任本机的 iOS 27 或更新版本设备。开关关闭时，Provider 会先尝试显示开发者模式开关，再提示到「设置 → 隐私与安全性 → 开发者模式」打开，并在重启后确认。缺少镜像时，Provider 会自动下载并校验 Cryptex1 开发者镜像，向 Apple 获取该设备的签名，并通过 USB 挂载。首次挂载需要网络连接，可在开发者服务已就绪时直接接入。模拟器使用相同的操作入口，传入其 `deviceId`。

```sh
mearl browser_manage --local --timeout 180 --payload '{"operation":"attach","provider":"mobile","providerOptions":{"platform":"ios","nativeApp":true}}'
mearl tab_list --browser '<browserId>'
mearl page_snapshot --browser '<browserId>' --payload '{"tabId":1}'
mearl page_screenshot --browser '<browserId>' --payload '{"tabId":1}' --output screen.png
```

`page_snapshot` 读取 iPhone 的无障碍树。竖屏时，可用 `page_click` 点击当前快照中带 `@eN` 的控件，也可按视口坐标点击、拖动或滚动。取过截图后，坐标输入沿用当前截图的像素尺寸。用 `page_type` 的控件引用或 `selector: ":focus"` 输入，设置 `clearFirst: true` 可替换已有文字。常用键使用 `page_press`，界面等待使用 `page_wait`。用 `launch` 加 `appId` 启动原生 App。用 `attach` 加 `appId` 接入前台 App，省略 `appId` 时接入设备屏幕。`detach` 保留 App。由 Provider 启动的 App 实例可用 `close` 退出。

如需启动 App 后继续控制当前设备屏幕，同时传入 `nativeMode: "screen"` 和 `appId`。Provider 会打开指定 App，控制范围是设备屏幕。用 `detach` 断开连接。

`page_type` 在真机上临时使用系统剪贴板，在模拟器上使用 XCTest 输入。两条路径都通过无障碍树确认输入。若 App 隐藏或改写输入，Mearl 可能提示结果无法确认。此时先检查界面，再决定是否重试。

### Android 原生界面

在浏览器管理器中选择「Android 原生界面」，或使用和 iOS 相同的 `nativeApp: true` 参数。留空 `appId` 接入当前设备屏幕；指定 Android 包名接入 App。ADB 使用 USB 或已授权的无线调试。

```sh
mearl browser_manage --local --payload '{"operation":"attach","provider":"mobile","providerOptions":{"platform":"android","nativeApp":true}}'
mearl tab_list --browser '<browserId>'
mearl page_snapshot --browser '<browserId>' --payload '{"tabId":1}'
```

用无障碍树引用点击、输入和拖动，也支持坐标触摸、滚动、常用按键、等待和 PNG 截图。指定 App 时，输入前要确认该 App 的窗口仍在前台。权限窗口等系统界面用设备屏幕模式操作。Android ADB 文字输入支持可打印 ASCII；Android 13 及以上使用 `input keycombination` 执行清空和组合键，Android 12 及以下清空回退到 `MOVE_END + DEL` 按键序列。ADB 不使用辅助 APK。

### 通过链接启动原生 App

在「启动 Android App」或「启动 iOS App」表单中，可填写「启动链接」。CLI 使用 `browser_manage launch`，在 `providerOptions` 中同时传入 `nativeApp: true`、`appId` 和 `url`。

```sh
mearl browser_manage --local --timeout 180 --payload '{"operation":"launch","provider":"mobile","providerOptions":{"platform":"ios","nativeApp":true,"appId":"com.example.app","url":"exampleapp://detail/123"}}'
```

Android 使用 `platform: "android"`，`appId` 填包名。iOS 的 `appId` 填 Bundle ID，真机通过 CoreDevice 传递链接，模拟器使用 `simctl openurl`。使用目标 App 能处理的完整链接。App 已经在前台时也会收到链接，具体页面由 App 路由决定，可用截图或快照确认。

### 原生 App 和网页之间切换

同设备的原生目标与 Safari、Chrome 或 App WebView 保持各自的 `browserId`。在同一个任务中切回原生目标时，可再次用同样的 `browser_manage launch` 参数打开指定 App。通过网页的目标重新运行 `tab_list` 获取最新标签。每次切换后重新取快照，继续使用该目标自己的控件引用。锁屏或连接变化时，先解锁或重连，然后重新接入。

## 从源码安装

在本仓库根目录运行以下命令。平台工具按上面的说明安装。

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm build
pnpm pack
npx @mearl/setup provider install '@mearl/provider-mobile@file:/absolute/path/to/mearl-provider-mobile-<version>.tgz'
```

## 致谢

感谢 [pymobiledevice3](https://github.com/doronz88/pymobiledevice3) 和 [iphone-cli](https://github.com/HyunSeob/iphone-cli) 为 iOS 设备通信、网页调试和原生操作提供实现参考，[Pinky](https://github.com/DIYgod/pinky/blob/fc9b5e6ea400/internal/driver/ios/apps.go#L631-L657) 为 CoreDevice 的 URL 参数提供参考，以及 [DeveloperDiskImage](https://github.com/doronz88/DeveloperDiskImage) 提供 Apple 开发者镜像的下载镜像。

[inspect-webkit](https://github.com/EvanBacon/inspect-webkit) 提供了模拟器 Web Inspector 传输的参考，[Appium WebDriverAgent](https://github.com/appium/appium-ios/tree/main/packages/webdriveragent) 提供了 XCTest 多屏幕手势的参考。
