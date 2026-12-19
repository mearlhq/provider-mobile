# Mobile Provider

[![Mearl GitHub Stars](https://img.shields.io/github/stars/mearlhq/mearl?style=social&label=Mearl)](https://github.com/mearlhq/mearl)
[![npm](https://img.shields.io/npm/v/@mearl/provider-mobile?color=2563eb)](https://www.npmjs.com/package/@mearl/provider-mobile)
[![npm downloads](https://img.shields.io/npm/dm/@mearl/provider-mobile?color=2563eb)](https://www.npmjs.com/package/@mearl/provider-mobile)
[![CI](https://github.com/mearlhq/provider-mobile/actions/workflows/ci.yml/badge.svg)](https://github.com/mearlhq/provider-mobile/actions/workflows/ci.yml)
[![License](https://img.shields.io/github/license/mearlhq/provider-mobile?color=64748b)](LICENSE)

[简体中文](README.md) · [English](README.en.md) · [Mearl](https://github.com/mearlhq/mearl/blob/main/README.en.md) · [Installation](https://mearlhq.github.io/mearl/en/installation.html)

Official mobile provider for [Mearl](https://github.com/mearlhq/mearl) to control native Android and iOS apps, and debug Android Chrome, iOS Safari, and inspectable App WebViews. Web pages keep the phone's existing signed-in state, and `detach` leaves the app, browser, and tabs open.

> **Hardware verification**: USB and Wi-Fi attachment, Web Inspector, native iOS 27.3 UI (screenshots, accessibility snapshots, touch authorization), page interactions, debug tabs, cookies, mocks, iframe/shadow DOM snapshots, and file uploads in Safari have been verified on a physical iPhone; native Android UI has been verified on Android 16 over USB and direct Node.js Wi-Fi ADB (without external `adb`) as well as Android 12 over TCP ADB, and Android Chromium debugging and Android App WebViews have been verified on Android 12 over TCP ADB. Android Chrome downloads still need physical-device verification.

## Installation and setup

Requires **Mearl ≥ 3.5.0**. Install from npm:

```sh
npx @mearl/setup provider install @mearl/provider-mobile
```

Prepare platform tools:

- **Android**: USB connections require [Android SDK Platform-Tools](https://developer.android.com/tools/releases/platform-tools) (override path with `MEARL_ANDROID_ADB`) and USB debugging enabled. For wireless debugging, either pass `<ip:port>` (e.g. `192.168.1.20:5555`) directly as `deviceId` or set `MEARL_ANDROID_WIFI_DEVICES` to use the built-in Node.js ADB-over-TCP client (**no external `adb` required**, avoiding macOS `adb` Local Network blocks), or pair/connect via `adb pair` / `adb connect`.
- **Physical iOS**: Connect over USB, trust the computer, keep unlocked, and enable Settings → Apps → Safari → Advanced → Web Inspector (macOS uses system usbmuxd; Linux needs a running usbmuxd). On the first USB attach, Mearl automatically enables `EnableWifiConnections` so subsequent web and iOS 27+ native sessions can run over Wi-Fi; if your network blocks mDNS broadcasts, pass the iPhone IP directly as `deviceId` or set `MEARL_IOS_WIFI_DEVICES`. Native control requires iOS 27+ and Developer Mode.
- **iOS Simulator (macOS)**: Complete Xcode first-run setup and install an iOS Simulator runtime (listed as `Simulator`). `launch` can boot a shut-down simulator (allow `--timeout 120` in CLI); native snapshots and trusted input use Xcode XCTest (requires iOS 17+ simulator; the Runner builds on first use and caches in `~/Library/Caches/mearl/ios-simulator`, allow `--timeout 90`). Native and web connections to one simulator share the test process until the last connection detaches.

## Usage

- **Browser Manager**: Open **Browser Manager → New → Mobile** and pick Android Chrome, iOS Safari, an App WebView, or a native interface (auto-selected when one device is ready); click **Copy browser access address** on a connected instance to open its on-demand localhost live screen in a browser, and choose **Detach** when finished.
- **Embedded live screen in Codex & Antigravity (MCP App)**: Ships a lightweight MCP App server (1 model-visible tool `mobile_screen` + 2 app-only UI tools) with live viewing, refresh, and screenshot copy for all targets, plus direct tap, drag, scroll, and Home/Back controls on native targets:

```sh
mearl-mobile-screen-mcp install             # Register for both Antigravity and Codex
mearl-mobile-screen-mcp install codex       # Codex only
mearl-mobile-screen-mcp install antigravity # Antigravity plugin only
```

- **CLI and agents**: Run `mearl mobile --help` for usage, discover devices via `browser_list` (use `android` for Android, `android-webview` / `ios-webview` for App WebViews, or `nativeApp: true` for native UI), then call `browser_manage` to get a `browserId` (no browser extension required):

```sh
mearl browser_list --local --payload '{"provider":"mobile","launchForm":{"variant":"ios","values":{}}}'
mearl browser_manage --local --payload '{"operation":"launch","provider":"mobile","providerOptions":{"platform":"ios","deviceId":"<deviceId>"}}'
mearl tab_list --browser '<browserId>'
mearl page_navigate --browser '<browserId>' --payload '{"tabId":12345,"url":"https://example.com/"}'
mearl page_snapshot --browser '<browserId>' --payload '{"tabId":12345,"mode":"interactive"}'
mearl browser_manage --browser '<browserId>' --payload '{"operation":"detach"}'
```

Omit `deviceId` when one device is ready; pass `discovery.openOperation` as `operation` when present. If `tab_list` is empty, open a webpage on the phone first. Run `mearl get_capabilities --browser '<browserId>'` to inspect supported actions.

## Platform capabilities overview

| Target | Transport | Key capabilities |
| --- | --- | --- |
| Android Chrome / WebView | USB / wireless ADB + CDP | Tabs, snapshots & interactions, screenshots, logs/requests/tracking, cookies, host requests, mocks, header rules, timezone, uploads/downloads |
| iOS Safari / WebView | USB / Wi-Fi / Simulator Web Inspector | Snapshots & interactions (plus trusted Mac USB / Wi-Fi touch/keyboard), screenshots, logs/requests/tracking, cookies, host requests, mocks, header rules, timezone, uploads/downloads |
| Native Android UI | USB / wireless ADB (no helper APK) | Accessibility `@eN` & coordinate input, scrolling, typing, keys, waits, screenshots, launch with URL |
| Native iOS UI | Mac USB / Wi-Fi (iOS 27+) / Simulator XCTest | Accessibility `@eN` & coordinate input, scrolling, typing, keys, waits, screenshots, launch with URL |

See [platform capabilities and limits](https://github.com/mearlhq/provider-mobile/blob/main/docs/platforms.en.md) for per-platform edge cases, download environment variables (`MEARL_IOS_SAFARI_DOWNLOAD_DIRECTORY` / `MEARL_IOS_SAFARI_DOWNLOAD_PICKER`), native examples, and switching between native and web targets.

## Install from source

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm build
pnpm pack
npx @mearl/setup provider install '@mearl/provider-mobile@file:/absolute/path/to/mearl-provider-mobile-<version>.tgz'
```

## Acknowledgments

Thanks to [pymobiledevice3](https://github.com/doronz88/pymobiledevice3) and [iphone-cli](https://github.com/HyunSeob/iphone-cli) for reference implementations of iOS device communication, web inspection, and native interactions, [Pinky](https://github.com/DIYgod/pinky/blob/fc9b5e6ea400/internal/driver/ios/apps.go#L631-L657) for documenting the CoreDevice URL parameter, [DeveloperDiskImage](https://github.com/doronz88/DeveloperDiskImage) for mirroring Apple's developer image assets, [inspect-webkit](https://github.com/EvanBacon/inspect-webkit) for Simulator Web Inspector transport reference, and [Appium WebDriverAgent](https://github.com/appium/appium-ios/tree/main/packages/webdriveragent) for XCTest gestures across displays.

Source code is available under the [Apache-2.0 license](LICENSE).
