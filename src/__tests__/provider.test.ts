import { afterEach, describe, expect, it, vi } from 'vitest';
import { MobileProvider } from '../provider.js';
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

function fixture(devices: Phone[] = [wifi]) {
  const invoke = vi.fn(async () => ({ tabs: [{ tabId: 12 }] }));
  const stopHost = vi.fn(async () => {});
  const stopLink = vi.fn(async () => {});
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
    openLink,
    openConnection,
    probe,
  });
  return {
    provider,
    runtime: provider.server.runtime,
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

  it('attaches one device only once, dispatches supported actions, and detaches without closing tabs', async () => {
    const { runtime, openLink, invoke, stopHost, stopLink } = fixture();
    const [browser, repeated] = await Promise.all([
      runtime.launch({ platform: 'android' }),
      runtime.launch({ platform: 'android', deviceId: wifi.id }),
    ]);
    expect(repeated).toEqual(browser);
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
      runtime.invokeAction({ browserId: browser.browserId, action: 'tab_close', data: {} }),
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

  it('requires a device ID for an ambiguous agent request and advertises mobile actions on iOS', async () => {
    const { runtime } = fixture([usb, wifi]);
    await expect(runtime.launch({ platform: 'android' })).rejects.toThrow(
      /MULTIPLE_DEVICES:.*mearl mobile --help.*providerOptions\.deviceId/,
    );
    const browser = await runtime.launch({ platform: 'ios', deviceId: usb.id });
    expect(browser.control).toMatchObject({
      kind: 'provider',
      capabilities: { actions: expect.arrayContaining(['page_snapshot', 'page_click', 'page_type', 'page_scroll', 'page_wait', 'page_navigate']) },
    });
    await expect(
      runtime.invokeAction({ browserId: browser.browserId, action: 'tab_close', data: {} }),
    ).rejects.toThrow(/does not support/);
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
    ] as const;
    for (const input of actions) {
      const request = { browserId, ...input };
      await runtime.invokeAction(request);
      expect(invoke).toHaveBeenLastCalledWith(expect.objectContaining(request));
    }

    expect(invoke).toHaveBeenCalledTimes(actions.length);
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
});
