import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import type { Phone } from '../devices.js';
import type { NativeProcess } from './core-device.js';

const exec = promisify(execFile);
const simulatorId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export const safariBundle = 'com.apple.mobilesafari';

export async function simctl(args: string[], signal?: AbortSignal) {
  return (await exec('/usr/bin/xcrun', ['simctl', ...args], {
    signal, timeout: args[0] === 'bootstatus' ? 120_000 : 30_000, maxBuffer: 32 * 1024 * 1024, encoding: 'buffer',
  })).stdout;
}

export async function discoverSimulators(minimumMajor = 0): Promise<Phone[]> {
  if (process.platform !== 'darwin') return [];
  try {
    const { devices } = JSON.parse((await simctl(['list', 'devices', 'available', '-j'], AbortSignal.timeout(5000))).toString()) as {
      devices: Record<string, { name: string; udid: string; state: string; isAvailable: boolean }[]>;
    };
    return Object.entries(devices).filter(([runtime]) => {
      const version = /^com\.apple\.CoreSimulator\.SimRuntime\.iOS-(\d+)/.exec(runtime)?.[1];
      return version !== undefined && Number(version) >= minimumMajor;
    })
      .flatMap(([, entries]) => entries.filter(device => device.isAvailable && simulatorId.test(device.udid)
        && (device.state === 'Booted' || device.state === 'Shutdown'))
        .map(device => ({ id: device.udid, name: device.name, connection: 'simulator' as const,
          status: 'ready' as const, booted: device.state === 'Booted' })));
  } catch { return []; }
}

export async function bootSimulator(phone: Phone, signal: AbortSignal) {
  if (phone.connection === 'simulator' && phone.booted === false)
    await simctl(['bootstatus', phone.id, '-b'], signal);
}

export async function simulatorProcesses(id: string, signal: AbortSignal) {
  const apps: NativeProcess[] = [];
  const output = await simctl(['spawn', id, 'launchctl', 'list'], signal);
  for (const line of output.toString().split(/\r?\n/)) {
    const [pid, , service] = line.trim().split(/\s+/);
    if (!/^[1-9]\d*$/.test(pid) || !service) continue;
    const bundleId = service === 'com.apple.SpringBoard' ? 'com.apple.springboard'
      : /^UIKitApplication:([^[]+)\[/.exec(service)?.[1];
    if (bundleId && bundleId !== 'org.mearl.SimulatorControl.xctrunner') apps.push({ pid: Number(pid), bundleId });
  }
  return apps.sort((left, right) => right.pid - left.pid);
}

export async function simulatorInspectorSocket(id: string, signal: AbortSignal) {
  if (!simulatorId.test(id)) throw new Error('Invalid iOS Simulator identifier.');
  const label = `com.apple.CoreSimulator.SimDevice.${id.toUpperCase()}`;
  while (!signal.aborted) {
    const { stdout } = await exec('/bin/launchctl', ['list'], { signal, maxBuffer: 512 * 1024 });
    const row = stdout.split('\n').map(line => line.split(/\s+/)).find(fields => fields[2] === label);
    const pid = row?.[0];
    if (pid && /^[1-9]\d*$/.test(pid)) {
      const sockets = await exec('/usr/sbin/lsof', ['-a', '-p', pid, '-U', '-Fn'], { signal }).catch(() => undefined);
      const paths = new Set(sockets?.stdout.split('\n').filter(line =>
        /^n\/(?:private\/)?(?:var\/)?tmp\/com\.apple\.launchd\.[^/]+\/com\.apple\.webinspectord_sim\.socket$/.test(line))
        .map(line => line.slice(1)));
      if (paths.size === 1) return [...paths][0];
    }
    await delay(250, undefined, { signal });
  }
  signal.throwIfAborted();
  throw new Error('The booted simulator does not expose a Web Inspector socket.');
}
