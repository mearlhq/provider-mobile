import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { listConfiguredAndroidWifiDevices } from './android-tcp.js';
import { listConfiguredWifiDevices, listMuxDevices } from './ios/usb.js';
import { discoverSimulators } from './ios/simulator.js';

export type Platform = 'android' | 'ios' | 'harmony';

export interface Phone {
  id: string;
  name: string;
  connection: 'usb' | 'wifi' | 'unknown' | 'simulator';
  status: 'ready' | 'unauthorized' | 'offline';
  booted?: boolean;
  host?: string;
}

export interface Message {
  en: string;
  zh: string;
}

export interface Discovery {
  platform: Platform;
  devices: Phone[];
  problem?: { code: 'TOOL_MISSING' | 'DISCOVERY_FAILED'; message: Message };
}

export type RunCommand = (file: string, args: string[], env?: NodeJS.ProcessEnv) => Promise<string>;

const exec = promisify(execFile);
export const runCommand: RunCommand = async (file, args, env) =>
  (await exec(file, args, { timeout: 5_000, maxBuffer: 512 * 1024, windowsHide: true, env })).stdout;

export const phoneHelp: Record<Platform, Message> = {
  android: {
    en: 'Connect an Android device over USB, pair over Wi-Fi with adb pair, or pass its IP:port (for example 192.168.1.20:5555) via deviceId or MEARL_ANDROID_WIFI_DEVICES.',
    zh: '请通过 USB 连接 Android 手机，或通过 adb pair 无线配对，或通过 deviceId / MEARL_ANDROID_WIFI_DEVICES 直接传入手机 IP:端口（如 192.168.1.20:5555）。',
  },
  ios: {
    en: 'Boot a simulator in Xcode (macOS), or connect an iPhone over USB or Wi-Fi and tap Trust. On non-macOS or when mDNS is blocked, copy the paired <UDID>.plist to ~/.mearl/ios-lockdown/ (or MEARL_IOS_PAIRING_DIR) and pass <UDID>@<IP> or <IP> via deviceId or MEARL_IOS_WIFI_DEVICES.',
    zh: '请在 Xcode 中启动模拟器（macOS），或通过 USB / Wi-Fi 连接已信任的 iPhone。在非 macOS 或局域网屏蔽 mDNS 时，请将已配对的 <UDID>.plist 放到 ~/.mearl/ios-lockdown/（或 MEARL_IOS_PAIRING_DIR），并通过 deviceId 或 MEARL_IOS_WIFI_DEVICES 传入 <UDID>@<IP> 或 <IP>。',
  },
  harmony: {
    en: 'Connect a HarmonyOS device over USB with USB debugging enabled, or connect over TCP with hdc tconn <IP:port>.',
    zh: '请通过 USB 连接开启调试的 HarmonyOS 设备，或通过 hdc tconn <IP:端口> 建立无线连接。',
  },
};

const androidInstallHelp: Message = {
  en: 'Install Android SDK Platform-Tools and add adb to PATH, or set MEARL_ANDROID_ADB to its path.',
  zh: '请安装 Android SDK Platform-Tools 并将 adb 加入 PATH，或通过 MEARL_ANDROID_ADB 指定路径。',
};

const harmonyInstallHelp: Message = {
  en: 'Install HarmonyOS Command Line Tools (hdc) and add hdc to PATH, or set MEARL_HARMONY_HDC to its path.',
  zh: '请安装 HarmonyOS 命令行工具并将 hdc 加入 PATH，或通过 MEARL_HARMONY_HDC 指定路径。',
};

export function executable(platform: 'android' | 'harmony'): string {
  if (platform === 'harmony') return process.env.MEARL_HARMONY_HDC?.trim() || 'hdc';
  return process.env.MEARL_ANDROID_ADB?.trim() || 'adb';
}

export function parseHdcTargets(output: string): Phone[] {
  const lines = output.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const devices: Phone[] = [];
  for (const line of lines) {
    if (line === '[Empty]' || /^fail/i.test(line)) continue;
    const fields = line.split(/\s+/);
    const id = fields[0];
    if (!id) continue;
    const transport = (fields[1] ?? '').toUpperCase();
    const rawState = (fields[2] ?? 'Connected').toLowerCase();
    const connection: Phone['connection'] = transport === 'TCP' || /:\d+$/.test(id)
      ? 'wifi'
      : transport === 'USB'
        ? 'usb'
        : 'usb';
    const status: Phone['status'] = rawState === 'connected'
      ? 'ready'
      : rawState === 'unauthorized'
        ? 'unauthorized'
        : 'offline';
    devices.push({ id, name: 'HarmonyOS', connection, status });
  }
  return devices;
}

export function parseAdbDevices(output: string): Phone[] {
  const lines = output.split(/\r?\n/);
  const header = lines.findIndex(line => line.trim() === 'List of devices attached');
  if (header < 0) throw new Error('Missing adb devices header');
  return lines.slice(header + 1).flatMap(line => {
    const fields = line.trim().split(/\s+/);
    const [id, state] = fields;
    if (!id || !state || id.startsWith('*')) return [];
    const mode = fields.some(field => field.startsWith('usb:'))
      ? 'usb'
      : /:\d+$|\._adb-tls-connect\._tcp\.?$/i.test(id)
        ? 'wifi'
        : id.startsWith('emulator-')
          ? 'unknown'
          : 'usb';
    const model = fields.find(field => field.startsWith('model:'))?.slice(6);
    return [
      {
        id,
        name: model?.replaceAll('_', ' ') || 'Android',
        connection: mode,
        status:
          state === 'device' ? 'ready' : state === 'unauthorized' ? 'unauthorized' : 'offline',
      },
    ];
  });
}

export async function discoverPhones(
  platform: Platform,
  run: RunCommand = runCommand,
): Promise<Discovery> {
  try {
    if (platform === 'android') {
      const [adbResult, wifiResult] = await Promise.allSettled([
        run(executable('android'), ['devices', '-l']).then(parseAdbDevices),
        listConfiguredAndroidWifiDevices(),
      ]);
      const wifiConfigured: Phone[] = wifiResult.status === 'fulfilled'
        ? wifiResult.value.map(({ id, name, host }) => ({ id, name, connection: 'wifi', status: 'ready', host }))
        : [];
      if (adbResult.status === 'rejected' && !wifiConfigured.length) throw adbResult.reason;
      const devices = new Map<string, Phone>();
      for (const device of adbResult.status === 'fulfilled' ? adbResult.value : []) {
        devices.set(device.id, device);
      }
      for (const device of wifiConfigured) {
        if (!devices.has(device.id)) devices.set(device.id, device);
      }
      return { platform, devices: [...devices.values()] };
    }

    if (platform === 'harmony') {
      const output = await run(executable('harmony'), ['list', 'targets', '-v']);
      const devices = parseHdcTargets(output);
      await Promise.all(devices.map(async device => {
        if (device.status !== 'ready') return;
        const model = await run(executable('harmony'), ['-t', device.id, 'shell', 'param get const.product.model']).catch(() => '');
        const trimmed = model.trim();
        if (trimmed && !/fail|error|unknown/i.test(trimmed)) device.name = trimmed;
      }));
      return { platform, devices };
    }

    const devices = new Map<string, Phone>();
    const [simulators, mux, configured] = await Promise.allSettled([
      discoverSimulators(),
      listMuxDevices(),
      listConfiguredWifiDevices(),
    ]);
    const local = simulators.status === 'fulfilled' ? simulators.value : [];
    const wifiConfigured = configured.status === 'fulfilled' ? configured.value : [];
    if (mux.status === 'rejected' && !local.length && !wifiConfigured.length) throw mux.reason;
    for (const { id, connection, name, host } of mux.status === 'fulfilled' ? mux.value : []) {
      if (!devices.has(id) || connection === 'usb')
        devices.set(id, { id, connection, name: name ?? 'iPhone / iPad', status: 'ready', ...(host ? { host } : {}) });
    }
    for (const { id, connection, name, host } of wifiConfigured) {
      if (!devices.has(id))
        devices.set(id, { id, connection, name: name ?? 'iPhone / iPad', status: 'ready', ...(host ? { host } : {}) });
    }
    return { platform, devices: [...devices.values(), ...local] };
  } catch (error) {
    const missing = (platform === 'android' || platform === 'harmony') && (error as NodeJS.ErrnoException).code === 'ENOENT';
    return {
      platform,
      devices: [],
      problem: {
        code: missing ? 'TOOL_MISSING' : 'DISCOVERY_FAILED',
        message: missing ? (platform === 'harmony' ? harmonyInstallHelp : androidInstallHelp) : platform === 'ios' ? phoneHelp.ios : {
          en: 'Could not read the device list. Check the connection and authorization, then refresh the device list in Mearl.',
          zh: '未能读取设备列表。请检查设备连接和授权，然后在 Mearl 中刷新设备列表。',
        },
      },
    };
  }
}
