import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';

export type Platform = 'android' | 'ios';

export interface Phone {
  id: string;
  name: string;
  connection: 'usb' | 'wifi' | 'unknown';
  status: 'ready' | 'unauthorized' | 'offline';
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
    en: 'Connect the iPhone and tap Trust. For Wi-Fi, enable network connections while the phone is connected.',
    zh: '请连接 iPhone 并在手机上点按「信任」。使用 Wi-Fi 前，请在有线连接时开启网络连接。',
  },
};

const installHelp: Record<Platform, Message> = {
  android: {
    en: 'Install Android SDK Platform-Tools and add adb to PATH, or set MEARL_ANDROID_ADB to its path.',
    zh: '请安装 Android SDK Platform-Tools 并将 adb 加入 PATH，或通过 MEARL_ANDROID_ADB 指定路径。',
  },
  ios: {
    en: 'Install pymobiledevice3 with pipx install pymobiledevice3 and put it on PATH, or set MEARL_IOS_PYMOBILEDEVICE3.',
    zh: '请执行 pipx install pymobiledevice3 并确认命令在 PATH 中，或通过 MEARL_IOS_PYMOBILEDEVICE3 指定路径。',
  },
};

export function executable(platform: Platform): string {
  return platform === 'android'
    ? process.env.MEARL_ANDROID_ADB?.trim() || 'adb'
    : process.env.MEARL_IOS_PYMOBILEDEVICE3?.trim() || 'pymobiledevice3';
}

export function iosToolEnvironment(): NodeJS.ProcessEnv {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !name.startsWith('PYMOBILEDEVICE3_') || name === 'PYMOBILEDEVICE3_USBMUX',
    ),
  );
  if (process.platform !== 'win32') {
    // GUI-launched providers may lack the default pipx and uv executable directory.
    env.PATH = [env.PATH ?? '/usr/bin:/bin', join(homedir(), '.local', 'bin')].filter(Boolean).join(delimiter);
  }
  return env;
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

function iosIds(output: string): string[] {
  const values: unknown = JSON.parse(output);
  if (
    !Array.isArray(values) ||
    !values.every(id => typeof id === 'string' && /^[\da-f-]+$/i.test(id))
  )
    throw new Error('Unexpected pymobiledevice3 device list');
  return values;
}

export async function discoverPhones(
  platform: Platform,
  run: RunCommand = runCommand,
): Promise<Discovery> {
  try {
    const tool = executable(platform);
    if (platform === 'android')
      return { platform, devices: parseAdbDevices(await run(tool, ['devices', '-l'])) };

    const env = iosToolEnvironment();
    const [usb, wifi] = await Promise.all(
      (['usb', 'network'] as const).map(async connection =>
        iosIds(await run(tool, ['usbmux', 'list', `--${connection}`, '--simple'], env)),
      ),
    );
    const devices: Phone[] = [...new Set([...usb, ...wifi])].map(id => ({
      id,
      name: 'iPhone / iPad',
      connection: usb.includes(id) ? 'usb' : 'wifi',
      status: 'ready',
    }));
    return { platform, devices };
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === 'ENOENT';
    return {
      platform,
      devices: [],
      problem: {
        code: missing ? 'TOOL_MISSING' : 'DISCOVERY_FAILED',
        message: missing
          ? installHelp[platform]
          : {
              en: 'Could not read the device list. Check the connection and authorization, then refresh the device list in Mearl.',
              zh: '未能读取设备列表。请检查设备连接和授权，然后在 Mearl 中刷新设备列表。',
            },
      },
    };
  }
}
