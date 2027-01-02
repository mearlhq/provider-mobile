# 手机 Provider 平台能力与边界

[English](platforms.md) | [简体中文](platforms.zh-CN.md)

本文档补充各移动端目标的详细动作行为、上传下载路径与限制。安装与快速上手见 [README](../README.zh-CN.md)。

## 通用网页调试能力

Android 与 iOS 网页目标均支持导航、页面快照、点击、拖拽、按键、输入、滚动、等待、JavaScript 求值、网页截图、`page_frames`、`page_inspect` 与 `run_actions`（可在控制会话内或直接调用，遇首个失败步骤停止）。`get_logs`、`get_requests` 和 `get_events` 分别查询控制台、网络请求与 Mearl 已识别的埋点事件（先开启采集，再在手机上复现问题）。

## Android Chrome

- `tab_open` 和 `tab_close` 可新建、复用和关闭 Chrome 标签页（Chrome 可能会将新标签页切到前台）。
- 支持 `page_hover`、`page_drag` 和浏览器原生 JavaScript 弹窗（从 `page_snapshot` 取得 `dialog.id`，再用 `page_press` 配合 `dialogId` 与 Enter/Escape 处理）。
- 支持 Cookie 读写、响应 Mock、请求头规则（CDP `modifyHeaders`）、页面时区覆盖及由 Mearl 宿主发起、复用手机 Cookie 的 `send_request`。
- `page_upload` 优先通过 ADB 暂存附件；若 Android 11+ 分区存储阻止浏览器读取，会立即清理设备副本并回退到页面内 `DataTransfer` 分块注入（单次最多 32 MiB），`detach` 时尝试清理残留暂存目录。`page_download` 需 Chrome 返回共享存储下载路径，Provider 拉回文件并保留手机原件。

## Android App WebView

网页运行在 App 自身的调试上下文中。Cookie 与宿主请求需传 WebView 的 `tabId`；Mock、请求头规则、时区覆盖和附件上传使用该 WebView 的调试协议。`page_upload` 通过 ADB 放置文件，需目标 App 可读暂存路径；App 自行负责 WebView 创建与系统下载。

## iOS Safari 与 App WebView

Safari 与开放检查的 App WebView 通过 Web Inspector 接入。第一张可调试网页需先在手机上打开；`tab_open` 依赖已有普通 Safari 页面并在前台打开新标签（若首次列出前重定向导致超时，请先用 `tab_list` 检查），`tab_close` 可关闭本次连接通过 `tab_open` 创建的标签。调试期间 Provider 会尽量阻止系统空闲休眠（自动锁屏仍由系统管理）。

- **网络与附件**：支持 Cookie 读写（用 `tabId` 指定存储）、宿主 `send_request`、响应 Mock、`set_rule`（`modifyHeaders`，多标签时传前台页 `tabId`）与 `page_upload`（每批最多 32 MiB）。`set_timezone` 覆盖页面 JS 的 `Date` / `Intl` 时区（空字符串恢复）；暂不支持标签页录制。
- **快照与交互**：
  - `page_snapshot` 从 DOM 推断文本与角色（含开放 Shadow DOM，`full`/`dom` 含可访问 iframe；不含 WebMCP 目录）。
  - `page_click` / `page_drag` / `page_press` 的 `auto` 与 `dom` 模式派发页面合成事件；需要可信输入时分别使用 `clickMode: "touch"`、`dragMode: "touch"`、`pressMode: "keyboard"`（需支持原生控制的 USB / Wi-Fi 连接且网页在前台）。若原生弹窗阻塞 Web Inspector，可在同一 `browserId` / `tabId` 上用 `page_snapshot` 的 `full` 模式读取并操作原生控件。
  - `page_hover` 发送合成鼠标事件；`page_navigate` 支持 URL、刷新及 `history: "back" | "forward"`。
- **下载（`page_download`）**：
  - 支持同源 HTTP(S) / Blob 直链，以及点击后 Web Inspector 可读的 HTTP 附件（上限 4 MiB，可传 `url` 限定）。
  - 交由系统下载的附件可通过以下两种宿主环境变量回传：
    - `MEARL_IOS_SAFARI_DOWNLOAD_DIRECTORY`：已同步到 Mac 的 [iCloud Drive 下载目录](https://support.apple.com/en-us/102440)绝对路径（上限 256 MiB，预留足够 `timeout`）。
    - `MEARL_IOS_SAFARI_DOWNLOAD_PICKER=1`：通过 Safari 独立空白页唤起系统文件选择器由用户确认后分段回传（建议预留 `timeout: 90000`）。

## iOS 原生界面

真机需通过 USB 或 Wi-Fi 连接已信任的 iOS 27 或更新版本设备（支持 macOS、Linux 与 Windows；非 macOS 无线直连见下文「iOS 无线调试」）。开发者模式关闭时 Provider 会引导开启；缺少镜像时自动下载并校验 Cryptex1 开发者镜像并挂载（首次需联网；若手机重启后在 Wi-Fi 下首次挂载超时，可先短接一次 USB 或运行 `xcrun devicectl device info ddiServices` 挂载后再拔线）。macOS 模拟器使用相同入口并传入其 `deviceId`。

```sh
mearl browser_manage --local --timeout 180 --payload '{"operation":"attach","provider":"mobile","providerOptions":{"platform":"ios","nativeApp":true}}'
mearl tab_list --browser '<browserId>'
mearl page_snapshot --browser '<browserId>' --payload '{"tabId":1}'
mearl page_screenshot --browser '<browserId>' --payload '{"tabId":1}' --output screen.png
```

- `page_snapshot` 读取无障碍树；竖屏支持 `@eN` 控件引用及视口/截图坐标点击、拖动、滚动；`page_type` 支持控件引用或 `:focus`（真机临时使用系统剪贴板，模拟器使用 XCTest 输入，均经无障碍树确认）。
- `launch` + `appId` 启动原生 App，`attach` + `appId` 接入前台 App（省略 `appId` 接入设备屏幕），同时传 `nativeMode: "screen"` 与 `appId` 可打开指定 App 并控制整个屏幕。`detach` 保留 App，`close` 退出由 Provider 启动的 App。

## Android 原生界面

选择「Android 原生界面」表单或传 `platform: "android"` 与 `nativeApp: true`（留空 `appId` 接入设备屏幕，指定包名接入 App；ADB 走 USB 或已授权无线调试，不使用辅助 APK）：

```sh
mearl browser_manage --local --payload '{"operation":"attach","provider":"mobile","providerOptions":{"platform":"android","nativeApp":true}}'
mearl tab_list --browser '<browserId>'
mearl page_snapshot --browser '<browserId>' --payload '{"tabId":1}'
```

支持无障碍树 `@eN` 点击、输入和拖动，以及坐标触摸、滚动、常用按键、等待和 PNG 截图。ADB 文字输入支持可打印 ASCII；Android 13+ 使用 `input keycombination` 执行清空和组合键，Android 12 及以下清空回退到 `MOVE_END + DEL`。系统权限弹窗请使用设备屏幕模式操作。

## 通过链接启动原生 App 与切换目标

- **带链接启动**：`browser_manage launch` 同时传 `nativeApp: true`、`appId`（Android 包名 / iOS Bundle ID）与 `url`（真机 iOS 经 CoreDevice，模拟器经 `simctl openurl`）。Android 原样发送 `ACTION_VIEW`，链接必须由该包已导出的 Activity 接收；没有可接收的导出 Activity 时返回 precondition，不会改写链接。需要点名组件或 category 时，可额外传通用的 `activity`（包内类名或 `package/class`）和 `categories`（如 `BROWSABLE`），不内置具体 App 规则：

```sh
mearl browser_manage --local --timeout 180 --payload '{"operation":"launch","provider":"mobile","providerOptions":{"platform":"ios","nativeApp":true,"appId":"com.example.app","url":"exampleapp://detail/123"}}'
mearl browser_manage --local --timeout 180 --payload '{"operation":"launch","provider":"mobile","providerOptions":{"platform":"android","nativeApp":true,"appId":"com.example.app","url":"https://example.com/","activity":"com.example.app.BrowserActivity","categories":["BROWSABLE"]}}'
```

- **原生与网页切换**：同设备的原生目标与 Safari/Chrome/WebView 保持各自独立的 `browserId`。切回原生目标可再次 `launch` 打开对应 App；切回网页后重新运行 `tab_list` 和 `page_snapshot` 获取最新引用。锁屏或连接变化后请先解锁/重连再重新接入。

## 无线调试与排查

### Android 无线调试

支持两种接入方式：
1. **内置纯 Node.js Wi-Fi 直连（推荐，零外部 `adb` 依赖）**：
   - 手机已开启无线调试或 TCP 端口（如 `adb tcpip 5555`）后，直接将 `<IP:端口>`（如 `192.168.1.20:5555`）传入 `providerOptions.deviceId`，或在宿主环境中设置 `MEARL_ANDROID_WIFI_DEVICES=192.168.1.20:5555`（多个设备用逗号分隔）。
   - Provider 会复用 `~/.android/adbkey`（不存在时自动生成 RSA 密钥，首次连接请在手机上点按「允许调试」），直接通过 Node.js 建连，不受 macOS 上独立 `adb` 二进制被本地网络权限拦截（`Bad file descriptor` / `No route to host`）的影响。
2. **标准 `adb` 无线配对**：
   - 手机开启「开发者选项 → 无线调试」，Android 11+ 执行 `adb pair <IP:配对端口>`，必要时再 `adb connect <IP:连接端口>`，确认 `adb devices -l` 状态为 `device`。
   - 若宿主机默认 `5037` 端口被其他服务占用（如部分云桌面环境），可设置 `ANDROID_ADB_SERVER_PORT` 指定其他端口，或直接使用方式 1 的内置纯 Node.js 直连。

### iOS 无线调试

1. **首次开启**：用 USB 连接已信任的 iPhone 并接入一次 Mearl，Provider 会自动开启 `com.apple.mobile.wireless_lockdown` 的 `EnableWifiConnections`（也可在访达/Xcode 中勾选「通过 Wi-Fi 连接」）。
2. **拔线使用**：保持手机亮屏解锁，同二层局域网下由 `usbmuxd` 自动发现并标注为 `Wi-Fi`。Provider 会自动维持 `com.apple.mobile.heartbeat` 心跳，网页调试与 iOS 27+ 原生控制均可直接使用。
3. **非 macOS（Linux / Windows / 无影云桌面）免 `usbmuxd` 无线直连**：
   - 从已信任配对过且开启 Wi-Fi 连接的 Mac 导出配对文件到目标机器（配对文件含私钥，建议限制权限）：
     ```sh
     # 在目标机器创建目录
     mkdir -p ~/.mearl/ios-lockdown && chmod 700 ~/.mearl/ios-lockdown
     # 从 Mac 复制配对记录（需要 sudo 权限读取 /var/db/lockdown）
     sudo cat /var/db/lockdown/<UDID>.plist | ssh <目标主机> 'cat > ~/.mearl/ios-lockdown/<UDID>.plist && chmod 600 ~/.mearl/ios-lockdown/<UDID>.plist'
     ```
   - 也可用环境变量 `MEARL_IOS_PAIRING_DIR` 指定自定义配对目录。
   - 配置 `MEARL_IOS_WIFI_DEVICES=<UDID>@<IP>`（或 `<IP>`，多台用逗号分隔），或直接在 `providerOptions.deviceId` 传入 `<UDID>@<IP>` / `<IP>`，即可纯 Node.js 无线直连网页调试与 iOS 27+ 原生控制，无需安装或运行 `usbmuxd`。
4. **企业网跨网段 / mDNS 被拦排查**：
   - 若 `browser_list` 找不到无线设备，可先查 iPhone 局域网 IP（设置 → 无线局域网 → 点当前 Wi-Fi 右侧 `i`），测试 `ping <IP>` 与 TCP `62078` 端口是否可达。
   - 若 IP 单播可达但 mDNS 广播被拦，直接将 IP（如 `192.168.1.20`）或 `<UDID>@<IP>` 传入 `providerOptions.deviceId`，或在宿主环境中设置 `MEARL_IOS_WIFI_DEVICES=192.168.1.20`（多个设备用逗号分隔）。
   - 若手机重启后在 Wi-Fi 下首次挂载开发者镜像（DDI）超时，先短接一次 USB（或运行 `xcrun devicectl device info ddiServices`）完成挂载后即可拔线继续无线使用。
