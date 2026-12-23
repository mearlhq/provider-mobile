import { afterEach, describe, expect, it, vi } from 'vitest';
import { MobileProvider } from '../provider.js';
import type { AndroidWebView } from '../android-webviews.js';
import type { Phone, Platform } from '../devices.js';
import { IosNative } from '../ios-native.js';
import { AndroidNative } from '../android-native.js';

const { publish } = vi.hoisted(() => ({ publish: vi.fn() }));
vi.mock('@mearl/provider', async importOriginal => {
  const sdk = await importOriginal<typeof import('@mearl/provider')>();
  return {
    ...sdk,
    createProviderServer: (options: Parameters<typeof sdk.createProviderServer>[0]) => ({
      runtime: sdk.createProviderRuntime(options.definition),
      start: async () => {},
      stop: async () => {},
      updateBrowsers: publish,
    }),
  };
});

const wifi: Phone = { id: '192.0.2.1:5555', name: 'Pixel', connection: 'wifi', status: 'ready' };
const usb: Phone = { id: 'abcd-1234', name: 'Phone', connection: 'usb', status: 'ready' };
const unauthorized: Phone = { ...usb, id: 'other-phone', status: 'unauthorized' };

function fixture(devices: Phone[] = [wifi], views: AndroidWebView[] = []) {
  const invoke = vi.fn(async () => ({ tabs: [{ tabId: 12 }] }));
  const stopHost = vi.fn(async () => {});
  const stopLink = vi.fn(async () => {});
  const launchBrowser = vi.fn(async (_platform: Platform, _phone: Phone, _signal: AbortSignal) => {});
  const openLink = vi.fn(async (platform: Platform, phone: Phone) => ({
    port: 52111,
    endpoint: 'ws://127.0.0.1:52111/devtools/browser/example',
    dispose: stopLink,
    launchSafari: platform === 'ios' ? (signal: AbortSignal) => launchBrowser(platform, phone, signal) : undefined,
  }));
  const isAlive = vi.fn(() => true);
  const openConnection = vi.fn(async () => ({ invoke, isAlive, dispose: stopHost }));
  const probe = vi.fn(async () => true);
  const openAndroidNative = vi.fn<typeof AndroidNative.open>();
  const provider = new MobileProvider({
    discover: async (platform: Platform) => ({ platform, devices }),
    discoverNative: async () => ({ platform: 'ios', devices }),
    openAndroidNative,
    discoverWebViews: vi.fn(async () => views),
    launchBrowser,
    openLink,
    openConnection,
    probe,
  });
  return {
    provider,
    openAndroidNative,
    runtime: provider.server.runtime,
    launchBrowser,
    openLink,
    openConnection,
    invoke,
    isAlive,
    stopHost,
    stopLink,
    probe,
  };
}

afterEach(() => {
  publish.mockClear();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('mobile Provider runtime', () => {
  it('launches Safari before opening the Simulator inspector and only attaches to booted devices', async () => {
    const simulator: Phone = { id: 'sim-1', name: 'iPhone Simulator', connection: 'simulator', status: 'ready', booted: false };
    const { runtime, launchBrowser, openLink } = fixture([simulator]);
    const attachForm = await runtime.getLaunchForm({ variant: 'ios-webview', values: {} });
    expect(attachForm.blocked).toBe(true);
    await expect(runtime.attach({ platform: 'ios', deviceId: simulator.id })).rejects.toThrow('DEVICE_NOT_READY');
    const browser = await runtime.launch({ platform: 'ios', deviceId: simulator.id });
    expect(browser.details).toMatchObject({ connection: 'simulator' });
    expect(launchBrowser).toHaveBeenCalledExactlyOnceWith('ios', simulator, expect.any(AbortSignal));
    expect(launchBrowser.mock.invocationCallOrder[0]).toBeLessThan(openLink.mock.invocationCallOrder[0]);
    await runtime.detach({ browserId: browser.browserId });
  });

  it('routes native iOS instances through the existing action and close contracts', async () => {
    const { runtime, openLink, launchBrowser } = fixture([usb]);
    const invoke = vi.fn(async () => ({ clicked: true }));
    const close = vi.fn(async () => {});
    const dispose = vi.fn(async () => {});
    const native = vi.spyOn(IosNative, 'open').mockResolvedValue({
      title: 'Native test app', owned: true, actions: ['page_click', 'page_screenshot', 'tab_list', 'run_actions'], invoke, close, dispose,
    } as unknown as IosNative);
    const form = await runtime.getLaunchForm({ variant: 'ios-native', values: {} });
    expect(form).toMatchObject({ variant: 'ios-native', values: { platform: 'ios', nativeApp: true } });
    expect(form.inputSchema.properties).toHaveProperty('appId');
    const browser = await runtime.launch({ platform: 'ios', nativeApp: true, appId: 'example.test.app' });
    const act = (action: 'run_actions' | 'page_eval', data: Record<string, any>) => runtime.invokeAction({ browserId: browser.browserId, action, data });
    expect(browser).toMatchObject({ status: 'connected', ownership: 'owned', operations: ['close', 'detach', 'access'] });
    expect(native).toHaveBeenCalledWith(usb, 'example.test.app', false, expect.any(AbortSignal), undefined, 'app', undefined);
    expect(openLink).not.toHaveBeenCalled();
    expect(launchBrowser).not.toHaveBeenCalled();
    const batch = await act('run_actions', { tabId: 1, actions: [
      { action: 'page_click', data: { selector: '@e1' } },
      { action: 'page_eval', data: { expression: '1' } },
      { action: 'page_click', data: { selector: '@e2' } },
    ] });
    expect(batch).toMatchObject({ completedSteps: 1, failedStep: 1, error: expect.stringContaining('page_eval') });
    expect(invoke).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ action: 'page_click', data: { tabId: 1, selector: '@e1' } }));
    await expect(act('page_eval', { tabId: 1, expression: '1' })).rejects.toThrow('page_eval');
    await expect(runtime.close({ browserId: browser.browserId })).resolves.toEqual({ closed: true });
    expect(close).toHaveBeenCalledOnce();
    expect(dispose).toHaveBeenCalledOnce();
    expect(publish).toHaveBeenLastCalledWith([]);
  });

  it.each(['android', 'ios'] as const)('exposes link launch only for native launch and forwards each URL on %s', async platform => {
    const { runtime, openAndroidNative } = fixture([usb]);
    const launchOnScreen = vi.fn(async () => {});
    const native = { title: 'Test screen', owned: false, actions: [], launchOnScreen };
    const open = platform === 'android' ?
      openAndroidNative.mockResolvedValue(native as unknown as AndroidNative) :
      vi.spyOn(IosNative, 'open').mockResolvedValue(native as unknown as IosNative);
    const appId = 'org.mearl.fixture';
    const url = 'exampleapp://detail/1';
    const secondUrl = 'exampleapp://detail/2';
    const options = { platform, nativeApp: true, appId, nativeMode: 'screen', url };
    const form = await runtime.getLaunchForm({ variant: `${platform}-native-launch`, values: {} });
    expect(form.inputSchema.properties).toHaveProperty('url');
    expect(form.inputSchema.required).not.toContain('url');
    const attachForm = await runtime.getLaunchForm({ variant: `${platform}-native`, values: {} });
    expect(attachForm.inputSchema.properties).not.toHaveProperty('url');

    await expect(runtime.attach(options)).rejects.toThrow('Use url with browser_manage launch');
    await expect(runtime.launch({ platform, url })).rejects.toThrow('nativeApp: true');
    await expect(runtime.launch({ ...options, url: 'relative/path' })).rejects.toThrow('absolute URL');
    if (platform === 'ios') {
      expect(form.inputSchema.properties).not.toHaveProperty('activity');
      expect(form.inputSchema.properties).not.toHaveProperty('categories');
      await expect(runtime.launch({ ...options, activity: 'com.example.BrowserActivity' })).rejects.toThrow('Android URL launches');
      await expect(runtime.launch({ ...options, categories: ['BROWSABLE'] })).rejects.toThrow('Android URL launches');
    } else {
      expect(form.inputSchema.properties).toHaveProperty('activity');
      expect(form.inputSchema.properties).toHaveProperty('categories');
    }
    expect(open).not.toHaveBeenCalled();

    const browser = await runtime.launch(options);
    if (platform === 'android') {
      expect(open).toHaveBeenCalledExactlyOnceWith(usb, appId, false, expect.any(AbortSignal), undefined, 'screen', url, undefined);
    } else {
      expect(open).toHaveBeenCalledExactlyOnceWith(usb, appId, false, expect.any(AbortSignal), undefined, 'screen', url);
    }
    await expect(runtime.launch({ ...options, url: secondUrl })).resolves.toEqual(browser);
    if (platform === 'android') {
      expect(launchOnScreen).toHaveBeenCalledExactlyOnceWith(appId, undefined, expect.any(AbortSignal), secondUrl, undefined);
    } else {
      expect(launchOnScreen).toHaveBeenCalledExactlyOnceWith(appId, undefined, expect.any(AbortSignal), secondUrl);
    }
  });

  it('forwards Android activity and categories with a launch URL', async () => {
    const { runtime, openAndroidNative } = fixture([usb]);
    const native = { title: 'Test screen', owned: false, actions: [], launchOnScreen: vi.fn(async () => {}) };
    openAndroidNative.mockResolvedValue(native as unknown as AndroidNative);
    const appId = 'org.mearl.fixture';
    const url = 'https://example.test/item';
    await runtime.launch({
      platform: 'android', nativeApp: true, appId, nativeMode: 'screen', url,
      activity: 'com.example.BrowserActivity', categories: ['BROWSABLE'],
    });
    expect(openAndroidNative).toHaveBeenCalledExactlyOnceWith(
      usb, appId, false, expect.any(AbortSignal), undefined, 'screen', url,
      { activity: 'com.example.BrowserActivity', categories: ['BROWSABLE'] },
    );
  });

  it('keeps an attached iOS screen running on detach', async () => {
    const { runtime } = fixture([usb]);
    const dispose = vi.fn(async () => {});
    const close = vi.fn(async () => {});
    vi.spyOn(IosNative, 'open').mockResolvedValue({
      title: 'iPhone screen', owned: false, actions: ['page_screenshot', 'tab_list'], close, dispose,
    } as unknown as IosNative);
    const browser = await runtime.attach({ platform: 'ios', nativeApp: true });
    expect(browser).toMatchObject({ ownership: 'attached', operations: ['detach', 'access'] });
    await expect(runtime.detach({ browserId: browser.browserId })).resolves.toEqual({ detached: true });
    expect(dispose).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();
  });

  it('registers Android native targets alongside Chrome with the same public actions', async () => {
    const { runtime, openAndroidNative } = fixture();
    const invoke = vi.fn(async () => ({ snapshot: 'Android tree' }));
    const dispose = vi.fn(async () => {});
    openAndroidNative.mockResolvedValueOnce({
      title: 'Android screen', owned: false, actions: ['page_snapshot'], invoke, dispose, invalidate: vi.fn(),
    } as unknown as AndroidNative);
    const form = await runtime.getLaunchForm({ variant: 'android-native', values: {} });
    expect(form).toMatchObject({ variant: 'android-native', values: { platform: 'android', nativeApp: true } });
    const app = await runtime.attach({ platform: 'android', nativeApp: true });
    const browser = await runtime.launch({ platform: 'android' });
    expect(app.browserId).toMatch(/^android-native:/);
    expect(browser.browserId).not.toEqual(app.browserId);
    await expect(runtime.invokeAction({ browserId: app.browserId, action: 'page_snapshot', data: { tabId: 1 } }))
      .resolves.toEqual({ snapshot: 'Android tree' });
    await runtime.detach({ browserId: app.browserId });
    expect(dispose).toHaveBeenCalledOnce();
    await expect(runtime.invokeAction({ browserId: browser.browserId, action: 'tab_list', data: {} })).resolves.toBeDefined();
  });

  it('orders iOS foreground changes with native actions and reuses both browser identifiers', async () => {
    const { runtime, launchBrowser } = fixture([usb]);
    let finish!: (value: unknown) => void;
    const invoke = vi.fn(() => new Promise(resolve => { finish = resolve; }));
    const invalidate = vi.fn();
    const bringToForeground = vi.fn(async () => {});
    vi.spyOn(IosNative, 'open').mockResolvedValueOnce({
      title: 'Fixture', owned: false, actions: ['page_click'], invoke, invalidate, bringToForeground,
    } as unknown as IosNative);
    const app = { platform: 'ios', nativeApp: true, appId: 'org.mearl.fixture' };
    const native = await runtime.launch(app);
    const web = await runtime.attach({ platform: 'ios' });
    const click = runtime.invokeAction({ browserId: native.browserId, action: 'page_click', data: { tabId: 1, selector: '@e1' } });
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledOnce());
    const switchToSafari = runtime.launch({ platform: 'ios' });
    await Promise.resolve();
    expect(launchBrowser).not.toHaveBeenCalled();
    finish({ clicked: true });
    await expect(click).resolves.toEqual({ clicked: true });
    await expect(switchToSafari).resolves.toMatchObject({ browserId: web.browserId });
    expect(invalidate).toHaveBeenCalledBefore(launchBrowser);
    await expect(runtime.launch(app)).resolves.toMatchObject({ browserId: native.browserId });
    expect(bringToForeground).toHaveBeenCalledOnce();
  });

  it('attaches to existing iOS App WebViews without foregrounding Safari', async () => {
    const { runtime, launchBrowser, openLink } = fixture([usb]);
    const form = await runtime.getLaunchForm({ variant: 'ios-webview', values: {} });
    expect(form).toMatchObject({ variant: 'ios', operation: 'attach', values: { platform: 'ios' } });
    expect(form.inputSchema.properties.target).toMatchObject({ default: 'webview' });
    const nestedForm = await runtime.getLaunchForm({ variant: 'ios', values: { target: 'webview' } });
    expect(nestedForm).toMatchObject({ variant: 'ios', operation: 'attach', values: { platform: 'ios' } });
    const browser = await runtime.attach({ platform: 'ios' });
    expect(launchBrowser).not.toHaveBeenCalled();
    expect(openLink).toHaveBeenCalledExactlyOnceWith('ios', usb, expect.any(AbortSignal));
    expect(await runtime.launch({ platform: 'ios' })).toEqual(browser);
    expect(launchBrowser).toHaveBeenCalledExactlyOnceWith('ios', usb, expect.any(AbortSignal));
    expect(openLink).toHaveBeenCalledTimes(1);
  });

  it('attaches to Android Chrome without starting it and requires an App identifier to launch native', async () => {
    const { runtime, launchBrowser, openLink, openAndroidNative } = fixture([usb]);
    const attached = await runtime.attach({ platform: 'android' });
    expect(attached.status).toBe('connected');
    expect(openLink).toHaveBeenCalledOnce();
    expect(launchBrowser).not.toHaveBeenCalled();
    await expect(runtime.launch({ platform: 'android' })).resolves.toEqual(attached);
    expect(launchBrowser).toHaveBeenCalledExactlyOnceWith('android', usb, expect.any(AbortSignal));
    await expect(runtime.launch({ platform: 'android' })).resolves.toEqual(attached);
    expect(launchBrowser).toHaveBeenCalledOnce();
    await expect(runtime.launch({ platform: 'android', nativeApp: true })).rejects.toThrow('Supply appId');
    expect(openAndroidNative).not.toHaveBeenCalled();
    const form = await runtime.getLaunchForm({ variant: 'android-native-launch', values: {} });
    expect(form).toMatchObject({ variant: 'android-native', operation: 'launch', values: { platform: 'android', nativeApp: true } });
    expect(form.inputSchema.required).toContain('appId');
    const nestedLaunch = await runtime.getLaunchForm({ variant: 'android-native', values: { target: 'launch' } });
    expect(nestedLaunch).toMatchObject({ variant: 'android-native', operation: 'launch' });
    expect(nestedLaunch.inputSchema.required).toContain('appId');
  });

  it('launches Android Chrome when a concurrent passive attach cannot connect', async () => {
    const { runtime, launchBrowser, openLink } = fixture([usb]);
    let rejectAttach!: (error: Error) => void;
    openLink.mockImplementationOnce(() => new Promise((_, reject) => { rejectAttach = reject; }));
    const attached = expect(runtime.attach({ platform: 'android' })).rejects.toThrow('Chrome is not running');
    await vi.waitFor(() => expect(openLink).toHaveBeenCalledOnce());
    const launched = runtime.launch({ platform: 'android' });
    rejectAttach(new Error('Chrome is not running'));
    await attached;
    await expect(launched).resolves.toMatchObject({ status: 'connected' });
    expect(launchBrowser).toHaveBeenCalledOnce();
    expect(openLink).toHaveBeenCalledTimes(2);
  });

  it('attaches to Android Chrome when a concurrent launch fails', async () => {
    const { runtime, launchBrowser, openLink } = fixture([usb]);
    let rejectLaunch!: (error: Error) => void;
    launchBrowser.mockImplementationOnce(() => new Promise((_, reject) => { rejectLaunch = reject; }));
    const launched = expect(runtime.launch({ platform: 'android' })).rejects.toThrow('Chrome could not open');
    await vi.waitFor(() => expect(launchBrowser).toHaveBeenCalledOnce());
    const attached = runtime.attach({ platform: 'android' });
    await Promise.resolve();
    rejectLaunch(new Error('Chrome could not open'));
    await launched;
    await expect(attached).resolves.toMatchObject({ status: 'connected' });
    expect(openLink).toHaveBeenCalledOnce();
    expect(launchBrowser).toHaveBeenCalledOnce();
  });

  it('keeps a passive Android connection without foregrounding after a concurrent launch expires', async () => {
    const { runtime, launchBrowser, openLink } = fixture([usb]);
    let unblock!: () => void;
    const waiting = new Promise<void>(resolve => { unblock = resolve; });
    const link = openLink.getMockImplementation()!;
    openLink.mockImplementationOnce(async (...args) => {
      await waiting;
      return link(...args);
    });
    const attached = runtime.attach({ platform: 'android' });
    await vi.waitFor(() => expect(openLink).toHaveBeenCalledOnce());
    const deadline = Date.now() + 5_000;
    const launched = expect(runtime.launch({ platform: 'android' }, { deadline })).rejects.toThrow('deadline exceeded');
    await Promise.resolve();
    vi.spyOn(Date, 'now').mockReturnValue(deadline);
    unblock();
    await launched;
    await expect(attached).resolves.toMatchObject({ status: 'connected' });
    expect(launchBrowser).not.toHaveBeenCalled();
  });

  it('launches Safari when its request arrives during an existing iOS WebView attachment', async () => {
    const { runtime, launchBrowser, openLink } = fixture([usb]);
    let unblock!: () => void;
    const waiting = new Promise<void>(resolve => { unblock = resolve; });
    const link = openLink.getMockImplementation()!;
    openLink.mockImplementationOnce(async (...args) => {
      await waiting;
      return link(...args);
    });
    const app = runtime.attach({ platform: 'ios' });
    await vi.waitFor(() => expect(openLink).toHaveBeenCalledTimes(1));
    const safari = runtime.launch({ platform: 'ios' });
    unblock();
    expect(await safari).toEqual(await app);
    expect(launchBrowser).toHaveBeenCalledExactlyOnceWith('ios', usb, expect.any(AbortSignal));
    expect(openLink).toHaveBeenCalledTimes(1);
  });

  it('does not return a stale Safari connection after a concurrent detach', async () => {
    const { runtime, launchBrowser } = fixture([usb]);
    const { browserId } = await runtime.attach({ platform: 'ios' });
    let unblock!: () => void;
    launchBrowser.mockImplementationOnce(() => new Promise<void>(resolve => { unblock = resolve; }));
    const safari = runtime.launch({ platform: 'ios' });
    await vi.waitFor(() => expect(launchBrowser).toHaveBeenCalledTimes(1));
    await runtime.detach({ browserId });
    const disconnected = expect(safari).rejects.toThrow('Phone disconnected');
    unblock();
    await disconnected;
    expect(await runtime.listBrowsers()).toEqual([]);
  });

  it('selects an Android App WebView without launching Chrome and identifies its tabs', async () => {
    const view = { socket: 'webview_devtools_remote_127', process: 'com.example.app:browser', packageId: 'com.example.app' };
    const { runtime, launchBrowser, openLink } = fixture([usb], [view]);
    const form = await runtime.getLaunchForm({ variant: 'android-webview', values: {} });
    expect(form.inputSchema.properties.webview).toMatchObject({ default: view.socket, options: [{ value: view.socket, label: view.process }] });
    const app = await runtime.attach({ platform: 'android', deviceId: usb.id, webview: view.socket });
    expect(launchBrowser).not.toHaveBeenCalled();
    expect(openLink).toHaveBeenCalledExactlyOnceWith('android', usb, expect.any(AbortSignal), view.socket);
    await expect(runtime.invokeAction({ browserId: app.browserId, action: 'tab_list', data: {} })).resolves.toEqual({
      tabs: [{ tabId: 12, appName: view.process, packageId: view.packageId }],
    });
    expect(app.control.kind).toBe('provider');
    if (app.control.kind === 'provider') {
      expect(app.control.capabilities.actions).not.toContain('tab_open');
      expect(app.control.capabilities.actions).not.toContain('tab_close');
    }
    expect((await runtime.launch({ platform: 'android', deviceId: usb.id })).browserId).not.toBe(app.browserId);
  });

  it('preselects the sole ready phone and leaves multiple ready phones for the user to choose', async () => {
    const single = await fixture([wifi, unauthorized]).runtime.getLaunchForm({
      variant: 'android',
      values: {},
    });
    expect(single.inputSchema.properties.deviceId.default).toBe(wifi.id);

    const multiple = await fixture([wifi, usb]).runtime.getLaunchForm({
      variant: 'android',
      values: {},
    });
    expect(multiple.inputSchema.properties.deviceId.default).toBeUndefined();
  });

  it('uses the selected platform in the GUI and blocks unauthorized devices', async () => {
    const { runtime } = fixture([unauthorized]);
    const form = await runtime.getLaunchForm({ variant: 'ios', values: {} });
    expect(form).toMatchObject({
      variant: 'ios',
      values: { platform: 'ios' },
      blocked: true,
      inputSchema: {
        properties: { deviceId: { options: [{ value: unauthorized.id, disabled: true }] } },
      },
    });
    await expect(runtime.launch({ platform: 'windows' })).rejects.toThrow(/platform/);
    await expect(
      runtime.launch({ platform: 'android', deviceId: unauthorized.id }),
    ).rejects.toThrow(/DEVICE_NOT_READY/);
  });

  it('starts one device only once, dispatches supported actions, and detaches without closing tabs', async () => {
    const { runtime, launchBrowser, openLink, invoke, stopHost, stopLink } = fixture();
    const [browser, repeated] = await Promise.all([
      runtime.launch({ platform: 'android' }),
      runtime.launch({ platform: 'android', deviceId: wifi.id }),
    ]);
    expect(repeated).toEqual(browser);
    expect(await runtime.launch({ platform: 'android' })).toEqual(browser);
    expect(launchBrowser).toHaveBeenCalledExactlyOnceWith('android', wifi, expect.any(AbortSignal));
    expect(launchBrowser).toHaveBeenCalledBefore(openLink);
    expect(openLink).toHaveBeenCalledTimes(1);
    expect(browser).toMatchObject({
      ownership: 'attached',
      persistence: 'ephemeral',
      operations: ['detach', 'access'],
      details: { platform: 'android', connection: 'wifi' },
    });
    expect(JSON.stringify(browser)).not.toContain(wifi.id);
    expect(JSON.stringify(browser)).not.toContain('52111');
    expect(await runtime.listBrowsers()).toEqual([browser]);
    expect(publish).toHaveBeenCalledWith([browser]);
    await expect(
      runtime.invokeAction({ browserId: browser.browserId, action: 'tab_list', data: {} }),
    ).resolves.toEqual({ tabs: [{ tabId: 12 }] });
    await expect(
      runtime.invokeAction({ browserId: browser.browserId, action: 'tab_group', data: {} }),
    ).rejects.toThrow(/does not support/);
    await expect(runtime.detach({ browserId: browser.browserId })).resolves.toEqual({
      detached: true,
    });
    expect(invoke).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'browser_release' }));
    expect(stopHost).toHaveBeenCalledOnce();
    expect(stopLink).toHaveBeenCalledOnce();
    expect(await runtime.listBrowsers()).toEqual([]);
    expect(publish).toHaveBeenLastCalledWith([]);
  });

  it('allows a fresh launch after the device rejects the first launch', async () => {
    const { runtime, launchBrowser, openLink, stopLink, openConnection } = fixture([usb]);
    launchBrowser.mockRejectedValueOnce(new Error('Unlock the iPhone'));
    await expect(runtime.launch({ platform: 'ios' })).rejects.toThrow('Unlock the iPhone');
    expect(openLink).toHaveBeenCalledOnce();
    expect(stopLink).toHaveBeenCalledOnce();
    expect(openConnection).not.toHaveBeenCalled();
    expect(await runtime.listBrowsers()).toEqual([]);
    await expect(runtime.launch({ platform: 'ios' })).resolves.toMatchObject({ status: 'connected' });
    expect(launchBrowser).toHaveBeenLastCalledWith('ios', usb, expect.any(AbortSignal));
  });

  it('requires a device ID for an ambiguous agent request and advertises mobile actions on iOS', async () => {
    const { runtime } = fixture([usb, wifi]);
    await expect(runtime.launch({ platform: 'android' })).rejects.toThrow(
      /MULTIPLE_DEVICES:.*mearl mobile --help.*providerOptions\.deviceId/,
    );
    const browser = await runtime.launch({ platform: 'ios', deviceId: usb.id });
    expect(browser.control).toMatchObject({
      kind: 'provider',
      capabilities: { actions: expect.arrayContaining(['page_snapshot', 'page_inspect', 'page_frames', 'get_events', 'run_actions']) },
    });
    await expect(
      runtime.invokeAction({ browserId: browser.browserId, action: 'tab_close', data: {} }),
    ).rejects.toThrow(/only close tabs opened/);
  });

  it('routes Safari URL navigation, refresh, typing, scrolling, and waiting to the Native Host', async () => {
    const { runtime, invoke } = fixture([usb]);
    const { browserId } = await runtime.launch({ platform: 'ios' });

    const actions = [
      { action: 'page_navigate', data: { tabId: 12, url: 'https://example.com/' } },
      { action: 'page_navigate', data: { tabId: 12, refresh: true } },
      { action: 'page_type', data: { tabId: 12, selector: 'input', text: 'test' } },
      { action: 'page_scroll', data: { tabId: 12, direction: 'down' } },
      { action: 'page_wait', data: { tabId: 12, selector: 'button', state: 'visible' } },
      { action: 'page_frames', data: { tabId: 12 } },
      { action: 'page_inspect', data: { tabId: 12, selector: 'button' } },
      { action: 'get_events', data: { tabId: 12 } },
    ] as const;
    for (const input of actions) {
      const request = { browserId, ...input };
      await runtime.invokeAction(request);
      expect(invoke).toHaveBeenLastCalledWith(expect.objectContaining(request));
    }

    expect(invoke).toHaveBeenCalledTimes(actions.length);
  });

  it('explains how to open the first Safari page and preserves the real tab list once it appears', async () => {
    const { runtime, invoke } = fixture([usb]);
    const { browserId } = await runtime.launch({ platform: 'ios' });
    const request = { browserId, action: 'tab_list' as const, data: {} };
    invoke.mockResolvedValueOnce({ tabs: [] });
    await expect(runtime.invokeAction(request)).resolves.toEqual({
      tabs: [],
      hint: expect.stringContaining('open a webpage in Safari'),
    });
    await expect(runtime.invokeAction(request)).resolves.toEqual({ tabs: [{ tabId: 12 }] });
  });

  it('advertises and routes native Chrome actions on Android only', async () => {
    const { runtime, invoke } = fixture();
    const { browserId, control } = await runtime.launch({ platform: 'android' });
    expect(control).toMatchObject({
      capabilities: {
        nativeDialogs: true,
        actions: expect.arrayContaining([
          'tab_open', 'tab_close', 'page_hover', 'page_drag', 'get_cookie', 'set_cookie',
          'send_request', 'set_mock', 'get_mocks', 'set_rule', 'get_rules', 'set_timezone',
        ]),
      },
    });
    const request = { browserId, action: 'tab_open', data: { url: 'https://example.com/' } };
    await runtime.invokeAction(request);
    expect(invoke).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(request));
  });

  it('preserves Safari adaptations and stops a batch at the first unsupported step', async () => {
    const { runtime, invoke } = fixture([usb]);
    const { browserId } = await runtime.launch({ platform: 'ios' });
    const deadline = Date.now() + 5_000;
    const result = await runtime.invokeAction({
      browserId,
      action: 'run_actions',
      deadline,
      data: {
        tabId: 12,
        actions: [
          { action: 'page_press', data: { key: 'Escape', observe: { mode: 'delta' } } },
          { action: 'tab_close' },
          { action: 'page_eval', data: { expression: 'location.href' } },
        ],
      },
    });
    expect(result).toMatchObject({
      completedSteps: 1,
      failedStep: 1,
      error: expect.stringMatching(/only close tabs opened/),
      results: [{ action: 'page_press', success: true }, { action: 'tab_close', success: false }],
    });
    expect(invoke).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      action: 'page_press',
      deadline,
      data: { tabId: 12, key: 'Escape', pressMode: 'dom', observe: false },
    }));
  });

  it('cleans up a failed attach and removes the entry on link loss before allowing a new attach', async () => {
    vi.useFakeTimers();
    const { provider, runtime, openConnection, probe, stopLink } = fixture();
    await provider.start();
    openConnection.mockRejectedValueOnce(new Error('Could not start host'));
    await expect(runtime.launch({ platform: 'android' })).rejects.toThrow('Could not start host');
    expect(stopLink).toHaveBeenCalledOnce();
    expect(await runtime.listBrowsers()).toEqual([]);
    const browser = await runtime.launch({ platform: 'android' });
    probe.mockResolvedValue(false);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(await runtime.listBrowsers()).toEqual([]);
    const reattached = await runtime.launch({ platform: 'android' });
    expect(reattached).toEqual(browser);
    await provider.stop();
    expect(stopLink).toHaveBeenCalledTimes(3);
  });

  it('retires and removes a stopped Native Host even if the forwarding endpoint still responds', async () => {
    vi.useFakeTimers();
    const { provider, runtime, openConnection, isAlive } = fixture();
    await provider.start();
    const browser = await runtime.launch({ platform: 'android' });
    isAlive.mockReturnValueOnce(false);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await runtime.listBrowsers()).toEqual([]);
    expect(await runtime.launch({ platform: 'android' })).toEqual(browser);
    expect(openConnection).toHaveBeenCalledTimes(2);
    await provider.stop();
  });

  it('removes a native target from the browser list after consecutive failed probes', async () => {
    vi.useFakeTimers();
    const { provider, runtime, openAndroidNative } = fixture([usb]);
    const alive = vi.fn(async () => false);
    const dispose = vi.fn(async () => {});
    openAndroidNative.mockResolvedValueOnce({
      title: 'Android screen',
      owned: false,
      actions: ['page_screenshot', 'tab_list'],
      alive,
      dispose,
      invalidate: vi.fn(),
    } as unknown as AndroidNative);
    await provider.start();
    await runtime.attach({ platform: 'android', nativeApp: true });
    expect(await runtime.listBrowsers()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(await runtime.listBrowsers()).toEqual([]);
    expect(dispose).toHaveBeenCalledOnce();
    await provider.stop();
  });

  it('disposes the iOS debug link even when native host cleanup fails', async () => {
    const { provider, runtime, stopHost, stopLink } = fixture([usb]);
    const browser = await runtime.launch({ platform: 'ios' });
    stopHost.mockRejectedValueOnce(new Error('Native Host cleanup failed'));

    await expect(runtime.detach({ browserId: browser.browserId })).rejects.toThrow('Native Host cleanup failed');
    expect(stopLink).toHaveBeenCalledOnce();
    await provider.stop();
  });

  it('exposes an on-demand live screen access URL and revokes it on detach', async () => {
    const png = Buffer.alloc(32, 0);
    Buffer.from('89504e470d0a1a0a', 'hex').copy(png, 0);
    png.writeUInt32BE(720, 16);
    png.writeUInt32BE(1280, 20);
    const { provider, runtime, openAndroidNative } = fixture([usb]);
    const performScreenAction = vi.fn(async () => {});
    openAndroidNative.mockResolvedValueOnce({
      title: 'Android screen',
      owned: false,
      actions: ['page_screenshot', 'page_click', 'tab_list'],
      dispose: vi.fn(async () => {}),
      invalidate: vi.fn(),
      captureScreen: vi.fn(async () => ({ bytes: png, mimeType: 'image/png', width: 720, height: 1280 })),
      performScreenAction,
    } as unknown as AndroidNative);

    const browser = await runtime.attach({ platform: 'android', nativeApp: true });
    expect(browser.operations).toContain('access');
    const access = await runtime.getAccess({ browserId: browser.browserId });
    expect(access).toMatchObject({ kind: 'mobile-screen', sensitive: true });

    const viewUrl = new URL(access.url);
    expect(viewUrl.hostname).toBe('127.0.0.1');
    const frameUrl = new URL('/frame', viewUrl.origin);
    frameUrl.searchParams.set('browser', browser.browserId);
    frameUrl.searchParams.set('token', viewUrl.searchParams.get('token')!);
    frameUrl.searchParams.set('waitMs', '1000');
    const frameRes = await fetch(frameUrl);
    expect(frameRes.status).toBe(200);
    expect(await frameRes.json()).toMatchObject({
      browserId: browser.browserId,
      status: 'live',
      interactive: true,
      frame: { width: 720, height: 1280, mimeType: 'image/png' },
    });

    await runtime.detach({ browserId: browser.browserId });
    expect((await fetch(frameUrl)).status).toBe(401);
    await provider.stop();
  });

  it('skips discovery when attaching directly to an iOS Wi-Fi IP spec', async () => {
    const discover = vi.fn(async (platform: Platform) => ({ platform, devices: [] as Phone[] }));
    const discoverNative = vi.fn(async () => ({ platform: 'ios' as const, devices: [] as Phone[] }));
    const provider = new MobileProvider({ discover, discoverNative });
    const spy = vi.spyOn(provider as unknown as { resolveDirectWifi: () => Promise<Phone | undefined> }, 'resolveDirectWifi')
      .mockResolvedValue(undefined);
    await expect(provider.server.runtime.attach({ platform: 'ios', deviceId: '00008110-001234567890ABCD@192.0.2.50' }))
      .rejects.toThrow('DEVICE_NOT_READY');
    await expect(provider.server.runtime.attach({ platform: 'ios', nativeApp: true, deviceId: '192.0.2.50' }))
      .rejects.toThrow('DEVICE_NOT_READY');
    expect(spy).toHaveBeenCalledTimes(2);
    expect(discover).not.toHaveBeenCalled();
    expect(discoverNative).not.toHaveBeenCalled();
    await provider.stop();
  });
});
