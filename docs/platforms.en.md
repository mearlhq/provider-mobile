# Mobile Provider platform capabilities and limits

[简体中文](platforms.md) | [English](platforms.en.md)

Detailed per-platform action behavior, file transfer paths, and limits. See [README](../README.en.md) for installation and quick start.

## Shared web debugging capabilities

Both Android and iOS web targets support navigation, snapshots, clicks, drags, key presses, typing, scrolling, waits, JavaScript evaluation, screenshots, `page_frames`, `page_inspect`, and `run_actions` (with or without a Mearl control session; stops on first failed step). `get_logs`, `get_requests`, and `get_events` query console output, network requests, and recognized tracking events (start capture before reproducing on the phone).

## Android Chrome

- `tab_open` and `tab_close` open, reuse, and close Chrome tabs (Chrome may foreground newly created tabs).
- Supports `page_hover`, `page_drag`, and native JavaScript dialogs (read `dialog.id` from `page_snapshot`, then use `page_press` with `dialogId` and Enter/Escape).
- Supports cookies, response mocks, request-header rules (CDP `modifyHeaders`), page timezone overrides, and host-side `send_request` reusing the phone's Chrome cookies.
- `page_upload` stages files over ADB; if Android 11+ Scoped Storage blocks browser access, it removes the device copy and falls back to chunked in-page `DataTransfer` injection (up to 32 MiB per selection) and cleans remaining staged files on `detach`. `page_download` retrieves copies of downloads Chrome reports in shared storage while keeping the original on the phone.

## Android App WebView

Pages run inside the app's own debugging context. Pass the WebView's `tabId` for cookies and host requests; mocks, header rules, timezone overrides, and uploads use that WebView's debugging context. `page_upload` stages files over ADB and requires the target app to read the staged path. The app owns WebView creation and system downloads.

## iOS Safari and App WebView

Safari and inspectable App WebViews attach through Web Inspector. Open the first inspectable page on the phone; `tab_open` requires an existing ordinary Safari page and opens a foreground tab (if a redirect causes a timeout, check `tab_list` before retrying), and `tab_close` closes tabs created by `tab_open` on the current connection. While connected, the Provider requests that iOS avoid idle sleep (Auto-Lock remains system-managed).

- **Network and uploads**: Supports cookies (pass `tabId` to choose the store), host `send_request`, response mocks, `set_rule` (`modifyHeaders`; pass the foreground page's `tabId` with multiple tabs), and `page_upload` (up to 32 MiB per selection). `set_timezone` overrides page JS `Date` / `Intl` timezone (empty string restores); tab recording is unavailable.
- **Snapshots and input**:
  - `page_snapshot` infers text and roles from the DOM (including open shadow roots and accessible iframes in `full`/`dom` modes; no WebMCP catalog).
  - `page_click`, `page_drag`, and `page_press` send synthetic page events in `auto`/`dom` modes; use `clickMode: "touch"`, `dragMode: "touch"`, or `pressMode: "keyboard"` for trusted input (requires USB / Wi-Fi native iOS support and a foreground page). When a native dialog blocks Web Inspector, request a `full` snapshot on the same `browserId`/`tabId` to interact with native refs.
  - `page_hover` sends synthetic mouse events; `page_navigate` supports URLs, refresh, and `history: "back" | "forward"`.
- **Downloads (`page_download`)**:
  - Supports same-origin HTTP(S)/Blob links and Web Inspector-readable HTTP attachments (up to 4 MiB; pass `url` to narrow matches).
  - For attachments handed to Safari system downloads, configure one of two host environment variables:
    - `MEARL_IOS_SAFARI_DOWNLOAD_DIRECTORY`: absolute path of an [iCloud Drive Downloads folder](https://support.apple.com/en-us/102440) synced to the Mac (up to 256 MiB; allow sufficient `timeout`).
    - `MEARL_IOS_SAFARI_DOWNLOAD_PICKER=1`: opens an isolated Safari picker tab so the user can authorize a phone-local file for chunked return (e.g., `timeout: 90000`).

## Native iOS interface

For physical devices, connect a trusted iPhone running iOS 27 or later over USB or Wi-Fi (works on macOS, Linux, and Windows; see "iOS wireless debugging" below for `usbmuxd`-free non-macOS setup). If Developer Mode is off, the Provider prompts to enable it; if missing, it downloads, verifies, and mounts the Cryptex1 developer image (requires network on first mount; if the first mount after a reboot times out over Wi-Fi, connect briefly over USB or run `xcrun devicectl device info ddiServices`, then unplug). macOS Simulators use the same actions with their `deviceId`.

```sh
mearl browser_manage --local --timeout 180 --payload '{"operation":"attach","provider":"mobile","providerOptions":{"platform":"ios","nativeApp":true}}'
mearl tab_list --browser '<browserId>'
mearl page_snapshot --browser '<browserId>' --payload '{"tabId":1}'
mearl page_screenshot --browser '<browserId>' --payload '{"tabId":1}' --output screen.png
```

- `page_snapshot` reads the accessibility tree. In portrait orientation, click/drag/scroll using `@eN` refs or viewport/screenshot coordinates; `page_type` accepts refs or `:focus` (clipboard on physical iPhones, XCTest on simulators, verified via the accessibility tree).
- Use `launch` + `appId` to start an app, `attach` + `appId` for the foreground app (omit `appId` for the device screen), or `nativeMode: "screen"` + `appId` to open an app while controlling the device screen. `detach` keeps the app running; `close` quits a Provider-launched app.

## Native Android interface

Select the Android native form or pass `platform: "android"` with `nativeApp: true` (omit `appId` for the device screen or pass a package name for an app; uses authorized ADB over USB or wireless debugging without helper APKs):

```sh
mearl browser_manage --local --payload '{"operation":"attach","provider":"mobile","providerOptions":{"platform":"android","nativeApp":true}}'
mearl tab_list --browser '<browserId>'
mearl page_snapshot --browser '<browserId>' --payload '{"tabId":1}'
```

Supports accessibility `@eN` clicks, typing, and drags plus coordinate gestures, scrolling, common keys, waits, and PNG screenshots. ADB text input accepts printable ASCII; Android 13+ uses `input keycombination` for clearing and modifiers, while Android 12 and earlier fall back to `MOVE_END + DEL`. Use device-screen mode for system permission dialogs.

## Launching native apps with URLs and switching targets

- **Launch with URL**: Call `browser_manage launch` with `nativeApp: true`, `appId` (Android package name / iOS bundle ID), and `url` (CoreDevice on physical iPhones, `simctl openurl` on simulators). Android sends `ACTION_VIEW` unchanged and requires an exported activity in that package to accept it. When none does, the call returns a precondition error and does not rewrite the link. When a component or category is required, pass generic `activity` (class name or `package/class`) and `categories` (for example `BROWSABLE`). The provider does not embed app-specific rules:

```sh
mearl browser_manage --local --timeout 180 --payload '{"operation":"launch","provider":"mobile","providerOptions":{"platform":"ios","nativeApp":true,"appId":"com.example.app","url":"exampleapp://detail/123"}}'
mearl browser_manage --local --timeout 180 --payload '{"operation":"launch","provider":"mobile","providerOptions":{"platform":"android","nativeApp":true,"appId":"com.example.app","url":"https://example.com/","activity":"com.example.app.BrowserActivity","categories":["BROWSABLE"]}}'
```

- **Switching native and web targets**: Native and web targets on the same device have separate `browserId` values. Launch the native target again to bring the app to the foreground, and re-run `tab_list` / `page_snapshot` after switching. Unlock or reconnect before re-attaching if the screen locks or the connection drops.

## Wireless debugging and troubleshooting

### Android wireless debugging

Two wireless modes are supported:
1. **Built-in Node.js direct Wi-Fi ADB (recommended, no external `adb` required)**:
   - Once the phone exposes a TCP ADB port (e.g. via Wireless Debugging or `adb tcpip 5555`), pass `<ip:port>` (such as `192.168.1.20:5555`) directly as `providerOptions.deviceId`, or set `MEARL_ANDROID_WIFI_DEVICES=192.168.1.20:5555` (comma-separated for multiple devices).
   - The Provider reuses `~/.android/adbkey` (auto-generating an RSA key pair if absent; accept the phone's debugging prompt on first connect) and connects directly from Node.js, avoiding macOS Local Network blocks (`Bad file descriptor` / `No route to host`) on standalone `adb` binaries.
2. **Standard `adb` wireless pairing**:
   - Enable **Developer options → Wireless debugging**, run `adb pair <ip:pairing-port>` (and `adb connect <ip:connection-port>` if needed), and verify `adb devices -l` shows `device`.
   - If host TCP port `5037` is occupied by another service (common on some cloud desktops), set `ANDROID_ADB_SERVER_PORT` to another port or use the built-in Node.js direct Wi-Fi mode above.

### iOS wireless debugging

1. **Initial setup**: Connect a trusted iPhone over USB once and attach with Mearl; the Provider automatically enables `EnableWifiConnections` under `com.apple.mobile.wireless_lockdown` (or enable "Show this iPhone when on Wi-Fi" in Finder / "Connect via network" in Xcode).
2. **Unplug and use**: Keep the iPhone unlocked. On a flat LAN, `usbmuxd` discovers the device automatically as `Wi-Fi`. The Provider maintains `com.apple.mobile.heartbeat` automatically for both Web Inspector and native iOS 27+ control.
3. **Direct Wi-Fi on non-macOS (Linux / Windows / cloud desktops) without `usbmuxd`**:
   - Export the pairing record from a paired Mac that already has Wi-Fi connections enabled to the target host (the file contains private keys; restrict permissions):
     ```sh
     # On the target host
     mkdir -p ~/.mearl/ios-lockdown && chmod 700 ~/.mearl/ios-lockdown
     # Copy from the paired Mac (reading /var/db/lockdown requires sudo)
     sudo cat /var/db/lockdown/<UDID>.plist | ssh <target-host> 'cat > ~/.mearl/ios-lockdown/<UDID>.plist && chmod 600 ~/.mearl/ios-lockdown/<UDID>.plist'
     ```
   - You can override the directory with `MEARL_IOS_PAIRING_DIR`.
   - Set `MEARL_IOS_WIFI_DEVICES=<UDID>@<IP>` (or `<IP>`, comma-separated for multiple devices), or pass `<UDID>@<IP>` / `<IP>` directly as `providerOptions.deviceId`. Both Web Inspector and native iOS 27+ control then run over pure Node.js without `usbmuxd`.
4. **Troubleshooting routed/enterprise Wi-Fi (mDNS blocked)**:
   - If `browser_list` does not show the wireless iPhone, read its IP from **Settings → Wi-Fi → (i)** and verify `ping <ip>` and TCP port `62078` are reachable.
   - When IP unicast works but mDNS is blocked, pass the IP directly (`192.168.1.20` or `<UDID>@<IP>`) as `providerOptions.deviceId`, or set `MEARL_IOS_WIFI_DEVICES=192.168.1.20` (comma-separated for multiple devices).
   - If the first Developer Disk Image (DDI) mount after a phone reboot times out over Wi-Fi, connect briefly over USB (or run `xcrun devicectl device info ddiServices`) once, then unplug and continue wirelessly.
