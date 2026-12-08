import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { listMuxDevices } from './ios/usb.js';
import { discoverSimulators } from './ios/simulator.js';

export type Platform = 'android' | 'ios';

export interface Phone {
  id: string;
  name: string;
  connection: 'usb' | 'wifi' | 'unknown' | 'simulator';
  status: 'ready' | 'unauthorized' | 'offline';
  booted?: boolean;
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
    en: 'Connect an Android device. Allow USB debugging on the phone or pair over Wi-Fi with adb pair.',
    zh: '请连接 Android 手机，在手机上允许 USB 调试，或通过 adb pair 完成无线配对。',
  },
  ios: {
    en: 'Boot a simulator in Xcode, or connect an iPhone and tap Trust. For Wi-Fi, enable network connections while the phone is connected.',
    zh: '请在 Xcode 中启动模拟器，或连接 iPhone 并点按「信任」。使用 Wi-Fi 前，请在有线连接时开启网络连接。',
  },
};

const androidInstallHelp: Message = {
  en: 'Install Android SDK Platform-Tools and add adb to PATH, or set MEARL_ANDROID_ADB to its path.',
  zh: '请安装 Android SDK Platform-Tools 并将 adb 加入 PATH，或通过 MEARL_ANDROID_ADB 指定路径。',
};

export function executable(_platform: 'android'): string {
  return process.env.MEARL_ANDROID_ADB?.trim() || 'adb';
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
    if (platform === 'android')
      return { platform, devices: parseAdbDevices(await run(executable('android'), ['devices', '-l'])) };

    const devices = new Map<string, Phone>();
    const [simulators, mux] = await Promise.allSettled([discoverSimulators(), listMuxDevices()]);
    const local = simulators.status === 'fulfilled' ? simulators.value : [];
    if (mux.status === 'rejected' && !local.length) throw mux.reason;
    for (const { id, connection } of mux.status === 'fulfilled' ? mux.value : []) {
      if (!devices.has(id) || connection === 'usb')
        devices.set(id, { id, connection, name: 'iPhone / iPad', status: 'ready' });
    }
    return { platform, devices: [...devices.values(), ...local] };
  } catch (error) {
    const missing = platform === 'android' && (error as NodeJS.ErrnoException).code === 'ENOENT';
    return {
      platform,
      devices: [],
      problem: {
        code: missing ? 'TOOL_MISSING' : 'DISCOVERY_FAILED',
        message: missing ? androidInstallHelp : platform === 'ios' ? phoneHelp.ios : {
          en: 'Could not read the device list. Check the connection and authorization, then refresh the device list in Mearl.',
          zh: '未能读取设备列表。请检查设备连接和授权，然后在 Mearl 中刷新设备列表。',
        },
      },
    };
  }
}
