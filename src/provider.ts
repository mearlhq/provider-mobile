import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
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
  type ProviderAction,
  type ProviderBrowser,
  type ProviderActionContext,
  type ProviderLaunchForm,
  type ProviderPackageMetadata,
  type ProviderStringSchema,
} from '@mearl/provider';
import { discoverPhones, phoneHelp, type Message, type Phone, type Platform } from './devices.js';
import { discoverAndroidWebViews, type AndroidWebView } from './android-webviews.js';
import { AdbFiles } from './adb-files.js';
import { launchPhoneBrowser } from './browser-launch.js';
import { SafariActions, type SafariNativeAccess } from './safari-actions.js';
import { IosNative, type IosNativeMode } from './ios-native.js';
import { AndroidNative } from './android-native.js';
import { discoverNativePhones, nativePhoneHelp } from './ios/device.js';
import {
  openBrowserConnection,
  openDebugLink,
  probeLink,
  type BrowserConnection,
  type DebugLink,
} from './transport.js';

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
  native?: IosNative | AndroidNative;
  deviceId: string;
  platform: Platform;
  nativeTarget?: true;
  browserLaunched?: boolean;
  cleanup?: Promise<void>;
  missedProbes: number;
}

const defaults = {
  discover: discoverPhones,
  discoverNative: discoverNativePhones,
  openAndroidNative: AndroidNative.open,
  discoverWebViews: discoverAndroidWebViews,
  launchBrowser: launchPhoneBrowser,
  openLink: openDebugLink,
  openConnection: openBrowserConnection,
  probe: probeLink,
};

export class MobileProvider {
  private readonly phones = new Map<string, AttachedPhone>();
  private readonly opening = new Map<string, { browser: Promise<ProviderBrowser>; attachOnly: boolean }>();
  private readonly deviceQueues = new Map<string, Promise<unknown>>();
  private readonly shutdown = new AbortController();
  private timer?: ReturnType<typeof setInterval>;
  private monitoring = false;
  readonly server: ReturnType<typeof createProviderServer>;

  constructor(private readonly deps = defaults) {
    const definition: BrowserProviderDefinition = {
      descriptor: {
        providerId: metadata.providerId,
        name: metadata.name,
        protocolVersion: metadata.protocolVersion,
        version: manifest.version,
      },
      browserType: metadata.browserType,
      listBrowsers: () => this.list(),
      getLaunchForm: ({ variant, values }) => this.launchForm(variant, values.deviceId),
      launch: (options, { deadline }) => this.openTarget('launch', options, deadline),
      attach: (options, { deadline }) => this.openTarget('attach', options, deadline),
      detach: async ({ browserId }) => {
        const entry = this.phones.get(browserId);
        if (!entry) throw new Error('Mobile browser is no longer attached.');
        if (entry.nativeTarget) return this.endNative(browserId, entry, false);
        await this.disconnect(entry, true);
        if (this.phones.get(browserId) === entry) this.phones.delete(browserId);
        this.publish();
        return { detached: true };
      },
      close: ({ browserId }, { deadline }) => {
        const entry = this.phones.get(browserId);
        if (entry?.nativeTarget) return this.endNative(browserId, entry, true, deadline);
        throw new Error('Use browser_manage detach for an attached phone.');
      },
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
    await this.server.stop();
  }

  private list(): ProviderBrowser[] {
    return [...this.phones.values()].map(entry => entry.browser);
  }

  private publish(): void {
    this.server.updateBrowsers(this.list());
  }

  private openTarget(operation: BrowserProviderOpenOperation,
    { platform, deviceId, webview, nativeApp, appId, nativeMode, url }: JsonObject, deadline?: number) {
    const attachOnly = operation === 'attach';
    if (url !== undefined) {
      if (attachOnly || nativeApp !== true)
        throw new PageActionPreconditionError('Use url with browser_manage launch and nativeApp: true.');
      if (typeof url !== 'string' || /[\u0000-\u0020\u007f]/.test(url) || !URL.canParse(url))
        throw new PageActionPreconditionError('Supply an absolute URL handled by the App.');
    }
    if (nativeApp === true) {
      if (webview !== undefined) throw new Error('Use a separate browser connection for an App WebView.');
      if (!attachOnly && appId === undefined)
        throw new Error('Supply appId to launch a native App. Use browser_manage attach for the device screen.');
      return this.openNative(platform as Platform, deviceId as string | undefined, appId as string | undefined,
        attachOnly, deadline, nativeMode as IosNativeMode | undefined, url);
    }
    if (appId !== undefined || nativeMode !== undefined) throw new Error('Set nativeApp to true to select an App or device screen.');
    if (!attachOnly && webview !== undefined) throw new Error('Use browser_manage attach for an existing App WebView.');
    return this.open(platform as Platform, deviceId as string | undefined, webview as string | undefined, attachOnly, deadline);
  }

  private async launchForm(variant: string | undefined, deviceId?: unknown): Promise<ProviderLaunchForm> {
    const selectedVariant = initialForm.variants?.find(entry => entry.id === variant)?.id ?? initialForm.variant!;
    const platform = selectedVariant.startsWith('ios') ? 'ios' : 'android';
    const native = selectedVariant.includes('-native');
    const operation = selectedVariant === platform || selectedVariant.endsWith('-launch') ? 'launch' : 'attach';
    const discovered = await (native && platform === 'ios' ? this.deps.discoverNative() : this.deps.discover(platform));
    const { problem } = discovered;
    const devices = discovered.devices.filter(phone => attachable(phone, operation === 'attach'));
    const ready = devices.filter(phone => phone.status === 'ready');
    const message = problem?.message ?? (ready.length ? undefined : native && platform === 'ios' ? nativePhoneHelp : phoneHelp[platform]);
    const form: ProviderLaunchForm = {
      ...initialForm,
      variant: selectedVariant,
      operation,
      values: { platform, ...(native ? { nativeApp: true } : {}) },
      inputSchema: {
        ...initialForm.inputSchema,
        properties: {
          deviceId: {
            ...deviceField,
            options: devices.map(option),
            ...(ready.length === 1 ? { default: ready[0].id } : {}),
          },
        },
      },
      blocked: !ready.length,
      ...(message ? { message: message.zh, locales: { en: { message: message.en } } } : {}),
    };
    if (native) return {
      ...form,
      inputSchema: { ...form.inputSchema, properties: {
        ...form.inputSchema.properties,
        appId: { type: 'string', title: platform === 'ios' ? 'App Bundle ID' : 'Android package name',
          ...(operation === 'attach' ? { description: '留空时接入当前设备屏幕。', locales: { en: { description: 'Leave blank to attach to the device screen.' } } } : {}) },
        ...(operation === 'launch' ? {
          url: metadata.browserType.inputSchema!.properties.url,
          nativeMode: { type: 'string', title: '控制目标', options: [
            { value: 'screen', label: '设备屏幕' }, { value: 'app', label: '指定 App' },
          ] },
        } : {}),
      }, required: operation === 'launch' ? [...(form.inputSchema.required ?? []), 'appId'] : form.inputSchema.required },
    };
    if (selectedVariant !== 'android-webview') return form;
    const selected = typeof deviceId === 'string' ? ready.find(phone => phone.id === deviceId)
      : ready.length === 1 ? ready[0] : undefined;
    const views = selected ? await this.deps.discoverWebViews(selected).catch(() => []) : [];
    const webviewMessage = selected && !views.length ? {
      zh: '请在手机上打开已开启 WebView 调试的 App 网页，然后重新查询。',
      en: 'Open a page in an app that enables WebView debugging, then query again.',
    } : message;
    return {
      ...form,
      variant: 'android-webview',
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
        required: ['deviceId', 'webview'],
      },
      ...(webviewMessage ? { message: webviewMessage.zh, locales: { en: { message: webviewMessage.en } } } : {}),
    };
  }

  private serializeDevice<T>(platform: Platform, deviceId: string, action: () => Promise<T>): Promise<T> {
    const key = `${platform}:${deviceId}`;
    const queued = (this.deviceQueues.get(key) ?? Promise.resolve()).then(action);
    this.deviceQueues.set(key, queued);
    const clear = () => { if (this.deviceQueues.get(key) === queued) this.deviceQueues.delete(key); };
    void queued.then(clear, clear);
    return queued;
  }

  private async openNative(platform: Platform, deviceId?: string, appId?: string, attachOnly = false, deadline?: number,
    mode: IosNativeMode = appId ? 'app' : 'screen', url?: string): Promise<ProviderBrowser> {
    if (mode === 'app' && !appId) throw new PageActionPreconditionError('Supply appId to select a native App target.');
    if (mode === 'screen' && appId && attachOnly)
      throw new PageActionPreconditionError('Omit appId to attach to the current screen, or allow launch to open the specified App.');
    const signal = this.shutdown.signal;
    const { devices, problem } = await (platform === 'ios' ? this.deps.discoverNative() : this.deps.discover(platform));
    if (problem) throw new Error(`${problem.code}: ${problem.message.en}`);
    const ready = devices.filter(phone => phone.status === 'ready' && attachable(phone, attachOnly));
    if (!deviceId && ready.length > 1) throw new Error('Supply providerOptions.deviceId to select a phone.');
    const phone = deviceId ? ready.find(candidate => candidate.id === deviceId) : ready[0];
    if (!phone) throw new Error(`DEVICE_NOT_READY: ${platform === 'ios' ? nativePhoneHelp.en : phoneHelp.android.en}`);
    const targetAppId = mode === 'app' ? appId : undefined;
    const key = createHash('sha256').update(`${phone.id}\0${targetAppId ?? ''}`).digest('hex').slice(0, 20);
    const browserId = `${platform}-native:${key}`;
    return this.serializeDevice(platform, phone.id, async () => {
      signal.throwIfAborted();
      const previous = this.phones.get(browserId);
      if (previous?.native && previous.browser.status === 'connected') {
        if (appId) {
          if (mode === 'app') await previous.native.bringToForeground(attachOnly, deadline, signal, url);
          else if (!attachOnly) await previous.native.launchOnScreen(appId, deadline, signal, url);
          this.invalidateWebTargets(platform, phone.id);
        }
        return previous.browser;
      }
      if ([...this.phones.values()].some(entry => entry.deviceId === phone.id && entry.platform === platform && entry.native))
        throw new Error('Detach the existing native target on this phone before connecting another App.');
      const native = await (platform === 'ios' ? IosNative.open(phone, appId, attachOnly, signal, deadline, mode, url) :
        this.deps.openAndroidNative(phone, appId, attachOnly, signal, deadline, mode, url));
      if (signal.aborted) { await native.dispose(); signal.throwIfAborted(); }
      if (appId && !attachOnly) this.invalidateWebTargets(platform, phone.id);
      const actions = native.actions;
      const browser: ProviderBrowser = {
        browserId, name: native.title, status: 'connected', persistence: 'ephemeral',
        ownership: native.owned ? 'owned' : 'attached', operations: native.owned ? ['close', 'detach'] : ['detach'],
        control: { kind: 'provider', capabilities: { actions, screenshot: actions.includes('page_screenshot') ? 'native' : 'none' } },
        details: { platform, connection: phone.connection, ...(targetAppId ? { appId: targetAppId } : {}) },
      };
      this.phones.set(browserId, { browser, native, nativeTarget: true, platform, deviceId: phone.id, missedProbes: 0 });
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
      if (phone.connection !== 'usb')
        throw new PageActionPreconditionError('Native Safari UI requires a trusted iPhone connected to this Mac over USB.');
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
      this.phones.delete(browserId);
      this.publish();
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
    const { devices, problem } = await this.deps.discover(platform);
    assertPending();
    if (problem) throw new Error(`${problem.code}: ${problem.message.en}`);
    const ready = devices.filter(phone => phone.status === 'ready' && attachable(phone, attachOnly));
    const phone = deviceId ? devices.find(candidate => candidate.id === deviceId) : ready[0];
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
        operations: ['detach'],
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
      this.phones.set(browserId, { browser, link, connection, safari, webview, files, platform, deviceId: phone.id,
        disposeSafariNative: native?.dispose, browserLaunched: !attachOnly, missedProbes: 0 });
      this.publish();
      return browser;
    } catch (error) {
      await Promise.allSettled([connection?.dispose(), link.dispose()]);
      throw error;
    }
  }

  private async disconnect(entry: AttachedPhone, release = false): Promise<void> {
    if (entry.cleanup) return entry.cleanup;
    if (entry.native) {
      const native = entry.native;
      entry.native = undefined;
      entry.browser = { ...entry.browser, status: 'running_disconnected', control: { kind: 'none' } };
      this.publish();
      await native.dispose();
      return;
    }
    if (!entry.connection && !entry.link) return;
    const connection = entry.connection;
    entry.browser = { ...entry.browser, status: 'running_disconnected', control: { kind: 'none' } };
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
