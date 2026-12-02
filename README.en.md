# Mobile browser Provider

[简体中文](README.md) | [English](README.en.md)

Debug open Android Chrome and iOS Safari pages with Mearl. The phone keeps running the page with its existing signed-in state. Detaching leaves the browser and its tabs open.

USB attachment, JavaScript evaluation, and page screenshots have been verified on a physical iPhone. Android and Wi-Fi remain unverified on physical devices.

## Installation and setup

Use Mearl 3.3 or later. Install the beta from npm:

```sh
npx @mearl/setup provider install @mearl/provider-mobile@beta
```

Install the tools for your platform:

- **Android Chrome**: Install [Android SDK Platform-Tools](https://developer.android.com/tools/releases/platform-tools). For USB, accept the debugging prompt on the phone. On Android 11 or later, use wireless debugging on the same Wi-Fi network and run `adb pair <address:pairing-port>` with the address shown on the phone. If ADB does not automatically connect, run `adb connect <address:connection-port>` with the port on the main Wireless debugging screen. Open the page in Chrome on the phone.
- **iOS Safari**: Follow the [pymobiledevice3 installation guide](https://doronz88.github.io/pymobiledevice3/latest/installation/) and use a version with `webinspector cdp`. Trust the computer over USB, enable Web Inspector in Settings → Apps → Safari → Advanced, then open the page in Safari. For Wi-Fi, [enable network connections](https://webkit.org/blog/15865/webkit-features-in-safari-18-0/#web-inspector) while connected over USB. The device needs to appear in `pymobiledevice3 usbmux list --network --simple`.

If Mearl started from the GUI cannot find a tool, set `MEARL_ANDROID_ADB` or `MEARL_IOS_PYMOBILEDEVICE3` to its absolute executable path in the host environment.

## Browser Manager

Open **Browser Manager → New → Mobile browser** and choose Android Chrome or iOS Safari. If exactly one device is ready, it is selected automatically. The list shows the connection type and flags Android devices awaiting authorization. When you finish debugging, choose **Detach** from the instance menu.

## CLI and agents

Run `mearl mobile --help` for Provider help. `browser_list` returns the device choices shown in the GUI. The workflow runs without a browser extension.

```sh
mearl browser_list --local --payload '{"provider":"mobile","launchForm":{"variant":"android","values":{}}}'
mearl browser_manage --local --payload '{"operation":"attach","provider":"mobile","providerOptions":{"platform":"android","deviceId":"<id from devices>"}}'
mearl tab_list --browser '<browserId from attach>'
mearl page_eval --browser '<browserId from attach>' --payload '{"tabId":12345,"expression":"document.title"}'
mearl browser_manage --browser '<browserId from attach>' --payload '{"operation":"detach"}'
```

Select an enabled option in `discovery.launchForm.inputSchema.properties.deviceId.options` and pass its `value` as `deviceId`. For iPhone set both `variant` and `platform` to `ios`. Omit `deviceId` if exactly one device on the selected platform can be attached. Use the `tabId` returned by `tab_list` for page actions and run `mearl get_capabilities --browser '<browserId>'` to inspect the target's capabilities.

Both platforms offer tab listing, JavaScript evaluation, browser screenshots, and Console and Network diagnostics. Android Chrome also offers page snapshots and page interactions. Use `page_eval` to inspect the DOM on iOS. Start capture before reproducing the issue on the phone, then read the logs and requests.

## Install from source

Run these commands from the open-source repository root. Install platform tools separately.

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm build
pnpm pack
npx @mearl/setup provider install '@mearl/provider-mobile@file:/absolute/path/to/mearl-provider-mobile-<version>.tgz'
```
