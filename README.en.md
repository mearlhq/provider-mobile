<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://img.alicdn.com/imgextra/i2/O1CN015ikiIKuEsCL2R3g7_!!6000000005216-49-tps-1200-471.webp" />
  <img src="https://img.alicdn.com/imgextra/i3/O1CN01SgEpgZAO8jB2R3g7_!!6000000006918-49-tps-1200-471.webp" width="460" alt="Mearl Mobile Provider" />
</picture>

<h1>Mearl Mobile Provider</h1>

<p><strong>Let AI agents control and debug real Android, iOS &amp; HarmonyOS devices and simulators.</strong></p>

<p>
  <a href="https://github.com/mearlhq/mearl"><img src="https://img.shields.io/github/stars/mearlhq/mearl?style=social&label=Mearl" alt="Mearl GitHub Stars" /></a>
  <a href="https://www.npmjs.com/package/@mearl/provider-mobile"><img src="https://img.shields.io/npm/v/@mearl/provider-mobile?color=2563eb" alt="npm version" /></a>
  <a href="https://www.npmjs.com/package/@mearl/provider-mobile"><img src="https://img.shields.io/npm/dm/@mearl/provider-mobile?color=2563eb" alt="npm downloads" /></a>
  <a href="https://github.com/mearlhq/provider-mobile/actions/workflows/ci.yml"><img src="https://github.com/mearlhq/provider-mobile/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/mearlhq/provider-mobile?color=64748b" alt="Apache-2.0 License" /></a>
</p>

<p>
  <a href="README.md">简体中文</a> ·
  <b>English</b> ·
  <a href="https://github.com/mearlhq/mearl/blob/main/README.en.md">Mearl</a> ·
  <a href="https://mearlhq.github.io/mearl/en/installation.html">Installation</a>
</p>

</div>

Official mobile provider for [Mearl](https://github.com/mearlhq/mearl):

- **Nothing to install on the phone**: No companion APK, WebDriverAgent, or browser extension required. Web sessions keep existing signed-in state, and `detach` leaves apps and tabs as they are.
- **USB & Wi-Fi ready**: iPhone enables Wi-Fi debugging on the first USB attach so you can unplug and work over LAN; Android supports USB and built-in Wi-Fi ADB out of the box.
- **Native, web, and live screen in one flow**: Same Mearl commands across Android/iOS native UI, Safari/Chrome, and App WebViews, with a live screen view in Codex, Antigravity, or your browser.

## Quick start

### 1. Install

Requires [Mearl](https://github.com/mearlhq/mearl) ≥ 3.5.0:

```sh
npx @mearl/setup provider install @mearl/provider-mobile
```

### 2. Hand it to your agent

Connect your phone over USB or local Wi-Fi and ask **Claude Code, Codex, Antigravity, WorkBuddy**, or any Mearl-connected agent. It uses `mearl mobile --help` to discover devices and guide any missing permission:

- "Use Mearl to check my connected phone, reload the current Safari tab, and capture any failing API requests."
- "Open Settings on my phone with Mearl and take a screenshot."
- "Open the live preview for my phone so I can watch and interact with it."
- "Mock the feed API to return an empty list on my phone and verify the empty state."

In **Codex** and **Antigravity**, ask your agent to open the embedded live screen (supports live preview, screenshots, and direct tap/drag/Home/Back on native targets). You can also open **Browser Manager → New → Mobile** to copy a local live-screen link for your browser.

## Platform capabilities overview

| Target | Transport | Key capabilities |
| --- | --- | --- |
| Android Chrome / WebView | USB / Wi-Fi + CDP | Tabs, snapshots & interactions, screenshots, logs/requests/tracking, cookies, host requests, mocks, header rules, timezone, uploads/downloads |
| iOS Safari / WebView | USB / Wi-Fi / Simulator Web Inspector | Snapshots & interactions (plus trusted USB / Wi-Fi touch/keyboard), screenshots, logs/requests/tracking, cookies, host requests, mocks, header rules, timezone, uploads/downloads |
| Native Android UI | USB / Wi-Fi | Accessibility + host OCR `@eN` & coordinate input (tap/double-tap/long-press), vertical & horizontal scrolling, typing (plus ADBKeyboard Unicode/CJK), keys, waits, screenshots, `logcat` logs, launch with URL |
| Native iOS UI | USB / Wi-Fi (iOS 27+) / macOS Simulator XCTest | Accessibility + host OCR `@eN` & coordinate input (tap/double-tap/long-press), vertical & horizontal scrolling, typing, keys, waits, screenshots, `syslog` logs, launch with URL |
| Native HarmonyOS UI | USB / TCP (HDC) | Accessibility + host OCR `@eN` & coordinate input (tap/double-tap/long-press), vertical & horizontal scrolling, native UTF-8/CJK typing, keys, waits, screenshots, `hilog` logs, launch with URL, live preview |

See [platform capabilities and limits](https://github.com/mearlhq/provider-mobile/blob/main/docs/platforms.en.md) for per-platform edge cases, download environment variables, deep-link launches, and switching between native and web targets.

## Reference & troubleshooting

<details>
<summary>First-time device setup by platform (Android / physical iOS / iOS Simulator)</summary>

- **Android**:
  - **Wireless**: Enable Wireless Debugging or a TCP port on the phone, then pass `<ip:port>` (e.g. `192.168.1.20:5555`) as `deviceId` or set `MEARL_ANDROID_WIFI_DEVICES` to connect via the built-in Node.js client (avoids macOS Local Network blocks; standard `adb pair` / `adb connect` also works).
  - **USB**: Enable USB debugging and install [Android SDK Platform-Tools](https://developer.android.com/tools/releases/platform-tools) (override path with `MEARL_ANDROID_ADB`).
- **Physical iOS**: Connect once over USB on a Mac, trust the computer, keep unlocked, and enable Settings → Apps → Safari → Advanced → Web Inspector (Mearl enables `EnableWifiConnections` on first USB attach). Subsequent web and iOS 27+ native sessions work over Wi-Fi; if your network blocks mDNS or you are on Linux/Windows without `usbmuxd`, copy `/var/db/lockdown/<UDID>.plist` from a paired Mac to `~/.mearl/ios-lockdown/<UDID>.plist` (`chmod 600`, overridable via `MEARL_IOS_PAIRING_DIR`), then pass `<UDID>@<IP>` (or `<IP>`) as `deviceId` or set `MEARL_IOS_WIFI_DEVICES`. Native control requires iOS 27+ and Developer Mode.
- **iOS Simulator (macOS)**: Complete Xcode first-run setup and install an iOS Simulator runtime (listed as `Simulator`). `launch` can boot a shut-down simulator (`--timeout 120`); native snapshots and trusted input use Xcode XCTest (requires iOS 17+ simulator; the Runner builds on first use and caches in `~/Library/Caches/mearl/ios-simulator`, allow `--timeout 90`).

</details>

<details>
<summary>Manual CLI commands & install from source</summary>

Run `mearl mobile --help` for full usage. Omit `deviceId` when one device is ready, and run `mearl get_capabilities --browser '<browserId>'` to inspect supported actions:

```sh
mearl browser_list --local --payload '{"provider":"mobile","launchForm":{"variant":"ios","values":{}}}'
mearl browser_manage --local --payload '{"operation":"launch","provider":"mobile","providerOptions":{"platform":"ios","deviceId":"<deviceId>"}}'
mearl tab_list --browser '<browserId>'
mearl page_navigate --browser '<browserId>' --payload '{"tabId":12345,"url":"https://example.com/"}'
mearl page_snapshot --browser '<browserId>' --payload '{"tabId":12345,"mode":"interactive"}'
mearl browser_manage --browser '<browserId>' --payload '{"operation":"detach"}'
```

Install from source:

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm build
pnpm pack
npx @mearl/setup provider install '@mearl/provider-mobile@file:/absolute/path/to/mearl-provider-mobile-<version>.tgz'
```

To register the embedded live screen MCP App (`mobile_screen`) manually for Codex or Antigravity, run `mearl-mobile-screen-mcp install`.

</details>

<details>
<summary>Hardware verification status</summary>

USB and Wi-Fi attachment, Web Inspector, native iOS 27.3 UI (screenshots, accessibility snapshots, touch authorization), page interactions, debug tabs, cookies, mocks, iframe/shadow DOM snapshots, and file uploads in Safari have been verified on a physical iPhone; native Android UI has been verified on Android 16 over USB and built-in Wi-Fi ADB as well as Android 12 over TCP ADB, and Android Chromium debugging and Android App WebViews have been verified on Android 12 over TCP ADB. Android Chrome downloads still need physical-device verification.

</details>

## Acknowledgments

Thanks to [pymobiledevice3](https://github.com/doronz88/pymobiledevice3) and [iphone-cli](https://github.com/HyunSeob/iphone-cli) for reference implementations of iOS device communication, web inspection, and native interactions, [Pinky](https://github.com/DIYgod/pinky/blob/fc9b5e6ea400/internal/driver/ios/apps.go#L631-L657) for documenting the CoreDevice URL parameter, [DeveloperDiskImage](https://github.com/doronz88/DeveloperDiskImage) for mirroring Apple's developer image assets, [inspect-webkit](https://github.com/EvanBacon/inspect-webkit) for Simulator Web Inspector transport reference, and [Appium WebDriverAgent](https://github.com/appium/appium-ios/tree/main/packages/webdriveragent) for XCTest gestures across displays.

Source code is available under the [Apache-2.0 license](LICENSE).
