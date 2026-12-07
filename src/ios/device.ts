import { fileURLToPath } from 'node:url';
import { PageActionPreconditionError } from '@mearl/browser-core';
import type { Discovery, Phone } from '../devices.js';
import { IosAccessibility } from './accessibility.js';
import { NativeAppService, NativeTouch, pasteboardService, screenshotService, type NativeProcess } from './core-device.js';
import { DeviceTunnel } from './tunnel.js';
import { Lockdown, listUsbDevices } from './usb.js';
import { pasteViaClipboard } from './clipboard.js';
import { DeviceServices } from './xpc.js';

export const nativePhoneHelp = {
  en: 'Connect an unlocked iPhone running iOS 27 or later by USB and tap Trust on the iPhone.',
  zh: '请通过 USB 连接运行 iOS 27 或更新版本的 iPhone，解锁后在手机上点按「信任」。',
};

export async function discoverNativePhones(): Promise<Discovery> {
  if (process.platform !== 'darwin') return { platform: 'ios', devices: [], problem: {
    code: 'DISCOVERY_FAILED',
    message: { en: 'Native iPhone control currently requires macOS.', zh: 'iPhone 原生界面控制目前需要 macOS。' },
  } };
  try {
    const devices: Phone[] = (await listUsbDevices()).map(({ id }) =>
      ({ id, name: 'iPhone / iPad', connection: 'usb', status: 'ready' }));
    return { platform: 'ios', devices };
  } catch {
    return { platform: 'ios', devices: [], problem: { code: 'DISCOVERY_FAILED', message: nativePhoneHelp } };
  }
}

const coreProxy = 'com.apple.internal.devicecompute.CoreDeviceProxy';
const requiredServices = [
  'com.apple.accessibility.axAuditDaemon.remoteAXService',
  'com.apple.coredevice.displayservice',
  'com.apple.coredevice.hid.universalhidservice',
];

export class IosDevice {
  readonly ax: IosAccessibility;
  readonly apps: NativeAppService;
  readonly canScreenshot: boolean;
  readonly canType: boolean;

  private constructor(private readonly lockdown: Lockdown, private readonly services: DeviceServices) {
    this.ax = new IosAccessibility(services);
    this.apps = new NativeAppService(services);
    this.canScreenshot = services.has(screenshotService);
    this.canType = services.has(pasteboardService);
  }

  static async open(phone: Phone, signal: AbortSignal) {
    if (process.platform !== 'darwin' || phone.connection !== 'usb')
      throw new PageActionPreconditionError('Native iPhone control requires a USB connection to a Mac.');
    const device = (await listUsbDevices(signal)).find(device => device.id === phone.id);
    if (!device) throw new PageActionPreconditionError(nativePhoneHelp.en);
    const lockdown = await Lockdown.open(device, signal);
    let tunnel: DeviceTunnel | undefined;
    try {
      const version = await lockdown.value('ProductVersion', signal);
      if (typeof version !== 'string' || !(Number(version.split('.')[0]) >= 27))
        throw new PageActionPreconditionError('Native iPhone control requires iOS 27 or later.');
      const enabled = await lockdown.value('DeveloperModeStatus', signal, 'com.apple.security.mac.amfi');
      if (enabled !== true) {
        const revealed = await lockdown.revealDeveloperMode(signal).catch(() => false);
        throw new PageActionPreconditionError(`${revealed ? 'The Developer Mode switch was revealed. ' : ''}On the iPhone, open Settings → Privacy & Security → Developer Mode, enable it, and confirm after restarting.`);
      }
      try { tunnel = await DeviceTunnel.open(await lockdown.service(coreProxy, signal), signal); }
      catch (error) {
        throw new PageActionPreconditionError('Could not open the iPhone developer tunnel. Unlock the iPhone, confirm Developer Mode, and reconnect.', { cause: error });
      }
      const services = await DeviceServices.discover(tunnel, signal);
      if (requiredServices.some(name => !services.has(name)))
        throw new PageActionPreconditionError('The iPhone does not offer the native accessibility and touch services. Mount a Developer Disk Image compatible with its iOS version.');
      return new IosDevice(lockdown, services);
    } catch (error) {
      tunnel?.close();
      lockdown.close();
      throw error;
    }
  }

  active() { return this.services.tunnel.active; }

  async locked() {
    const name = 'com.apple.mobile.notification_proxy.remote';
    if (!this.services.has(name)) return undefined;
    const signal = AbortSignal.timeout(900);
    try {
      const service = await this.services.xpc(name, signal);
      try {
        const state = await service.request({ Command: 'GetNotificationState',
          Name: 'com.apple.springboard.lockstate' }, signal);
        if (state.Command === 'RelayNotificationState' && Number(state.Status ?? 0) === 0)
          return Number(state.State) !== 0;
      } finally { service.close(); }
    } catch { /* The lock-state query is optional on earlier iOS 27 releases. */ }
    return undefined;
  }

  touch(signal: AbortSignal) { return NativeTouch.open(this.services, signal); }

  paste(text: string, signal: AbortSignal, keyboard: () => Promise<void>) {
    return pasteViaClipboard(this.services, text, signal, keyboard);
  }

  async appProcesses(bundleId: string, signal: AbortSignal) {
    const directory = await this.lockdown.appPath(bundleId, signal);
    if (!directory) throw new PageActionPreconditionError(`The iPhone does not have ${bundleId} installed.`);
    return (await this.apps.processes(signal)).filter(process => belongsTo(process, bundleId, directory));
  }

  close() {
    this.ax.close();
    this.services.close();
    this.lockdown.close();
  }
}

function belongsTo(process: NativeProcess, bundleId: string, directory: string) {
  if (process.bundleId !== undefined) return process.bundleId === bundleId;
  if (!process.path) return false;
  let path: string;
  try { path = process.path.startsWith('file:') ? fileURLToPath(process.path) : process.path; }
  catch { return false; }
  const normalize = (value: string) => value.replace(/^\/private(?=\/var\/)/, '').replace(/\/$/, '');
  const prefix = normalize(directory) + '/';
  const target = normalize(path);
  return target.startsWith(prefix) && !target.slice(prefix.length).includes('/');
}
