import { afterEach, describe, expect, it, vi } from 'vitest';
import { MobileProvider } from '../provider.js';
import type { AndroidWebView } from '../android-webviews.js';
import type { Phone, Platform } from '../devices.js';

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
  const launchBrowser = vi.fn(async () => {});
  const openLink = vi.fn(async () => ({
    port: 52111,
    endpoint: 'ws://127.0.0.1:52111/devtools/browser/example',
    dispose: stopLink,
  }));
  const isAlive = vi.fn(() => true);
  const openConnection = vi.fn(async () => ({ invoke, isAlive, dispose: stopHost }));
  const probe = vi.fn(async () => true);
  const provider = new MobileProvider({
    discover: async (platform: Platform) => ({ platform, devices }),
    discoverWebViews: vi.fn(async () => views),
    launchBrowser,
    openLink,
    openConnection,
    probe,
  });
  return {
    provider,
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
  vi.useRealTimers();
});

describe('mobile Provider runtime', () => {
  it('attaches to existing iOS App WebViews without foregrounding Safari', async () => {
    const { runtime, launchBrowser, openLink } = fixture([usb]);
    const form = await runtime.getLaunchForm({ variant: 'ios-webview', values: {} });
    expect(form).toMatchObject({ variant: 'ios-webview', values: { platform: 'ios', attachExisting: true } });
    const browser = await runtime.launch({ platform: 'ios', attachExisting: true });
    expect(launchBrowser).not.toHaveBeenCalled();
    expect(openLink).toHaveBeenCalledExactlyOnceWith('ios', usb, expect.any(AbortSignal));
    expect(await runtime.launch({ platform: 'ios' })).toEqual(browser);
    expect(launchBrowser).toHaveBeenCalledExactlyOnceWith('ios', usb, expect.any(AbortSignal));
    expect(openLink).toHaveBeenCalledTimes(1);
  });

  it('launches Safari when its request arrives during an existing iOS WebView attachment', async () => {
    const { runtime, launchBrowser, openLink } = fixture([usb]);
    let unblock!: () => void;
    const waiting = new Promise<void>(resolve => { unblock = resolve; });
    const link = openLink.getMockImplementation()!;
    openLink.mockImplementationOnce(async () => {
      await waiting;
      return link();
    });
    const app = runtime.launch({ platform: 'ios', attachExisting: true });
    await vi.waitFor(() => expect(openLink).toHaveBeenCalledTimes(1));
    const safari = runtime.launch({ platform: 'ios' });
    unblock();
    expect(await safari).toEqual(await app);
    expect(launchBrowser).toHaveBeenCalledExactlyOnceWith('ios', usb, expect.any(AbortSignal));
    expect(openLink).toHaveBeenCalledTimes(1);
  });

  it('does not return a stale Safari connection after a concurrent detach', async () => {
    const { runtime, launchBrowser } = fixture([usb]);
    const { browserId } = await runtime.launch({ platform: 'ios', attachExisting: true });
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
    const app = await runtime.launch({ platform: 'android', deviceId: usb.id, webview: view.socket });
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
      operations: ['detach'],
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
    const { runtime, launchBrowser, openLink } = fixture([usb]);
    launchBrowser.mockRejectedValueOnce(new Error('Unlock the iPhone'));
    await expect(runtime.launch({ platform: 'ios' })).rejects.toThrow('Unlock the iPhone');
    expect(openLink).not.toHaveBeenCalled();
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

  it('cleans up a failed attach and publishes link loss before allowing a new attach', async () => {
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
    expect(await runtime.listBrowsers()).toMatchObject([
      {
        browserId: browser.browserId,
        status: 'running_disconnected',
        control: { kind: 'none' },
      },
    ]);
    const reattached = await runtime.launch({ platform: 'android' });
    expect(reattached).toEqual(browser);
    await provider.stop();
    expect(stopLink).toHaveBeenCalledTimes(3);
  });

  it('retires a stopped Native Host even if the forwarding endpoint still responds', async () => {
    vi.useFakeTimers();
    const { provider, runtime, openConnection, isAlive } = fixture();
    await provider.start();
    const browser = await runtime.launch({ platform: 'android' });
    isAlive.mockReturnValueOnce(false);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await runtime.listBrowsers()).toMatchObject([{ status: 'running_disconnected' }]);
    expect(await runtime.launch({ platform: 'android' })).toEqual(browser);
    expect(openConnection).toHaveBeenCalledTimes(2);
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
});
