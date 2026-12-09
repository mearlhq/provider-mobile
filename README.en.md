# Mobile Provider

[简体中文](README.md) | [English](README.en.md)

Control native Android and iOS apps, and debug Chrome, Safari and inspectable app WebViews. Web pages use the phone’s existing signed-in state. Detaching leaves the app, browser and tabs open.

USB attachment, basic page interactions, opening and closing debug tabs, cookies, mocks, iframe and shadow DOM snapshots, and selecting upload files in Safari have been verified on a physical iPhone. Native Android UI, Android Chromium web debugging (opening and closing tabs, snapshots, interactions, screenshots, logs, requests, cookies, host requests, header rules, mocks, timezone overrides, and file uploads), and Android App WebViews have been verified on Android 12 over TCP ADB. Android Chrome downloads, physical USB Android devices, and iOS Wi-Fi still need physical-device verification.

## Installation and setup

Requires Mearl 3.5.0 or later. Install from npm:

```sh
npx @mearl/setup provider install @mearl/provider-mobile
```

Install the tools for your platform:

- **Android Chrome**: Install [Android SDK Platform-Tools](https://developer.android.com/tools/releases/platform-tools). For USB, accept the debugging prompt on the phone. On Android 11 or later, use wireless debugging on the same Wi-Fi network and run `adb pair <address:pairing-port>` with the address shown on the phone. If ADB does not automatically connect, run `adb connect <address:connection-port>` with the port on the main Wireless debugging screen.
- **iOS Safari / App WebView**: Connect over USB, trust the computer on the iPhone, enable Web Inspector in Settings → Apps → Safari → Advanced, and keep the phone unlocked. Apps must make their WebViews inspectable. macOS uses the system usbmuxd. Linux requires a running usbmuxd. For Wi-Fi, [enable network connections](https://webkit.org/blog/15865/webkit-features-in-safari-18-0/#web-inspector) over USB first. The device must appear in the local usbmuxd device list.

If adb is installed in a custom location, set `MEARL_ANDROID_ADB` to its absolute path.

### iOS Simulator

Complete Xcode's first-run setup on the Mac and install an iOS Simulator runtime. Mobile Provider labels simulators as `Simulator` in the existing iOS device list. `launch` can boot a shut-down simulator first. Allow `--timeout 120` for a cold boot from the CLI. Before attaching to Safari, a WebView, or the native interface, boot the simulator and open the target.

Safari and inspectable app WebViews use the simulator's built-in Web Inspector. Native snapshots and trusted touch and keyboard input use Xcode's XCTest and require an iOS 17 or later simulator. The Provider builds the Runner the first time it needs XCTest. Allow `--timeout 90` from the CLI for the first build. The build products are cached in `~/Library/Caches/mearl/ios-simulator` and shared by simulators on the same Mac. A missing cache or changes to the Runner's source, Xcode, or the SDK trigger a build.

Native and web connections to the same simulator share the test process. Detaching the last connection that uses it stops the test process and keeps the simulator and app running. The next connection can start the cached Runner directly.

## Browser Manager

Open **Browser Manager → New → Mobile** and choose Android Chrome, iOS Safari, an App WebView, or a native interface. If exactly one device is ready, it is selected automatically. The list shows the connection type and flags Android devices awaiting authorization. Open the app's page on the phone before connecting to its WebView. When you finish debugging, choose **Detach** from the instance menu.

## CLI and agents

Run `mearl mobile --help` for Provider help. Agents use `browser_list` to discover the same device choices shown in the GUI, then use the standard `browser_manage launch` action to open the browser and get a `browserId`. The Provider runs the device tools. The workflow runs without a browser extension.

```sh
mearl browser_list --local --payload '{"provider":"mobile","launchForm":{"variant":"ios","values":{}}}'
mearl browser_manage --local --payload '{"operation":"launch","provider":"mobile","providerOptions":{"platform":"ios","deviceId":"<deviceId>"}}'
mearl tab_list --browser '<browserId>'
mearl page_navigate --browser '<browserId>' --payload '{"tabId":12345,"url":"https://example.com/"}'
mearl page_navigate --browser '<browserId>' --payload '{"tabId":12345,"history":"back"}'
mearl page_snapshot --browser '<browserId>' --payload '{"tabId":12345,"mode":"interactive"}'
mearl browser_manage --browser '<browserId>' --payload '{"operation":"detach"}'
```

Select an enabled option in `discovery.launchForm.inputSchema.properties.deviceId.options` and pass its `value` as `deviceId`. When the discovery result includes `discovery.openOperation`, pass it as the `browser_manage` operation. For Android set both `variant` and `platform` to `android`. Omit `deviceId` if exactly one device on the selected platform is ready. Use the `tabId` returned by `tab_list` for page actions and run `mearl get_capabilities --browser '<browserId>'` to inspect the target's capabilities.

For an Android App WebView, query the `android-webview` form and pass the selected `deviceId` in `launchForm.values`. Select a target from `inputSchema.properties.webview.options`, then call `browser_manage attach` with `platform: "android"`, `deviceId`, and `webview` in `providerOptions`. The app must enable WebView debugging. `tab_list` reports the app identity when available.

For an open iOS App WebView, choose the `ios-webview` form or use `browser_manage attach` with `platform: "ios"` to keep the app in the foreground.

If `tab_list` is empty, open a webpage on the phone and list tabs again. An empty Safari tab list includes a `hint` to unlock the iPhone, enable Web Inspector, and open a webpage. You can leave Developer Mode off when debugging ordinary Safari pages through Web Inspector.

## Debugging capabilities

Both platforms offer navigation, snapshots, clicks, drags, key presses, typing, scrolling, waits, JavaScript evaluation, and page screenshots. Use `page_frames` to list iframes and `page_inspect` to inspect layout and styles by CSS selector or snapshot `@eN` reference. Use `run_actions` to execute supported steps in order, with or without a Mearl control session. The batch stops at the first failed step.

`get_logs`, `get_requests`, and `get_events` query the console, network requests, and tracking events recognized by Mearl. Start capture before reproducing the issue on the phone.

### Android Chrome

- Use `tab_open` and `tab_close` to open, reuse, and close Chrome tabs. Chrome may bring newly created tabs to the foreground.
- Android supports `page_hover`, `page_drag`, and native JavaScript dialogs. Read the `dialog.id` from `page_snapshot`, then use `page_press` with `dialogId` and Enter or Escape.
- Android supports Cookie access, response mocks, request-header rules, and page timezone overrides. Rules use the CDP `modifyHeaders` action. `send_request` runs on the Mearl host and can use the phone's Chrome cookies.
- `page_upload` stages files over ADB and assigns the file input; if Android 11+ Scoped Storage blocks the browser from reading the ADB-staged file, it removes the unreachable device copy and falls back to chunked in-page `DataTransfer` staging (up to 32 MiB per selection). On detach, the provider attempts to clean up remaining staged files while the device is reachable. `page_download` requires Chrome to report a completed path in shared Android storage. Mearl retrieves a copy of the download.

### Android App WebView

Use the WebView’s `tabId` for cookies and host requests. Mocks, request-header rules, timezone overrides and file uploads use the app’s debugging context. Uploads stage files through ADB, and the app needs access to the staged path. The app owns WebView creation and system downloads.

### iOS Safari

Web Inspector can attach to Safari and to App WebViews that enable inspection. `tab_open` uses an existing ordinary Safari page to open a foreground tab. `tab_close` closes tabs created by `tab_open` on the current connection. Open the first inspectable page on the phone.

If a new tab redirects before Web Inspector first lists it, `tab_open` may time out. Check `tab_list` before retrying. Close any unconfirmed tab on the phone.

Safari supports cookies, host HTTP requests, response mocks, and request-header rules. Use `tabId` to select the Safari or App cookie store. `set_rule` uses Mearl’s `modifyHeaders` filters and priorities for pages attached to the current Web Inspector connection. With multiple debug tabs, pass the foreground page’s `tabId` when installing a rule. `page_upload` selects files in a web file input, with a limit of 32 MiB per selection.

While connected, the Provider requests that iOS stay out of system idle sleep and stops renewing the request on detach. iOS still manages Auto-Lock, so unlock the phone to resume debugging if the screen locks.

- `page_snapshot` infers text and roles from the DOM. It includes open shadow roots and includes accessible iframe documents in `full` and `dom` modes. A snapshot ref points to the document that owns its element. Take a fresh snapshot after the page replaces an element. The Safari snapshot path does not provide a WebMCP catalog.
- `page_click` in `auto` or `dom` mode accepts CSS selectors, text, `@eN`, and viewport coordinates. Use `clickMode: "touch"` with a CSS selector or `@eN` to send a trusted tap to the selected foreground page.
- `page_drag` in `auto` or `dom` mode sends synthetic events. Use `dragMode: "touch"` with two visible CSS targets or snapshot refs to send a native gesture.
- `page_press` dispatches page keyboard events in `auto` and `dom` modes. Set `pressMode: "keyboard"` for trusted keys on the focused page. If Web Inspector is blocked by a native dialog and the tab's foreground app can be identified, request a `full` snapshot on the same browser ID and tab ID. Click or type into the native refs it returns. After a native action, take a new snapshot.
- `page_hover` sends synthetic mouse events. Safari manages the native pointer state and CSS `:hover`.
- `page_navigate` supports URL navigation, refresh, and `history: "back" | "forward"`. When Safari exposes the adjacent entry, the Provider verifies that entry. Otherwise, it calls the page’s History API and returns the URL and title after observing the traversal. If the result cannot be confirmed, check the current page before retrying.

Trusted input requires a Mac USB connection that supports native iOS control. Touch verifies each selected control in the iPhone accessibility tree. Mearl restores the temporary accessibility labels after the action.

`page_download` can return direct same-origin HTTP(S) attachments and same-origin Blob links. It can also click a download control and return an attachment body that Web Inspector can still read, up to 4 MiB per file. Supply `url` to restrict the expected attachment.

For an attachment handed to Safari system downloads, set `MEARL_IOS_SAFARI_DOWNLOAD_DIRECTORY` in the provider host environment to the absolute path of an [iCloud Drive Downloads folder](https://support.apple.com/en-us/102440) that already syncs to the Mac. Choose a `page_download.timeout` that allows enough time for sync. The provider only copies the newly created file whose name matches the confirmed response, up to 256 MiB. For a file stored only on the iPhone, set `MEARL_IOS_SAFARI_DOWNLOAD_PICKER=1` in the provider host environment. Allow time to select the file, for example with `timeout: 90000`. Safari opens a separate file selection tab. The user authorizes access in the iOS picker, then Web Inspector returns the chosen file in chunks. The original stays on the phone. Safari must expose the isolated blank tab to the debugger. If the inspector does not report an attachment filename, pass a `url` whose path identifies the name.

`set_timezone` changes the JavaScript Date and Intl timezone for the selected tab. Use an IANA timezone or an empty string to restore the device timezone. Native browser UI and the device retain their original timezone. Tab recording is unavailable.

### Native iOS interface

For a physical device, connect a trusted iPhone running iOS 27 or later to a Mac via USB. If Developer Mode is disabled, the Provider tries to reveal the switch before prompting you to turn it on under Settings → Privacy & Security → Developer Mode and confirm after restarting. If the image is missing, the Provider downloads and verifies the Cryptex1 developer image, requests a device-specific signature from Apple, and mounts it over USB. First-time mounting requires network access. The Provider can attach directly when the developer services are already available. For a simulator, use the same actions with its `deviceId`.

```sh
mearl browser_manage --local --timeout 180 --payload '{"operation":"attach","provider":"mobile","providerOptions":{"platform":"ios","nativeApp":true}}'
mearl tab_list --browser '<browserId>'
mearl page_snapshot --browser '<browserId>' --payload '{"tabId":1}'
mearl page_screenshot --browser '<browserId>' --payload '{"tabId":1}' --output screen.png
```

`page_snapshot` reads the iPhone accessibility tree. In portrait orientation, use the current snapshot’s `@eN` references to click controls, or use viewport points for clicks and drags. After taking a screenshot, coordinate input uses screenshot pixels. Use a field ref or `:focus` with `page_type` and set `clearFirst: true` to replace the value. Use `page_press` for common keys and `page_wait` to wait for a control. Use `launch` with `appId` to start an app. Use `attach` with `appId` to connect to the foreground app, or omit `appId` to attach to the device screen. `detach` leaves the App running. `close` can quit an App that the Provider started.

To open an App before controlling the current device screen, pass both `nativeMode: "screen"` and `appId`. The Provider opens the requested App and the instance controls the device screen. Use `detach` to disconnect.

`page_type` uses the system clipboard on a physical iPhone and XCTest typing on a simulator. It confirms the input through the accessibility tree. If the App hides or reformats the text, Mearl may report that it could not confirm the result. Check the screen before retrying.

### Native Android interface

Choose the Android native interface launch form or set `platform: "android"` and `nativeApp: true`. Omit `appId` to attach the screen or supply a package name to target an app. The provider uses authorized ADB over USB or wireless debugging.

Use `tab_list` to obtain the screen tab, then take an accessibility snapshot. The provider supports structured taps and editing, coordinate gestures, scroll, common key events, waits and PNG screenshots. App mode verifies the foreground window before input. Device-screen mode can handle system prompts. ADB text input accepts printable ASCII. Android 13 and later use `input keycombination` for clearing fields and modifier combinations; Android 12 and earlier fall back to `MOVE_END + DEL` key events for `clearFirst`.

### Launch a native app with a URL

The Android and iOS app launch forms have an optional Launch URL field. In the CLI, use `browser_manage launch` and pass `nativeApp: true`, `appId`, and `url` in `providerOptions`.

```sh
mearl browser_manage --local --timeout 180 --payload '{"operation":"launch","provider":"mobile","providerOptions":{"platform":"ios","nativeApp":true,"appId":"com.example.app","url":"exampleapp://detail/123"}}'
```

On Android, use `platform: "android"` and the app's package name as `appId`. On iOS, use the bundle ID. The Provider sends the URL via CoreDevice on a physical iPhone and via `simctl openurl` on a simulator. Pass a complete URL the target app handles. The app also receives the URL when already in the foreground. Its routing determines which page opens. Use a screenshot or snapshot to verify the result.

### Switching between native and web targets

Native and web targets use separate browser IDs. Launch the same native target again to bring its app to the foreground. After switching, use `tab_list` or a fresh snapshot to resolve the tab and refs in the current target. Safari native dialogs can be handled through the iPhone native target when it exposes the relevant controls.

## Install from source

Run these commands from the open-source repository root. Install platform tools separately.

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm build
pnpm pack
npx @mearl/setup provider install '@mearl/provider-mobile@file:/absolute/path/to/mearl-provider-mobile-<version>.tgz'
```

## Acknowledgments

Thanks to [pymobiledevice3](https://github.com/doronz88/pymobiledevice3) and [iphone-cli](https://github.com/HyunSeob/iphone-cli) for reference implementations of iOS device communication, web inspection, and native interactions, to [Pinky](https://github.com/DIYgod/pinky/blob/fc9b5e6ea400/internal/driver/ios/apps.go#L631-L657) for documenting the CoreDevice URL parameter, and to [DeveloperDiskImage](https://github.com/doronz88/DeveloperDiskImage) for mirroring Apple's developer image assets.

[inspect-webkit](https://github.com/EvanBacon/inspect-webkit) provided a reference for the Simulator Web Inspector transport, and [Appium WebDriverAgent](https://github.com/appium/appium-ios/tree/main/packages/webdriveragent) provided a reference for XCTest gestures across displays.
