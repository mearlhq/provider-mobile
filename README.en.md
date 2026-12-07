# Mobile browser Provider

[简体中文](README.md) | [English](README.en.md)

Open and debug Android Chrome and iOS Safari with Mearl. The phone keeps running the page with its existing signed-in state. Detaching leaves the browser and its tabs open.

USB attachment, basic page interactions, opening and closing debug tabs, cookies, mocks, iframe and shadow DOM snapshots, and selecting upload files in Safari have been verified on a physical iPhone. Android WebViews and transfers have simulated coverage. Android hardware and both Wi-Fi paths still need physical-device verification.

## Installation and setup

Use Mearl 3.3 or later. Install from npm:

```sh
npx @mearl/setup provider install @mearl/provider-mobile
```

Install the tools for your platform:

- **Android Chrome**: Install [Android SDK Platform-Tools](https://developer.android.com/tools/releases/platform-tools). For USB, accept the debugging prompt on the phone. On Android 11 or later, use wireless debugging on the same Wi-Fi network and run `adb pair <address:pairing-port>` with the address shown on the phone. If ADB does not automatically connect, run `adb connect <address:connection-port>` with the port on the main Wireless debugging screen.
- **iOS Safari / App WebView**: Connect over USB, trust the computer on the iPhone, enable Web Inspector in Settings → Apps → Safari → Advanced, and keep the phone unlocked. Apps must make their WebViews inspectable. macOS uses the system usbmuxd. Linux requires a running usbmuxd. For Wi-Fi, [enable network connections](https://webkit.org/blog/15865/webkit-features-in-safari-18-0/#web-inspector) over USB first. The device must appear in the local usbmuxd device list.

If adb is installed in a custom location, set `MEARL_ANDROID_ADB` to its absolute path.

## Browser Manager

Open **Browser Manager → New → Mobile browser** and choose Android Chrome, iOS Safari, or App WebView for the relevant platform. If exactly one device is ready, it is selected automatically. The list shows the connection type and flags Android devices awaiting authorization. Open the app's page on the phone before connecting to its WebView. When you finish debugging, choose **Detach** from the instance menu.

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

For an Android App WebView, query the `android-webview` launch form and pass the selected `deviceId` in `launchForm.values`. Select a target from `inputSchema.properties.webview.options`, then pass `platform: "android"`, `deviceId`, and `webview` in `providerOptions`. The app must enable WebView debugging. `tab_list` reports the app identity when available.

For an open iOS App WebView, choose the `ios-webview` launch form or pass `platform: "ios"` and `attachExisting: true` in `providerOptions` to keep the app in the foreground.

If `tab_list` is empty, open a webpage on the phone and list tabs again. An empty Safari tab list includes a `hint` to unlock the iPhone, enable Web Inspector, and open a webpage. You can leave Developer Mode off when debugging ordinary Safari pages through Web Inspector.

## Debugging capabilities

Both platforms offer navigation, snapshots, clicks, drags, key presses, typing, scrolling, waits, JavaScript evaluation, and page screenshots. Use `page_frames` to list iframes and `page_inspect` to inspect layout and styles by CSS selector or snapshot `@eN` reference. Use `run_actions` to execute supported steps in order, with or without a Mearl control session. The batch stops at the first failed step.

`get_logs`, `get_requests`, and `get_events` query the console, network requests, and tracking events recognized by Mearl. Start capture before reproducing the issue on the phone.

### Android Chrome

- Use `tab_open` and `tab_close` to open, reuse, and close Chrome tabs. Chrome may bring newly created tabs to the foreground.
- Android supports `page_hover`, `page_drag`, and native JavaScript dialogs. Read the `dialog.id` from `page_snapshot`, then use `page_press` with `dialogId` and Enter or Escape.
- Android supports Cookie access, response mocks, request-header rules, and page timezone overrides. Rules use the CDP `modifyHeaders` action. `send_request` runs on the Mearl host and can use the phone's Chrome cookies.
- `page_upload` stages files over ADB and assigns the file input. On detach, the provider attempts to clean up staged files while the device is reachable. `page_download` requires Chrome to report a completed path in shared Android storage. Mearl retrieves a copy of the download.

### iOS Safari

Web Inspector can attach to Safari and to App WebViews that enable inspection. `tab_open` uses an existing ordinary Safari page to open a foreground tab. `tab_close` closes tabs created by `tab_open` on the current connection. Open the first inspectable page on the phone.

If a new tab redirects before Web Inspector first lists it, `tab_open` may time out. Check `tab_list` before retrying. Close any unconfirmed tab on the phone.

Safari supports cookies, host HTTP requests, response mocks, and CDP request-header rules. Use `tabId` to select the Safari or App cookie store. `page_upload` selects files in a web file input, with a limit of 32 MiB per selection.

While connected, the Provider requests that iOS stay out of system idle sleep and stops renewing the request on detach. iOS still manages Auto-Lock, so unlock the phone to resume debugging if the screen locks.

- `page_snapshot` infers text and roles from the DOM. It includes open shadow roots and includes accessible iframe documents in `full` and `dom` modes. A snapshot ref points to the document that owns its element. Take a fresh snapshot after the page replaces an element. The Safari snapshot path does not provide a WebMCP catalog.
- `page_click` accepts CSS selectors, text, `@eN`, and viewport coordinates. Web Inspector synthesizes input in the page, so use `clickMode: "auto"` or `"dom"`. Clicks that require a trusted mouse or touch event (`isTrusted`) are unavailable.
- `page_drag` accepts CSS selectors, `@eN`, and viewport coordinates. Its `auto` and `dom` modes dispatch synthetic touch and pointer events. Complete gestures that require trusted input or native drag-and-drop on the phone.
- `page_press` dispatches page keyboard events in `auto` and `dom` modes. Use the phone for trusted keyboard input or native dialogs.
- `page_hover` sends synthetic mouse events. Safari manages the native pointer state and CSS `:hover`.
- `page_navigate` supports URL navigation, refresh, and `history: "back" | "forward"`. When Safari exposes the adjacent entry, the Provider verifies that entry. Otherwise, it calls the page’s History API and returns the URL and title after observing the traversal. If the result cannot be confirmed, check the current page before retrying.

Tab recording is unavailable on both platforms. Safari also lacks system download transfer and timezone overrides. Run `get_capabilities` to see the actions exposed by the current connection.

### Native iOS interface

Connect a trusted iPhone running iOS 27 or later to a Mac via USB. Native control uses Developer Mode and a compatible developer image. If Developer Mode is disabled, the Provider tries to reveal the switch before prompting you to turn it on under Settings → Privacy & Security → Developer Mode and confirm after restarting.

```sh
mearl browser_manage --local --payload '{"operation":"launch","provider":"mobile","providerOptions":{"platform":"ios","nativeApp":true}}'
mearl tab_list --browser '<browserId>'
mearl page_snapshot --browser '<browserId>' --payload '{"tabId":1}'
mearl page_screenshot --browser '<browserId>' --payload '{"tabId":1}' --output screen.png
```

`page_snapshot` reads the iPhone accessibility tree. In portrait orientation, use the current snapshot’s `@eN` references to click controls, or use viewport points for clicks and drags. After taking a screenshot, coordinate input uses screenshot pixels. Use `page_type` with `selector` set to `:focus` to type into an active input. Supply `appId` to launch and attach to an App, or use `attachExisting: true` for the specified foreground App. `detach` leaves the App running. `close` can quit an App that the Provider started.

To open an App before controlling the current device screen, pass both `nativeMode: "screen"` and `appId`. CoreDevice opens the requested App and the instance controls the device screen. Use `detach` to disconnect.

`page_type` temporarily uses the system clipboard and confirms the input through the accessibility tree. If the App hides or reformats the text, Mearl may report that it could not confirm the result. Check the screen before retrying.

## Install from source

Run these commands from the open-source repository root. Install platform tools separately.

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm build
pnpm pack
npx @mearl/setup provider install '@mearl/provider-mobile@file:/absolute/path/to/mearl-provider-mobile-<version>.tgz'
```

## Acknowledgments

Thanks to [pymobiledevice3](https://github.com/doronz88/pymobiledevice3) and [iphone-cli](https://github.com/HyunSeob/iphone-cli) for reference implementations of iOS device communication, web inspection, and native interactions.
