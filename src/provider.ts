import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { promisify } from 'node:util';
import {
  isBrowserCapabilityAction,
  isPageActAction,
  PageActionPreconditionError,
  runActionBatch,
  splitObservedActionPayload,
  type RunActionsParams,
} from '@mearl/browser-core';
import {
  createProviderServer,
  type BrowserProviderOpenOperation,
  type BrowserProviderDefinition,
  type JsonObject,
  type ProviderAccess,
  type ProviderAction,
  type ProviderBrowser,
  type ProviderActionContext,
  type ProviderLaunchForm,
  type ProviderPackageMetadata,
  type ProviderStringSchema,
} from '@mearl/provider';
import { parseAndroidWifiSpec, probeAndroidWifiDevice, runAndroidTcpCommand } from './android-tcp.js';
import { discoverPhones, executable, phoneHelp, type Discovery, type Message, type Phone, type Platform } from './devices.js';
import { discoverAndroidWebViews, type AndroidWebView } from './android-webviews.js';
import { AdbFiles } from './adb-files.js';
import { launchPhoneBrowser } from './browser-launch.js';
import { SafariActions, type SafariNativeAccess } from './safari-actions.js';
import { IosNative, type IosNativeMode } from './ios-native.js';
import { AndroidNative, type AndroidUrlIntent } from './android-native.js';
import { HarmonyNative } from './harmony-native.js';
import { discoverNativePhones, nativePhoneHelp } from './ios/device.js';
import { simctl } from './ios/simulator.js';
import { parseWifiDeviceSpec, probeWifiIosDevice } from './ios/usb.js';
import {
  MobileScreenServer,
  parseImageDimensions,
  type CapturedScreenImage,
  type ScreenActionRequest,
  type ScreenTargetController,
} from './screen-server.js';
import {
  openBrowserConnection,
  openDebugLink,
  probeLink,
  type BrowserConnection,
  type DebugLink,
} from './transport.js';

const execFileAsync = promisify(execFile);

function readProviderUrlIntent(
  platform: Platform, activity: unknown, categories: unknown, url: unknown,
): AndroidUrlIntent | undefined {
  if (activity === undefined && categories === undefined) return;
  if (platform !== 'android') {
    throw new PageActionPreconditionError('activity and categories are only supported for Android URL launches.');
  }
  if (url === undefined) {
    throw new PageActionPreconditionError('activity and categories require url when launching an Android App.');
  }
  if (activity !== undefined && (typeof activity !== 'string' || !activity.trim())) {
    throw new PageActionPreconditionError('activity must be a non-empty string.');
  }
  if (categories !== undefined) {
    if (!Array.isArray(categories) || categories.length === 0 || categories.length > 8) {
      throw new PageActionPreconditionError('categories must be a non-empty array of at most 8 strings.');
    }
    for (const category of categories) {
      if (typeof category !== 'string' || !category.trim()) {
        throw new PageActionPreconditionError('Each intent category must be a non-empty string.');
      }
    }
  }
  return {
    ...(typeof activity === 'string' ? { activity: activity.trim() } : {}),
    ...(Array.isArray(categories) ? { categories: categories.map(category => String(category).trim()) } : {}),
  };
}

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
  version: string;
  mearl: { provider: ProviderPackageMetadata };
};
const metadata = manifest.mearl.provider;
const initialForm = metadata.browserType.launchForm!;
const deviceField = initialForm.inputSchema.properties.deviceId as ProviderStringSchema;
const supportedActions = [
  'browser_release',
  'tab_list',
  'page_navigate',
  'page_eval',
  'page_screenshot',
  'capture_checkpoint',
  'tab_checkpoint',
  'get_logs',
  'get_requests',
  'get_events',
  'page_snapshot',
  'page_frames',
  'page_inspect',
  'page_click',
  'page_drag',
  'page_press',
  'page_type',
  'page_scroll',
  'page_wait',
  'run_actions',
] satisfies ProviderAction[];

const androidActions = [
  ...supportedActions,
  'tab_open',
  'tab_close',
  'page_hover',
  'get_cookie',
  'set_cookie',
  'send_request',
  'set_mock',
  'get_mocks',
  'set_rule',
  'get_rules',
  'set_timezone',
  'page_upload',
  'page_download',
  'page_call_tool',
] satisfies ProviderAction[];

const androidWebViewActions = [
  ...supportedActions, 'page_hover', 'get_cookie', 'set_cookie', 'send_request', 'set_mock',
  'get_mocks', 'set_rule', 'get_rules', 'set_timezone', 'page_upload',
] satisfies ProviderAction[];
const iosActions = [
  ...supportedActions, 'tab_open', 'tab_close', 'get_cookie', 'set_cookie', 'send_request',
  'set_mock', 'get_mocks', 'set_rule', 'get_rules', 'set_timezone', 'page_upload', 'page_download', 'page_hover',
] satisfies ProviderAction[];

const connectionLabels: Record<Phone['connection'], string> = {
  usb: 'USB',
  wifi: 'Wi-Fi',
  unknown: 'ADB',
  simulator: 'Simulator',
};

const deviceState: Record<Phone['status'], Message | undefined> = {
  ready: undefined,
  unauthorized: { en: 'Allow debugging on the phone', zh: '请在手机上允许调试' },
  offline: { en: 'Device offline', zh: '设备离线' },
};

function option(phone: Phone) {
  const status = deviceState[phone.status];
  const label = `${phone.name} · ${connectionLabels[phone.connection]} · ${phone.id.slice(-8)}${phone.booted === false ? ' · Shutdown' : ''}`;
  return {
    value: phone.id,
    label: status ? `${label} · ${status.zh}` : label,
    ...(status ? { disabled: true, locales: { en: { label: `${label} · ${status.en}` } } } : {}),
  };
}

function attachable(phone: Phone, attachOnly: boolean) {
  return !attachOnly || phone.booted !== false;
}

function browserIdFor(platform: Platform, phone: Phone, webview?: AndroidWebView): string {
  const key = createHash('sha256').update(webview ? `${phone.id}\0${webview.socket}` : phone.id).digest('hex').slice(0, 20);
  return `${platform}:${key}`;
}

interface AttachedPhone {
  browser: ProviderBrowser;
  link?: DebugLink;
  connection?: BrowserConnection;
  safari?: SafariActions;
  disposeSafariNative?: () => Promise<void>;
  webview?: AndroidWebView;
  files?: AdbFiles;
  native?: IosNative | AndroidNative | HarmonyNative;
  deviceId: string;
  deviceHost?: string;
  deviceName?: string;
  platform: Platform;
  connectionType: Phone['connection'];
  nativeTarget?: true;
  browserLaunched?: boolean;
  cleanup?: Promise<void>;
  missedProbes: number;
}

const defaults = {
  discover: discoverPhones,
  discoverNative: discoverNativePhones,
  openAndroidNative: AndroidNative.open,
  openHarmonyNative: HarmonyNative.open,
  discoverWebViews: discoverAndroidWebViews,
  launchBrowser: launchPhoneBrowser,
  openLink: openDebugLink,
  openConnection: openBrowserConnection,
  probe: probeLink,
  captureAndroidScreen: async (deviceId: string, signal: AbortSignal): Promise<Buffer> =>
    (await execFileAsync(executable('android'), ['-s', deviceId, 'exec-out', 'screencap', '-p'], {
      signal, maxBuffer: 48 * 1024 * 1024, windowsHide: true, encoding: 'buffer',
    })).stdout,
  captureSimulatorScreen: async (deviceId: string, signal: AbortSignal): Promise<Buffer> =>
    simctl(['io', deviceId, 'screenshot', '--type=jpeg', '-'], signal),
};

export interface MobileProviderDeps extends Partial<typeof defaults> {
  screenServer?: MobileScreenServer;
}

export class MobileProvider {
  private readonly deps: typeof defaults;
  private readonly screenServer: MobileScreenServer;
  private readonly phones = new Map<string, AttachedPhone>();
  private readonly opening = new Map<string, { browser: Promise<ProviderBrowser>; attachOnly: boolean }>();
  private readonly deviceQueues = new Map<string, Promise<unknown>>();
  private readonly deviceBusy = new Map<string, number>();
  private readonly shutdown = new AbortController();
  private timer?: ReturnType<typeof setInterval>;
  private monitoring = false;
  readonly server: ReturnType<typeof createProviderServer>;

  constructor(deps: MobileProviderDeps = {}) {
    this.deps = { ...defaults, ...deps };
    this.screenServer = deps.screenServer ?? new MobileScreenServer();
    const definition: BrowserProviderDefinition = {
      descriptor: {
        providerId: metadata.providerId,
        name: metadata.name,
        protocolVersion: metadata.protocolVersion,
        version: manifest.version,
      },
      browserType: metadata.browserType,
      listBrowsers: () => this.list(),
      getLaunchForm: ({ variant, values }) => this.launchForm(variant, values),
      launch: (options, { deadline }) => this.openTarget('launch', options, deadline),
      attach: (options, { deadline }) => this.openTarget('attach', options, deadline),
      detach: async ({ browserId }) => {
        const entry = this.phones.get(browserId);
        if (!entry) throw new Error('Mobile browser is no longer attached.');
        if (entry.nativeTarget) return this.endNative(browserId, entry, false);
        await this.disconnect(entry, true);
        return { detached: true };
      },
      close: ({ browserId }, { deadline }) => {
        const entry = this.phones.get(browserId);
        if (entry?.nativeTarget) return this.endNative(browserId, entry, true, deadline);
        throw new Error('Use browser_manage detach for an attached phone.');
      },
      getAccess: ({ browserId }) => this.getScreenAccess(browserId),
      handleAction: request => {
        const entry = this.phones.get(request.browserId);
        if (!entry) throw new PageActionPreconditionError('Mobile target disconnected. Attach it again.');
        const run = async () => {
          if (request.deadline !== undefined && request.deadline <= Date.now())
            throw new PageActionPreconditionError('The mobile request expired while waiting for the device.');
          if (this.phones.get(request.browserId) !== entry || entry.browser.control.kind !== 'provider')
            throw new PageActionPreconditionError('Mobile target disconnected. Attach it again.');
          if (request.action !== 'run_actions') return this.invoke(entry, request);
          return runActionBatch(request.data as unknown as RunActionsParams, async (action, payload) => {
            if (!isBrowserCapabilityAction(action) || entry.browser.control.kind !== 'provider' ||
                !entry.browser.control.capabilities.actions.includes(action))
              throw new PageActionPreconditionError(`${action} is unavailable for this mobile target.`);
            const data = !entry.native && isPageActAction(action)
              ? { ...splitObservedActionPayload(action, payload).actionData, observe: false }
              : payload;
            return { success: true, data: await this.invoke(entry, { ...request, action, data }) };
          });
        };
        // Native accessibility and physical input require a stable foreground. Browser
        // operations that can change that foreground share the same queue.
        return entry.nativeTarget || request.action === 'run_actions' || request.action === 'tab_open' ||
          request.action === 'tab_close' || request.action === 'page_navigate' || entry.safari?.usesNative(request)
          ? this.serializeDevice(entry.platform, entry.deviceId, run) : run();
      },
    };
    this.server = createProviderServer({ definition });
  }

  private async invoke(entry: AttachedPhone, request: ProviderActionContext) {
    if (entry.native) return entry.native.invoke(request);
    if (!entry.connection || entry.browser.status !== 'connected')
      throw new PageActionPreconditionError('Mobile target disconnected. Attach it again.');
    if (request.action === 'tab_list' && entry.webview) {
      const { process, packageId } = entry.webview;
      const listing = await entry.connection.invoke(request) as { tabs: Record<string, unknown>[] };
      return { ...listing, tabs: listing.tabs.map(tab => ({ ...tab, appName: process, ...(packageId ? { packageId } : {}) })) };
    }
    if (entry.webview && ['get_cookie', 'set_cookie', 'send_request'].includes(request.action) &&
        !Number.isSafeInteger(request.data.tabId))
      throw new PageActionPreconditionError('Supply the WebView tabId to scope the request to its App context.');
    if (request.action === 'tab_open' || request.action === 'tab_close')
      this.invalidateNativeTarget(entry.platform, entry.deviceId);
    if (entry.files && (request.action === 'page_upload' || (request.action === 'page_download' && !entry.webview)))
      return entry.files.invoke(request);
    return entry.safari ? entry.safari.invoke(request) : entry.connection.invoke(request);
  }

  async start(): Promise<void> {
    await this.server.start();
    this.publish();
    this.timer = setInterval(() => void this.checkConnections(), 3_000);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    this.shutdown.abort(new Error('Mobile Provider is shutting down.'));
    await Promise.allSettled([...this.opening.values()].map(entry => entry.browser));
    await Promise.allSettled([...this.deviceQueues.values()]);
    await Promise.allSettled([...this.phones.values()].map(entry => this.disconnect(entry)));
    this.phones.clear();
    await this.screenServer.dispose();
    await this.server.stop();
  }

  private list(): ProviderBrowser[] {
    return [...this.phones.values()].map(entry => entry.browser);
  }

  private publish(): void {
    this.server.updateBrowsers(this.list());
  }

  private openTarget(operation: BrowserProviderOpenOperation,
    { platform, deviceId, webview, nativeApp, appId, nativeMode, url, activity, categories }: JsonObject, deadline?: number) {
    const attachOnly = operation === 'attach';
    if (url !== undefined) {
      if (attachOnly || nativeApp !== true)
        throw new PageActionPreconditionError('Use url with browser_manage launch and nativeApp: true.');
      if (typeof url !== 'string' || /[\u0000-\u0020\u007f]/.test(url) || !URL.canParse(url))
        throw new PageActionPreconditionError('Supply an absolute URL handled by the App.');
    }
    const intent = readProviderUrlIntent(platform as Platform, activity, categories, url);
    if (nativeApp === true) {
      if (webview !== undefined) throw new Error('Use a separate browser connection for an App WebView.');
      if (!attachOnly && appId === undefined)
        throw new Error('Supply appId to launch a native App. Use browser_manage attach for the device screen.');
      return this.openNative(platform as Platform, deviceId as string | undefined, appId as string | undefined,
        attachOnly, deadline, nativeMode as IosNativeMode | undefined, url as string | undefined, intent);
    }
    if (appId !== undefined || nativeMode !== undefined) throw new Error('Set nativeApp to true to select an App or device screen.');
    if (platform === 'harmony') throw new Error('HarmonyOS targets require nativeApp: true.');
    if (!attachOnly && webview !== undefined) throw new Error('Use browser_manage attach for an existing App WebView.');
    return this.open(platform as Platform, deviceId as string | undefined, webview as string | undefined, attachOnly, deadline);
  }

  private async launchForm(variant: string | undefined, values: JsonObject = {}): Promise<ProviderLaunchForm> {
    const legacyTarget = variant?.endsWith('-webview')
      ? 'webview'
      : variant?.endsWith('-native-launch')
        ? 'launch'
        : undefined;
    const baseVariant = variant === 'android-webview'
      ? 'android'
      : variant === 'ios-webview'
        ? 'ios'
        : variant === 'android-native-launch'
          ? 'android-native'
          : variant === 'ios-native-launch'
            ? 'ios-native'
            : variant;
    const selectedVariant = initialForm.variants?.find(entry => entry.id === baseVariant)?.id ?? initialForm.variant!;
    const platform: Platform = selectedVariant.startsWith('ios')
      ? 'ios'
      : selectedVariant.startsWith('harmony')
        ? 'harmony'
        : 'android';
    const native = selectedVariant.includes('-native');
    const rawTarget = legacyTarget ?? (typeof values.target === 'string' ? values.target : undefined);
    const target = native
      ? (rawTarget === 'launch' ? 'launch' : 'attach')
      : (rawTarget === 'webview' ? 'webview' : 'browser');
    const operation: BrowserProviderOpenOperation = native
      ? (target === 'launch' ? 'launch' : 'attach')
      : (target === 'webview' ? 'attach' : 'launch');

    const deviceId = values.deviceId;
    const discovered = await (native && platform === 'ios' ? this.deps.discoverNative() : this.deps.discover(platform));
    const { problem } = discovered;
    const devices = discovered.devices.filter(phone => attachable(phone, operation === 'attach'));
    const ready = devices.filter(phone => phone.status === 'ready');
    const message = problem?.message ?? (ready.length ? undefined : native && platform === 'ios' ? nativePhoneHelp : phoneHelp[platform]);

    const targetField: ProviderStringSchema = native
      ? {
          type: 'string',
          title: '接入方式',
          locales: { en: { title: 'Mode' } },
          default: target,
          options: [
            { value: 'attach', label: '接入当前屏幕 / 运行中 App', locales: { en: { label: 'Attach screen or running App' } } },
            { value: 'launch', label: '启动指定 App', locales: { en: { label: 'Launch an App' } } },
          ],
        }
      : {
          type: 'string',
          title: '接入目标',
          locales: { en: { title: 'Target' } },
          default: target,
          options: [
            {
              value: 'browser',
              label: platform === 'android' ? 'Chrome 浏览器' : 'Safari 浏览器',
              locales: { en: { label: platform === 'android' ? 'Chrome browser' : 'Safari browser' } },
            },
            { value: 'webview', label: 'App WebView' },
          ],
        };

    const form: ProviderLaunchForm = {
      ...initialForm,
      variant: selectedVariant,
      operation,
      refreshOn: ['target'],
      values: { platform, ...(native ? { nativeApp: true } : {}) },
      inputSchema: {
        ...initialForm.inputSchema,
        properties: {
          target: targetField,
          deviceId: {
            ...deviceField,
            options: devices.map(option),
            ...(ready.length === 1 ? { default: ready[0].id } : {}),
          },
        },
        required: ['target', 'deviceId'],
      },
      blocked: !ready.length,
      ...(message ? { message: message.zh, locales: { en: { message: message.en } } } : {}),
    };

    if (native) {
      return {
        ...form,
        inputSchema: {
          ...form.inputSchema,
          properties: {
            ...form.inputSchema.properties,
            appId: {
              type: 'string',
              title: platform === 'ios' ? 'App Bundle ID' : platform === 'harmony' ? 'HarmonyOS bundle name' : 'Android package name',
              ...(operation === 'attach'
                ? { description: '留空时接入当前设备屏幕。', locales: { en: { description: 'Leave blank to attach to the device screen.' } } }
                : {}),
            },
            ...(operation === 'launch' ? {
              url: metadata.browserType.inputSchema!.properties.url,
              ...(platform === 'android' ? {
                activity: metadata.browserType.inputSchema!.properties.activity,
                categories: metadata.browserType.inputSchema!.properties.categories,
              } : {}),
              nativeMode: {
                type: 'string',
                title: '控制目标',
                locales: { en: { title: 'Control scope' } },
                options: [
                  { value: 'screen', label: '设备屏幕', locales: { en: { label: 'Device screen' } } },
                  { value: 'app', label: '指定 App', locales: { en: { label: 'Specific App' } } },
                ],
              },
            } : {}),
          },
          required: operation === 'launch' ? ['target', 'deviceId', 'appId'] : ['target', 'deviceId'],
        },
      };
    }

    if (platform !== 'android' || target !== 'webview') return form;

    const selected = typeof deviceId === 'string' ? ready.find(phone => phone.id === deviceId)
      : ready.length === 1 ? ready[0] : undefined;
    const views = selected ? await this.deps.discoverWebViews(selected).catch(() => []) : [];
    const webviewMessage = selected && !views.length ? {
      zh: '请在手机上打开已开启 WebView 调试的 App 网页，然后重新查询。',
      en: 'Open a page in an app that enables WebView debugging, then query again.',
    } : message;
    return {
      ...form,
      values: { platform, ...(selected ? { deviceId: selected.id } : {}) },
      dynamicFields: ['deviceId', 'webview'],
      blocked: Boolean(form.blocked || (selected && !views.length)),
      inputSchema: {
        ...form.inputSchema,
        properties: {
          ...form.inputSchema.properties,
          webview: {
            type: 'string',
            title: 'App 网页',
            locales: { en: { title: 'App WebView' } },
            options: views.map(view => ({ value: view.socket, label: view.process })),
            ...(views.length === 1 ? { default: views[0].socket } : {}),
          },
        },
        required: ['target', 'deviceId', 'webview'],
      },
      ...(webviewMessage ? { message: webviewMessage.zh, locales: { en: { message: webviewMessage.en } } } : {}),
    };
  }

  private serializeDevice<T>(platform: Platform, deviceId: string, action: () => Promise<T>): Promise<T> {
    const key = `${platform}:${deviceId}`;
    this.deviceBusy.set(key, (this.deviceBusy.get(key) ?? 0) + 1);
    const queued = (this.deviceQueues.get(key) ?? Promise.resolve()).then(action);
    this.deviceQueues.set(key, queued);
    const clear = () => {
      const remaining = (this.deviceBusy.get(key) ?? 1) - 1;
      if (remaining <= 0) {
        this.deviceBusy.delete(key);
        for (const [browserId, entry] of this.phones) {
          if (entry.platform === platform && entry.deviceId === deviceId) {
            this.screenServer.notifyActivity(browserId);
          }
        }
      } else {
        this.deviceBusy.set(key, remaining);
      }
      if (this.deviceQueues.get(key) === queued) this.deviceQueues.delete(key);
    };
    void queued.then(clear, clear);
    return queued;
  }

  private isDeviceBusy(platform: Platform, deviceId: string): boolean {
    return (this.deviceBusy.get(`${platform}:${deviceId}`) ?? 0) > 0;
  }

  private async captureWebTarget(entry: AttachedPhone, signal: AbortSignal): Promise<CapturedScreenImage> {
    if (entry.platform === 'android') {
      const bytes = entry.deviceHost
        ? await runAndroidTcpCommand(entry.deviceHost, ['exec-out', 'screencap', '-p'], signal)
        : await this.deps.captureAndroidScreen(entry.deviceId, signal);
      const meta = parseImageDimensions(bytes);
      if (!meta) throw new Error('The Android device did not return a valid screenshot.');
      return { bytes, ...meta };
    }
    if (entry.connectionType === 'simulator') {
      const bytes = await this.deps.captureSimulatorScreen(entry.deviceId, signal);
      const meta = parseImageDimensions(bytes);
      if (!meta) throw new Error('The iOS Simulator did not return a valid screenshot.');
      return { bytes, ...meta };
    }
    const deadline = Date.now() + 8_000;
    const listing = await this.invoke(entry, {
      browserId: entry.browser.browserId, action: 'tab_list', data: {}, deadline,
    }) as { tabs?: Array<{ tabId?: number; id?: number; active?: boolean }> };
    const tabs = listing.tabs ?? [];
    const active = tabs.find(tab => tab.active) ?? tabs[0];
    const tabId = active?.tabId ?? active?.id;
    if (typeof tabId !== 'number') {
      throw new Error('No inspectable page is open on the phone.');
    }
    const screenshot = await this.invoke(entry, {
      browserId: entry.browser.browserId, action: 'page_screenshot', data: { tabId, format: 'png' }, deadline,
    }) as { data?: string };
    if (typeof screenshot.data !== 'string' || !screenshot.data) {
      throw new Error('The phone browser did not return a screenshot.');
    }
    const bytes = Buffer.from(screenshot.data, 'base64');
    const meta = parseImageDimensions(bytes);
    if (!meta) throw new Error('The phone browser returned an invalid screenshot.');
    return { bytes, ...meta };
  }

  private async getScreenAccess(browserId: string): Promise<ProviderAccess> {
    const entry = this.phones.get(browserId);
    if (!entry || entry.browser.status !== 'connected') {
      throw new Error('Mobile target is not connected.');
    }
    const isNative = Boolean(entry.native);
    const controller: ScreenTargetController = {
      browserId,
      title: entry.browser.name,
      platform: entry.platform,
      connection: entry.connectionType,
      targetKind: isNative ? 'native' : 'web',
      interactive: isNative,
      capabilities: isNative
        ? { tap: true, drag: true, home: true, back: entry.platform === 'android' || entry.platform === 'harmony' }
        : { tap: false, drag: false, home: false, back: false },
      frameIntervalMs: entry.connectionType === 'simulator' ? 140 : entry.platform === 'android' ? 200 : 220,
      isConnected: () => this.phones.get(browserId) === entry && entry.browser.status === 'connected',
      isBusy: () => this.isDeviceBusy(entry.platform, entry.deviceId),
      capture: async signal => {
        if (this.phones.get(browserId) !== entry || entry.browser.status !== 'connected') {
          throw new Error('Mobile target disconnected.');
        }
        if (entry.native) return entry.native.captureScreen(signal);
        return this.captureWebTarget(entry, signal);
      },
      ...(isNative ? {
        perform: async (action: ScreenActionRequest, frameSize: { width: number; height: number } | undefined, signal: AbortSignal) => {
          await this.serializeDevice(entry.platform, entry.deviceId, async () => {
            if (this.phones.get(browserId) !== entry || !entry.native || entry.browser.status !== 'connected') {
              throw new Error('Mobile target disconnected.');
            }
            if ('performScreenAction' in entry.native) {
              if (entry.platform === 'android') {
                await (entry.native as AndroidNative).performScreenAction(action, frameSize, signal);
              } else if (entry.platform === 'harmony') {
                await (entry.native as HarmonyNative).performScreenAction(action, frameSize, signal);
              } else {
                await (entry.native as IosNative).performScreenAction(action, signal);
              }
            }
          });
        },
      } : {}),
    };
    const url = await this.screenServer.getAccessUrl(controller);
    return { kind: 'mobile-screen', url, sensitive: true };
  }

  private async resolveDirectWifi(platform: Platform, deviceId: string | undefined, signal: AbortSignal): Promise<Phone | undefined> {
    if (!deviceId || platform === 'harmony') return undefined;
    const deadlineSignal = AbortSignal.any([signal, AbortSignal.timeout(4_000)]);
    if (platform === 'android') {
      if (!parseAndroidWifiSpec(deviceId)) return undefined;
      const probed = await probeAndroidWifiDevice(deviceId, deadlineSignal);
      if (!probed) return undefined;
      return { id: probed.id, name: probed.name, connection: 'wifi', status: 'ready', host: probed.host };
    }
    if (!parseWifiDeviceSpec(deviceId)) return undefined;
    const probed = await probeWifiIosDevice(deviceId, deadlineSignal);
    if (!probed) return undefined;
    return { id: probed.id, name: probed.name ?? 'iPhone / iPad', connection: 'wifi', status: 'ready', host: probed.host };
  }

  private async openNative(platform: Platform, deviceId?: string, appId?: string, attachOnly = false, deadline?: number,
    mode: IosNativeMode = appId ? 'app' : 'screen', url?: string, intent?: AndroidUrlIntent): Promise<ProviderBrowser> {
    if (mode === 'app' && !appId) throw new PageActionPreconditionError('Supply appId to select a native App target.');
    if (mode === 'screen' && appId && attachOnly)
      throw new PageActionPreconditionError('Omit appId to attach to the current screen, or allow launch to open the specified App.');
    const signal = this.shutdown.signal;
    let phone: Phone | undefined;
    let problem: Discovery['problem'];
    if (platform === 'ios' && deviceId && parseWifiDeviceSpec(deviceId)) {
      phone = await this.resolveDirectWifi(platform, deviceId, signal);
    } else {
      const discovered = await (platform === 'ios' ? this.deps.discoverNative() : this.deps.discover(platform));
      problem = discovered.problem;
      const ready = discovered.devices.filter(candidate => candidate.status === 'ready' && attachable(candidate, attachOnly));
      if (!deviceId && ready.length > 1) throw new Error('Supply providerOptions.deviceId to select a phone.');
      phone = deviceId ? ready.find(candidate => candidate.id === deviceId) : ready[0];
      if (!phone) phone = await this.resolveDirectWifi(platform, deviceId, signal);
    }
    if (!phone && problem) throw new Error(`${problem.code}: ${problem.message.en}`);
    if (!phone) throw new Error(`DEVICE_NOT_READY: ${platform === 'ios' ? nativePhoneHelp.en : phoneHelp[platform].en}`);
    const targetAppId = mode === 'app' ? appId : undefined;
    const key = createHash('sha256').update(`${phone.id}\0${targetAppId ?? ''}`).digest('hex').slice(0, 20);
    const browserId = `${platform}-native:${key}`;
    return this.serializeDevice(platform, phone.id, async () => {
      signal.throwIfAborted();
      const previous = this.phones.get(browserId);
      if (previous?.native && previous.browser.status === 'connected') {
        if (appId) {
          if (mode === 'app') {
            if (platform === 'android')
              await (previous.native as AndroidNative).bringToForeground(attachOnly, deadline, signal, url, intent);
            else if (platform === 'harmony')
              await (previous.native as HarmonyNative).bringToForeground(attachOnly, deadline, signal, url);
            else await (previous.native as IosNative).bringToForeground(attachOnly, deadline, signal, url);
          } else if (!attachOnly) {
            if (platform === 'android')
              await (previous.native as AndroidNative).launchOnScreen(appId, deadline, signal, url, intent);
            else if (platform === 'harmony')
              await (previous.native as HarmonyNative).launchOnScreen(appId, deadline, signal, url);
            else await (previous.native as IosNative).launchOnScreen(appId, deadline, signal, url);
          }
          this.invalidateWebTargets(platform, phone.id);
        }
        return previous.browser;
      }
      if ([...this.phones.values()].some(entry => entry.deviceId === phone.id && entry.platform === platform && entry.native))
        throw new Error('Detach the existing native target on this phone before connecting another App.');
      const native = await (platform === 'ios'
        ? IosNative.open(phone, appId, attachOnly, signal, deadline, mode, url)
        : platform === 'harmony'
          ? this.deps.openHarmonyNative(phone, appId, attachOnly, signal, deadline, mode, url)
          : this.deps.openAndroidNative(phone, appId, attachOnly, signal, deadline, mode, url, intent));
      if (signal.aborted) { await native.dispose(); signal.throwIfAborted(); }
      if (appId && !attachOnly) this.invalidateWebTargets(platform, phone.id);
      const actions = native.actions;
      const canAccess = actions.includes('page_screenshot');
      const browser: ProviderBrowser = {
        browserId, name: native.title, status: 'connected', persistence: 'ephemeral',
        ownership: native.owned ? 'owned' : 'attached',
        operations: [...(native.owned ? ['close' as const] : []), 'detach' as const, ...(canAccess ? ['access' as const] : [])],
        control: { kind: 'provider', capabilities: { actions, screenshot: canAccess ? 'native' : 'none' } },
        details: { platform, connection: phone.connection, ...(targetAppId ? { appId: targetAppId } : {}) },
      };
      this.phones.set(browserId, {
        browser, native, nativeTarget: true, platform, deviceId: phone.id, deviceHost: phone.host, deviceName: phone.name, connectionType: phone.connection, missedProbes: 0,
      });
      this.publish();
      return browser;
    });
  }

  private safariNativeAccess(phone: Phone) {
    let simulatorScreen: IosNative | undefined;
    let detached = false;
    const access: SafariNativeAccess = async (bundleId, deadline, run) => {
      const signal = this.shutdown.signal;
      signal.throwIfAborted();
      if (detached) throw new PageActionPreconditionError('The Web Inspector target detached.');
      const known = [...this.phones.values()].find(entry => entry.platform === 'ios' && entry.deviceId === phone.id &&
        entry.native && 'hostedInput' in entry.native &&
        (!entry.native.appId || entry.native.appId === bundleId))?.native;
      if (known && 'hostedInput' in known) return run(known);
      if (phone.connection === 'simulator') {
        if (!simulatorScreen || !await simulatorScreen.alive()) {
          await simulatorScreen?.dispose();
          const native = await IosNative.open(phone, undefined, true, signal, deadline);
          if (detached) {
            await native.dispose();
            throw new PageActionPreconditionError('The Web Inspector target detached.');
          }
          simulatorScreen = native;
        }
        return run(simulatorScreen);
      }
      if (phone.connection !== 'usb' && phone.connection !== 'wifi')
        throw new PageActionPreconditionError('Native Safari UI requires a trusted iPhone connected over USB or Wi-Fi.');
      const native = await IosNative.open(phone, bundleId, true, signal, deadline);
      try { return await run(native); }
      finally { await native.dispose(); }
    };
    return { access, dispose: async () => {
      detached = true;
      await simulatorScreen?.dispose();
      simulatorScreen = undefined;
    } };
  }

  private invalidateWebTargets(platform: Platform, deviceId: string) {
    for (const entry of this.phones.values())
      if (entry.platform === platform && entry.deviceId === deviceId) entry.safari?.invalidate();
  }

  private invalidateNativeTarget(platform: Platform, deviceId: string) {
    for (const entry of this.phones.values())
      if (entry.platform === platform && entry.deviceId === deviceId) entry.native?.invalidate();
  }

  private endNative(browserId: string, entry: AttachedPhone, close: boolean, deadline?: number) {
    return this.serializeDevice(entry.platform, entry.deviceId, async () => {
      if (this.phones.get(browserId) !== entry) throw new Error('The native target is no longer attached.');
      if (close) {
        if (!entry.native) throw new Error('Reconnect the phone to close the App, or detach the instance.');
        await entry.native.close(deadline);
      }
      await this.disconnect(entry);
      return close ? { closed: true } : { detached: true };
    });
  }

  private async open(platform: Platform, deviceId: string | undefined, socket: string | undefined,
    attachOnly: boolean, deadline?: number): Promise<ProviderBrowser> {
    const signal = this.shutdown.signal;
    const assertPending = () => {
      signal.throwIfAborted();
      if (deadline !== undefined && deadline <= Date.now()) throw new Error('Provider request deadline exceeded.');
    };
    assertPending();
    if (socket && platform !== 'android') throw new Error('webview selects an Android App WebView.');
    let phone: Phone | undefined;
    let problem: Discovery['problem'];
    let ready: Phone[] = [];
    if (platform === 'ios' && deviceId && parseWifiDeviceSpec(deviceId)) {
      phone = await this.resolveDirectWifi(platform, deviceId, signal);
      assertPending();
    } else {
      const discovered = await this.deps.discover(platform);
      assertPending();
      problem = discovered.problem;
      ready = discovered.devices.filter(candidate => candidate.status === 'ready' && attachable(candidate, attachOnly));
      phone = deviceId ? discovered.devices.find(candidate => candidate.id === deviceId) : ready[0];
      if (!phone) phone = await this.resolveDirectWifi(platform, deviceId, signal);
    }
    if (!phone && problem) throw new Error(`${problem.code}: ${problem.message.en}`);
    if (!deviceId && ready.length > 1)
      throw new Error(
        `MULTIPLE_DEVICES: See mearl mobile --help for the ${platform} device query, then supply providerOptions.deviceId.`,
      );
    if (!phone || phone.status !== 'ready' || !attachable(phone, attachOnly))
      throw new Error(
        `DEVICE_NOT_READY: ${deviceState[phone?.status ?? 'ready']?.en ?? phoneHelp[platform].en}`,
      );

    const webview = socket ? (await this.deps.discoverWebViews(phone)).find(view => view.socket === socket) : undefined;
    if (socket && !webview) throw new Error('WEBVIEW_NOT_FOUND: Open the app page and query the Android WebView launch form again.');
    const browserId = browserIdFor(platform, phone, webview);
    const current = this.opening.get(browserId);
    const existing = this.phones.get(browserId);
    if (attachOnly && current && !current.attachOnly)
      return current.browser.catch(() => this.open(platform, phone.id, socket, true, deadline));
    const launch = !attachOnly && (platform === 'ios'
      || (current?.attachOnly ?? !(existing?.browser.status === 'connected' && existing.browserLaunched)));
    if (current && (!launch || !current.attachOnly)) return current.browser;
    const connected = current?.browser ?? (existing?.browser.status === 'connected' ? Promise.resolve(existing.browser) : undefined);
    if (connected && !launch) return connected;
    const connect = () => {
      assertPending();
      return this.connect(platform, phone, browserId, this.phones.get(browserId), webview, attachOnly, assertPending);
    };
    const browser = connected
      ? connected.then(async connectedBrowser => {
        const ensureAttached = () => {
          signal.throwIfAborted();
          const entry = this.phones.get(browserId);
          if (entry?.browser !== connectedBrowser)
            throw new Error('Phone disconnected. Reconnect it and run browser_manage launch again.');
          return entry;
        };
        await this.serializeDevice(platform, phone.id, async () => {
          assertPending();
          const attached = ensureAttached();
          this.invalidateNativeTarget(platform, phone.id);
          if (platform === 'ios') {
            if (!attached.link?.launchSafari) throw new Error('The iPhone Web Inspector is unavailable. Reconnect the iPhone.');
            await attached.link.launchSafari(signal);
          } else {
            await this.deps.launchBrowser(platform, phone, signal);
          }
        });
        ensureAttached().browserLaunched = true;
        return connectedBrowser;
      }, connect)
      : connect();
    const opening = { browser, attachOnly };
    this.opening.set(browserId, opening);
    try {
      return await browser;
    } finally {
      if (this.opening.get(browserId) === opening) this.opening.delete(browserId);
    }
  }

  private async connect(
    platform: Platform,
    phone: Phone,
    browserId: string,
    previous: AttachedPhone | undefined,
    webview: AndroidWebView | undefined,
    attachOnly: boolean,
    assertPending: () => void,
  ): Promise<ProviderBrowser> {
    if (previous) await this.disconnect(previous);
    const signal = this.shutdown.signal;
    const launchBeforeConnecting = platform === 'android' || phone.connection === 'simulator';
    if (launchBeforeConnecting && !attachOnly)
      await this.serializeDevice(platform, phone.id, () => {
        assertPending();
        this.invalidateNativeTarget(platform, phone.id);
        return this.deps.launchBrowser(platform, phone, signal);
      });
    const link = await (webview
      ? this.deps.openLink(platform, phone, signal, webview.socket)
      : this.deps.openLink(platform, phone, signal));
    let connection: BrowserConnection | undefined;
    try {
      if (!launchBeforeConnecting && !attachOnly) {
        if (!link.launchSafari) throw new Error('The iPhone Web Inspector is unavailable. Reconnect the iPhone.');
        await this.serializeDevice(platform, phone.id, () => {
          assertPending();
          this.invalidateNativeTarget(platform, phone.id);
          return link.launchSafari!(signal);
        });
      }
      connection = await this.deps.openConnection(link.endpoint, browserId, signal);
      signal.throwIfAborted();
      const browser: ProviderBrowser = {
        browserId,
        name: `${webview ? webview.process : platform === 'android' ? 'Android Chrome' : 'iOS Web Inspector'} · ${phone.name} · ${browserId.slice(-6)}`,
        status: 'connected',
        control: {
          kind: 'provider',
          capabilities: {
            actions: webview ? androidWebViewActions : platform === 'android' ? androidActions : iosActions,
            screenshot: 'native',
            ...(platform === 'android' && !webview ? { nativeDialogs: true as const } : {}),
          },
        },
        ownership: 'attached',
        persistence: 'ephemeral',
        operations: ['detach', 'access'],
        details: {
          platform, connection: phone.connection,
          ...(webview ? { appName: webview.process, ...(webview.packageId ? { packageId: webview.packageId } : {}) } : {}),
        },
      };
      const native = platform === 'ios' ? this.safariNativeAccess(phone) : undefined;
      const safari = native ? new SafariActions(connection, link.safari, (bundleId, input, verify, deadline) =>
        native.access(bundleId, deadline, target => target.hostedInput(bundleId, input, verify, deadline)), link.captureDownload, native.access,
        { directory: process.env.MEARL_IOS_SAFARI_DOWNLOAD_DIRECTORY?.trim(),
          picker: process.env.MEARL_IOS_SAFARI_DOWNLOAD_PICKER === '1' ? link.openPickerPage : undefined },
        link.headerRules, phone.connection === 'simulator') : undefined;
      const files = platform === 'android' ? new AdbFiles(phone, connection, link.endpoint) : undefined;
      this.phones.set(browserId, {
        browser, link, connection, safari, webview, files, platform, deviceId: phone.id, deviceHost: phone.host, deviceName: phone.name, connectionType: phone.connection,
        disposeSafariNative: native?.dispose, browserLaunched: !attachOnly, missedProbes: 0,
      });
      this.publish();
      return browser;
    } catch (error) {
      await Promise.allSettled([connection?.dispose(), link.dispose()]);
      throw error;
    }
  }

  private async disconnect(entry: AttachedPhone, release = false): Promise<void> {
    this.screenServer.remove(entry.browser.browserId);
    if (entry.cleanup) return entry.cleanup;
    const removed = this.phones.get(entry.browser.browserId) === entry
      ? this.phones.delete(entry.browser.browserId)
      : false;
    const disconnectedOps = entry.browser.operations?.filter(op => op !== 'access');
    if (entry.native) {
      const native = entry.native;
      entry.native = undefined;
      entry.browser = {
        ...entry.browser, status: 'running_disconnected', control: { kind: 'none' },
        ...(disconnectedOps ? { operations: disconnectedOps } : {}),
      };
      this.publish();
      await native.dispose();
      return;
    }
    if (!entry.connection && !entry.link) {
      if (removed) this.publish();
      return;
    }
    const connection = entry.connection;
    entry.browser = {
      ...entry.browser, status: 'running_disconnected', control: { kind: 'none' },
      ...(disconnectedOps ? { operations: disconnectedOps } : {}),
    };
    const cleanup = async () => {
      const fileCleanup = Promise.all([entry.files?.dispose(), entry.safari?.dispose(), entry.disposeSafariNative?.()]);
      if (release) {
        await connection
          ?.invoke({
            action: 'browser_release',
            data: {},
            deadline: Date.now() + 3_000,
          })
          .catch(() => {});
      }
      try {
        await connection?.dispose();
      } finally {
        entry.connection = undefined;
        entry.safari = undefined;
        entry.disposeSafariNative = undefined;
        entry.files = undefined;
        const link = entry.link;
        entry.link = undefined;
        await Promise.all([fileCleanup, link?.dispose()]);
      }
    };
    entry.cleanup = cleanup().finally(() => {
      entry.cleanup = undefined;
    });
    this.publish();
    return entry.cleanup;
  }

  private async checkConnections(): Promise<void> {
    if (this.monitoring || this.shutdown.signal.aborted) return;
    this.monitoring = true;
    try {
      await Promise.allSettled(
        [...this.phones.values()].map(async entry => {
          if (entry.native) {
            const native = entry.native;
            const alive = await native.alive().catch(() => false);
            if (entry.native !== native) return;
            if (alive) entry.missedProbes = 0;
            else if (++entry.missedProbes === 2) await this.serializeDevice(entry.platform, entry.deviceId, async () => {
              if (entry.native === native) await this.disconnect(entry);
            });
            return;
          }
          if (!entry.link || entry.browser.status !== 'connected') return;
          if (!entry.connection?.isAlive()) {
            await this.disconnect(entry);
            return;
          }
          const alive = await this.deps.probe(entry.link);
          if (alive) entry.missedProbes = 0;
          else if (++entry.missedProbes === 2) await this.disconnect(entry);
        }),
      );
    } finally {
      this.monitoring = false;
    }
  }
}
