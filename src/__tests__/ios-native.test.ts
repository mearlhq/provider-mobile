import { afterEach, expect, it, vi } from 'vitest';
import type { AxNode, AxScreen } from '../ios/accessibility.js';
import { IosDevice } from '../ios/device.js';
import { Lockdown } from '../ios/usb.js';
import { IosNative } from '../ios-native.js';

vi.mock('../ios/usb.js', async importOriginal => ({
  ...await importOriginal<typeof import('../ios/usb.js')>(),
  listUsbDevices: async () => [{ id: '0000-1234', number: 1, connection: 'usb' as const }],
  resolveIosDevice: async (phone: { id: string; connection?: string; host?: string }) =>
    phone.id === '0000-1234'
      ? { id: phone.id, number: phone.host ? undefined : 1, host: phone.host, connection: phone.connection === 'wifi' ? 'wifi' as const : 'usb' as const }
      : undefined,
}));

const phone = { id: '0000-1234', name: 'iPhone', connection: 'usb', status: 'ready' } as const;
const appId = 'org.mearl.fixture';
const app: AxNode = { id: '914:0', pid: 914, label: 'Fixture', role: 'application', disabled: false };
const button: AxNode = { id: '914:1', parent: app.id, pid: 914, label: 'Show options', role: 'button',
  rect: { x: 2, y: 2, width: 30, height: 40 }, disabled: false };

function fixture() {
  const screen: AxScreen = { width: 402, height: 874, apps: [app], nodes: [app, button] };
  const snapshot = vi.fn(async () => screen);
  const launch = vi.fn(async () => app.pid);
  const terminate = vi.fn(async () => {});
  const appProcesses = vi.fn<() => Promise<{ pid: number }[]>>().mockResolvedValue([]);
  const gesture = vi.fn(async () => {});
  const multiGesture = vi.fn(async () => {});
  const closeMedia = vi.fn(async () => {});
  const commandV = vi.fn(async () => {});
  const closeKeyboard = vi.fn(async () => {});
  const press = vi.fn(async (_usage: number, _modifiers?: number[]) => {});
  const keyboard = vi.fn(async () => ({ commandV, press, close: closeKeyboard }));
  const touch = vi.fn(async () => ({ gesture, multiGesture, keyboard, close: closeMedia }));
  const paste = vi.fn(async (_text: string, _signal: AbortSignal, send: () => Promise<void>) => send());
  const readLogs = vi.fn(async () => ({ logs: [{ level: 'error', source: 'App', text: 'boom' }], total: 1, source: 'syslog' as const }));
  const screenshot = vi.fn(async () => {
    const png = Buffer.alloc(24);
    Buffer.from('89504e470d0a1a0a', 'hex').copy(png);
    png.writeUInt32BE(1206, 16);
    png.writeUInt32BE(2622, 20);
    return png;
  });
  const close = vi.fn();
  const locked = vi.fn(async () => false);
  vi.spyOn(IosDevice, 'open').mockResolvedValue({ ax: { snapshot, close: vi.fn() }, apps: { launch, terminate, screenshot },
    appProcesses, touch, paste, readLogs, close, locked, canScreenshot: true, canType: true } as unknown as IosDevice);
  return { screen, snapshot, launch, terminate, appProcesses, gesture, multiGesture, touch, closeMedia, locked, commandV, press, closeKeyboard, paste, readLogs };
}

const signal = () => new AbortController().signal;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('reveals the Developer Mode switch before asking for a manual enable', async () => {
  vi.stubGlobal('process', Object.create(process, { platform: { value: 'darwin' } }));
  const revealDeveloperMode = vi.fn(async () => true);
  const close = vi.fn();
  vi.spyOn(Lockdown, 'open').mockResolvedValue({
    value: async (key: string) => key === 'ProductVersion' ? '27.3' : false,
    revealDeveloperMode, close,
  } as unknown as Lockdown);
  await expect(IosNative.open(phone, undefined, true, signal())).rejects.toThrow('switch was revealed');
  expect(revealDeveloperMode).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();
});

it('allows Wi-Fi iPhone connections into native device open flow on macOS and non-macOS', async () => {
  for (const platform of ['darwin', 'linux'] as const) {
    vi.stubGlobal('process', Object.create(process, { platform: { value: platform } }));
    const close = vi.fn();
    vi.spyOn(Lockdown, 'open').mockResolvedValueOnce({
      value: async () => '26.4',
      close,
    } as unknown as Lockdown);
    const wifiPhone = { id: '0000-1234', name: 'iPhone', connection: 'wifi', status: 'ready', host: '192.0.2.20' } as const;
    await expect(IosNative.open(wifiPhone, undefined, true, signal())).rejects.toThrow('iOS 27 or later');
    expect(close).toHaveBeenCalledOnce();
  }
});

it('clicks a fresh snapshot ref and quits only the original App process', async () => {
  const { appProcesses, gesture, terminate, closeMedia } = fixture();
  const target = await IosNative.open(phone, appId, false, signal());
  try {
    expect(target.owned).toBe(true);
    const { snapshot } = await target.invoke({ browserId: 'ios-native', action: 'page_snapshot', data: { tabId: 1 } }) as { snapshot: string };
    const selector = snapshot.match(/(@e\d+) \[button "Show options"\]/)?.[1];
    expect(selector).toBeDefined();
    await expect(target.invoke({ browserId: 'ios-native', action: 'page_click', data: { tabId: 1, selector } }))
      .resolves.toEqual({ clicked: true });
    expect(gesture).toHaveBeenCalledExactlyOnceWith({ x: 17, y: 22 }, { x: 17, y: 22 }, expect.anything(), 55, expect.any(AbortSignal));
    expect(closeMedia).toHaveBeenCalledOnce();
    appProcesses.mockResolvedValue([{ pid: 915 }]);
    await expect(target.close()).rejects.toThrow('App process changed');
    expect(terminate).not.toHaveBeenCalled();
    appProcesses.mockResolvedValue([{ pid: 914 }]);
    await target.close();
    expect(terminate).toHaveBeenCalledExactlyOnceWith(914, expect.any(AbortSignal));
  } finally { await target.dispose(); }
});

it('refuses to tap a moved node after setting up the input session', async () => {
  const { snapshot, screen, gesture, closeMedia } = fixture();
  const target = await IosNative.open(phone, undefined, true, signal());
  try {
    const result = await target.invoke({ browserId: 'ios-native', action: 'page_snapshot', data: { tabId: 1 } }) as { snapshot: string };
    const selector = result.snapshot.match(/(@e\d+) \[button "Show options"\]/)?.[1];
    snapshot.mockResolvedValue({ ...screen, nodes: [app, { ...button, rect: { ...button.rect!, x: 3 } }] });
    await expect(target.invoke({ browserId: 'ios-native', action: 'page_click', data: { tabId: 1, selector } }))
      .rejects.toMatchObject({ pageActionFailureStage: 'precondition' });
    expect(gesture).not.toHaveBeenCalled();
    expect(closeMedia).toHaveBeenCalledOnce();
  } finally { await target.dispose(); }
});

it('reports an uncertain touch once and invalidates its ref', async () => {
  const { gesture } = fixture();
  gesture.mockRejectedValueOnce(new Error('The input connection closed.'));
  const target = await IosNative.open(phone, undefined, true, signal());
  try {
    const result = await target.invoke({ browserId: 'ios-native', action: 'page_snapshot', data: { tabId: 1 } }) as { snapshot: string };
    const selector = result.snapshot.match(/(@e\d+) \[button "Show options"\]/)?.[1];
    const click = () => target.invoke({ browserId: 'ios-native', action: 'page_click', data: { tabId: 1, selector } });
    await expect(click()).rejects.toMatchObject({ pageActionFailureStage: 'dispatch-uncertain' });
    await expect(click()).rejects.toThrow('current @eN');
    expect(gesture).toHaveBeenCalledOnce();
  } finally { await target.dispose(); }
});

it('scrolls downward with an upward touch drag in screen mode', async () => {
  const { screen, gesture } = fixture();
  const target = await IosNative.open(phone, undefined, true, signal());
  try {
    await expect(target.invoke({ browserId: 'ios-native', action: 'page_scroll', data: { tabId: 1, direction: 'down' } }))
      .resolves.toEqual({ scrolled: true, direction: 'down' });
    expect(gesture).toHaveBeenCalledExactlyOnceWith({ x: 201, y: screen.height * 0.75 }, { x: 201, y: screen.height * 0.29 },
      screen, 420, expect.any(AbortSignal));
  } finally { await target.dispose(); }
});

it('attaches the device screen without launching an App', async () => {
  const { launch } = fixture();
  const target = await IosNative.open(phone, undefined, true, signal());
  try {
    expect(target.owned).toBe(false);
    await expect(target.invoke({ browserId: 'ios-native', action: 'tab_list', data: {} })).resolves.toMatchObject({
      tabs: [{ tabId: 1, kind: 'screen' }],
    });
    expect(launch).not.toHaveBeenCalled();
  } finally { await target.dispose(); }
});

it('opens a requested App without making the screen target own its process', async () => {
  const { launch } = fixture();
  const target = await IosNative.open(phone, appId, false, signal(), undefined, 'screen');
  try {
    expect(target.appId).toBeUndefined();
    expect(target.owned).toBe(false);
    expect(launch).toHaveBeenCalledExactlyOnceWith(appId, expect.any(AbortSignal), undefined);
  } finally { await target.dispose(); }
});

it('passes each URL to CoreDevice for an already foreground App without taking ownership', async () => {
  const { launch, appProcesses } = fixture();
  appProcesses.mockResolvedValue([{ pid: app.pid }]);
  const first = 'exampleapp://detail/1';
  const second = 'exampleapp://detail/2';
  const target = await IosNative.open(phone, appId, false, signal(), undefined, 'app', first);
  try {
    expect(target.owned).toBe(false);
    await target.bringToForeground(false, undefined, signal(), second);
    expect(launch.mock.calls).toEqual([
      [appId, expect.any(AbortSignal), first],
      [appId, expect.any(AbortSignal), second],
    ]);
  } finally { await target.dispose(); }
});

it('maps screenshot-pixel drags to the current accessibility viewport', async () => {
  const { gesture, screen } = fixture();
  const target = await IosNative.open(phone, undefined, true, signal());
  try {
    await expect(target.invoke({ browserId: 'ios-native', action: 'page_screenshot', data: { tabId: 1 } }))
      .resolves.toMatchObject({ meta: { width: 1206, height: 2622, format: 'png' } });
    const data = { tabId: 1, from: { x: 1140, y: 1800 }, to: { x: 660, y: 2100 }, durationMs: 120 };
    await expect(target.invoke({ browserId: 'ios-native', action: 'page_drag', data })).resolves.toEqual({ dragged: true });
    expect(gesture).toHaveBeenCalledExactlyOnceWith({ x: 380, y: 600 }, { x: 220, y: 700 }, screen, 120, expect.any(AbortSignal));
    await expect(target.invoke({ browserId: 'ios-native', action: 'page_drag', data }))
      .rejects.toMatchObject({ pageActionFailureStage: 'precondition' });
  } finally { await target.dispose(); }
});

const text = '雾蓝测';
const field: AxNode = { ...button, id: '914:2', label: 'Search', role: 'searchbox', focused: true, value: '' };
const type = (target: IosNative) => target.invoke({ browserId: 'ios-native', action: 'page_type',
  data: { tabId: 1, selector: ':focus', text } });

it('confirms Unicode text after a focused editable view is recreated', async () => {
  const { screen, snapshot, commandV, closeKeyboard, closeMedia } = fixture();
  snapshot.mockResolvedValue({ ...screen, nodes: [app, field] });
  commandV.mockImplementationOnce(async () => {
    snapshot.mockResolvedValue({ ...screen, nodes: [app, { ...field, id: '914:3', value: text }] });
  });
  const target = await IosNative.open(phone, undefined, true, signal());
  try {
    await expect(type(target)).resolves.toEqual({ typed: true, textLength: 3 });
    expect(snapshot).toHaveBeenCalledTimes(2);
    expect(commandV).toHaveBeenCalledOnce();
    expect(closeKeyboard).toHaveBeenCalledBefore(closeMedia);
  } finally { await target.dispose(); }
});

it('does not dispatch a paste after the active field loses focus', async () => {
  const { screen, snapshot, commandV, closeKeyboard, closeMedia, paste } = fixture();
  let now = 1_000_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  snapshot.mockResolvedValueOnce({ ...screen, nodes: [app, field] });
  paste.mockImplementationOnce(async (_text, _signal, send) => {
    now += 1500;
    await send();
  });
  const target = await IosNative.open(phone, undefined, true, signal());
  try {
    await expect(type(target)).rejects.toThrow('focused iPhone input changed');
    expect(commandV).not.toHaveBeenCalled();
    expect(closeKeyboard).toHaveBeenCalledBefore(closeMedia);
  } finally { await target.dispose(); }
});

it('reports uncertain dispatch when accessibility does not confirm new text', async () => {
  const { screen, snapshot, commandV, closeKeyboard } = fixture();
  snapshot.mockResolvedValue({ ...screen, nodes: [app, { ...field, value: text }] });
  const target = await IosNative.open(phone, undefined, true, signal());
  try {
    await expect(type(target)).rejects.toMatchObject({ pageActionFailureStage: 'dispatch-uncertain' });
    expect(commandV).toHaveBeenCalledOnce();
    expect(closeKeyboard).toHaveBeenCalledOnce();
  } finally { await target.dispose(); }
});

it('reports a locked iPhone before sending a gesture and rejects the old reference', async () => {
  const { snapshot, locked, gesture } = fixture();
  const target = await IosNative.open(phone, undefined, true, signal());
  try {
    const result = await target.invoke({ browserId: 'ios-native', action: 'page_snapshot', data: { tabId: 1 } }) as { snapshot: string };
    const selector = result.snapshot.match(/(@e\d+) \[button "Show options"\]/)?.[1];
    const click = () => target.invoke({ browserId: 'ios-native', action: 'page_click', data: { tabId: 1, selector } });
    snapshot.mockRejectedValueOnce(new Error('Accessibility service unavailable'));
    locked.mockResolvedValueOnce(true);
    await expect(click()).rejects.toThrow('The iPhone is locked');
    await expect(click()).rejects.toThrow('current @eN');
    expect(gesture).not.toHaveBeenCalled();
  } finally { await target.dispose(); }
});

it('does not terminate an owned App while another App is in the foreground', async () => {
  const { appProcesses, snapshot, screen, terminate } = fixture();
  const target = await IosNative.open(phone, appId, false, signal());
  try {
    appProcesses.mockResolvedValue([{ pid: 914 }]);
    const foreground = { ...app, id: '915:0', pid: 915 };
    snapshot.mockResolvedValue({ ...screen, apps: [foreground, app], nodes: [foreground, app] });
    await expect(target.close()).rejects.toThrow('to the foreground');
    expect(terminate).not.toHaveBeenCalled();
  } finally { await target.dispose(); }
});


it('replaces a field selected by snapshot ref and dispatches a real keyboard report', async () => {
  const { screen, snapshot, press, commandV } = fixture();
  const original = { ...field, value: 'old' };
  snapshot.mockResolvedValue({ ...screen, nodes: [app, original] });
  commandV.mockImplementationOnce(async () => {
    snapshot.mockResolvedValue({ ...screen, nodes: [app, { ...original, value: text }] });
  });
  const target = await IosNative.open(phone, undefined, true, signal());
  try {
    const result = await target.invoke({ browserId: 'ios-native', action: 'page_snapshot', data: { tabId: 1 } }) as { snapshot: string };
    const selector = result.snapshot.match(/(@e\d+) \[searchbox "Search"/)?.[1];
    expect(selector).toBeDefined();
    await expect(target.invoke({ browserId: 'ios-native', action: 'page_type', data: { tabId: 1, selector, text, clearFirst: true } }))
      .resolves.toEqual({ typed: true, textLength: 3 });
    expect(press).toHaveBeenCalledExactlyOnceWith(4, [0xe3]);
    expect(press).toHaveBeenCalledBefore(commandV);
    await expect(target.invoke({ browserId: 'ios-native', action: 'page_press', data: { tabId: 1, key: 'Enter' } }))
      .resolves.toEqual({ pressed: true });
    expect(press).toHaveBeenLastCalledWith(0x28, []);
  } finally { await target.dispose(); }
});


it('gates hosted touch on the exact marked accessibility control of the foreground bundle', async () => {
  const { screen, snapshot, appProcesses, gesture } = fixture();
  const target = await IosNative.open(phone, undefined, true, signal());
  const marker = 'Mearl touch test';
  const verify = vi.fn(async () => {});
  appProcesses.mockResolvedValue([{ pid: app.pid }]);
  try {
    snapshot.mockResolvedValue({ ...screen, nodes: [app, { ...button, label: marker }, { ...button, id: '914:2', label: marker }] });
    await expect(target.hostedInput(appId, { kind: 'touch', markers: [marker], duration: 55 }, verify))
      .rejects.toThrow('no unique visible control');
    expect(gesture).not.toHaveBeenCalled();
    const webContent = { ...button, id: '915:1', pid: 915, label: marker };
    const unrelated = { ...button, id: '21:1', pid: 21, parent: undefined, label: marker };
    snapshot.mockResolvedValue({ ...screen, nodes: [app, webContent, unrelated] });
    await target.hostedInput(appId, { kind: 'touch', markers: [marker], duration: 55 }, verify);
    expect(verify).toHaveBeenCalledBefore(gesture);
    expect(gesture).toHaveBeenCalledExactlyOnceWith({ x: 17, y: 22 }, { x: 17, y: 22 }, expect.anything(), 55, expect.any(AbortSignal));
  } finally { await target.dispose(); }
});


it('scopes a hosted snapshot to its foreground app and rejects reused native control identities', async () => {
  const { screen, snapshot, appProcesses, gesture } = fixture();
  const foreign = { ...button, id: '21:1', pid: 21, parent: undefined, label: 'Different App' };
  appProcesses.mockResolvedValue([{ pid: app.pid }]);
  snapshot.mockResolvedValue({ ...screen, nodes: [app, button, foreign] });
  const target = await IosNative.open(phone, undefined, true, signal());
  try {
    const { result, refs } = await target.hostedSnapshot(appId, {}, () => '@e500');
    expect(result.snapshot).toContain('@e500 [button "Show options"]');
    expect(result.snapshot).not.toContain('Different App');
    const ref = refs.get('@e500')!;
    snapshot.mockResolvedValue({ ...screen, nodes: [app, { ...button, id: '914:other' }] });
    await expect(target.hostedClick(appId, ref)).rejects.toThrow('changed or is not tappable');
    expect(gesture).not.toHaveBeenCalled();
    snapshot.mockResolvedValue({ ...screen, apps: [{ ...app, pid: 21 }], nodes: [foreign] });
    await expect(target.hostedSnapshot(appId, {}, () => '@e500')).rejects.toThrow('foreground');
  } finally { await target.dispose(); }
});

it('falls back to screenshot coordinates when accessibility is unavailable on a custom overlay', async () => {
  const { snapshot, gesture, locked } = fixture();
  const target = await IosNative.open(phone, undefined, true, signal());
  try {
    await target.invoke({ browserId: 'ios-native', action: 'page_screenshot', data: { tabId: 1 } });
    snapshot.mockRejectedValueOnce(new Error('The foreground iOS view returned an empty accessibility tree.'));
    await expect(target.invoke({ browserId: 'ios-native', action: 'page_click', data: { tabId: 1, point: { x: 603, y: 2120 } } }))
      .resolves.toEqual({ clicked: true });
    expect(gesture).toHaveBeenCalledExactlyOnceWith(
      { x: 603, y: 2120 },
      { x: 603, y: 2120 },
      { width: 1206, height: 2622, format: 'png', size: 24, title: 'iPhone screen' },
      55,
      expect.any(AbortSignal),
    );
    // Without a fresh screenshot, point click does not guess coordinates when AX fails.
    snapshot.mockRejectedValueOnce(new Error('The foreground iOS view returned an empty accessibility tree.'));
    await expect(target.invoke({ browserId: 'ios-native', action: 'page_click', data: { tabId: 1, point: { x: 201, y: 707 } } }))
      .rejects.toThrow('empty accessibility tree');
    // Still refuses to dispatch when the device is locked even after a screenshot.
    await target.invoke({ browserId: 'ios-native', action: 'page_screenshot', data: { tabId: 1 } });
    snapshot.mockRejectedValueOnce(new Error('The foreground iOS view returned an empty accessibility tree.'));
    locked.mockResolvedValueOnce(true);
    await expect(target.invoke({ browserId: 'ios-native', action: 'page_click', data: { tabId: 1, point: { x: 603, y: 2120 } } }))
      .rejects.toThrow('The iPhone is locked');
    expect(gesture).toHaveBeenCalledOnce();
  } finally { await target.dispose(); }
});

it('does not let live screen preview capture overwrite screenshot coordinate scaling', async () => {
  const { gesture, screen } = fixture();
  const target = await IosNative.open(phone, undefined, true, signal());
  try {
    await target.captureScreen(signal());
    await expect(target.invoke({ browserId: 'ios-native', action: 'page_click', data: { tabId: 1, point: { x: 201, y: 437 } } }))
      .resolves.toEqual({ clicked: true });
    expect(gesture).toHaveBeenCalledExactlyOnceWith({ x: 201, y: 437 }, { x: 201, y: 437 }, screen, 55, expect.any(AbortSignal));
  } finally { await target.dispose(); }
});

it('avoids tapping the iOS status bar or home indicator on partially scrolled cards', async () => {
  const { screen, snapshot, gesture } = fixture();
  const hiddenUnderStatusBar: AxNode = { ...button, id: '914:10', label: 'Hidden top card', rect: { x: 20, y: -180, width: 180, height: 220 } };
  const clippedTopCard: AxNode = { ...button, id: '914:11', label: 'Clipped top card', rect: { x: 20, y: -140, width: 180, height: 220 } };
  const clippedBottomCard: AxNode = { ...button, id: '914:12', label: 'Clipped bottom card', rect: { x: 20, y: 800, width: 180, height: 120 } };
  snapshot.mockResolvedValue({ ...screen, nodes: [app, hiddenUnderStatusBar, clippedTopCard, clippedBottomCard] });
  const target = await IosNative.open(phone, undefined, true, signal());
  try {
    const first = await target.invoke({ browserId: 'ios-native', action: 'page_snapshot', data: { tabId: 1 } }) as { snapshot: string };
    expect(first.snapshot).not.toMatch(/@e\d+ \[button "Hidden top card"\]/);
    const topRef = first.snapshot.match(/(@e\d+) \[button "Clipped top card"\]/)?.[1];
    expect(topRef).toBeDefined();
    await target.invoke({ browserId: 'ios-native', action: 'page_click', data: { tabId: 1, selector: topRef } });
    // Visible area below 54pt status bar is [54, 80] -> center y = 67 (not 40 which triggers scroll-to-top).
    expect(gesture).toHaveBeenLastCalledWith({ x: 110, y: 67 }, { x: 110, y: 67 }, expect.anything(), 55, expect.any(AbortSignal));

    const second = await target.invoke({ browserId: 'ios-native', action: 'page_snapshot', data: { tabId: 1 } }) as { snapshot: string };
    const bottomRef = second.snapshot.match(/(@e\d+) \[button "Clipped bottom card"\]/)?.[1];
    expect(bottomRef).toBeDefined();
    await target.invoke({ browserId: 'ios-native', action: 'page_click', data: { tabId: 1, selector: bottomRef } });
    // Visible area above 34pt home indicator is [800, 840] -> center y = 820.
    expect(gesture).toHaveBeenLastCalledWith({ x: 110, y: 820 }, { x: 110, y: 820 }, expect.anything(), 55, expect.any(AbortSignal));
  } finally { await target.dispose(); }
});

it('closes cached live screen touch and cleans up keyboard when initial snapshot fails during page_type', async () => {
  const { snapshot, closeKeyboard, closeMedia } = fixture();
  const target = await IosNative.open(phone, undefined, true, signal());
  try {
    await target.performScreenAction({ action: 'tap', x: 0.5, y: 0.5 }, signal());
    snapshot.mockRejectedValueOnce(new Error('Accessibility snapshot failed'));
    await expect(type(target)).rejects.toThrow('Accessibility snapshot failed');
    expect(closeKeyboard).toHaveBeenCalledOnce();
    expect(closeMedia).toHaveBeenCalledTimes(2);
    expect(closeMedia.mock.invocationCallOrder[0]!).toBeLessThan(closeKeyboard.mock.invocationCallOrder[0]!);
    expect(closeKeyboard.mock.invocationCallOrder[0]!).toBeLessThan(closeMedia.mock.invocationCallOrder[1]!);
  } finally { await target.dispose(); }
});

it('supports longPress, single-session doubleTap (ref and point), horizontal scroll, multi-touch fingers, and get_logs', async () => {
  const { screen, gesture, multiGesture, touch, readLogs } = fixture();
  const target = await IosNative.open(phone, undefined, true, signal());
  try {
    // 1. Long press on @eN
    const snap = await target.invoke({ browserId: 'ios-native', action: 'page_snapshot', data: { tabId: 1 } }) as { snapshot: string };
    const ref = snap.snapshot.match(/(@e\d+) \[button "Show options"\]/)?.[1];
    expect(ref).toBeDefined();
    await expect(target.invoke({ browserId: 'ios-native', action: 'page_click', data: { tabId: 1, selector: ref, longPress: true, durationMs: 900 } }))
      .resolves.toEqual({ clicked: true, longPress: true, durationMs: 900 });
    expect(gesture).toHaveBeenLastCalledWith({ x: 17, y: 22 }, { x: 17, y: 22 }, screen, 900, expect.any(AbortSignal));

    // 2. Double-tap on screenshot point inside a SINGLE touch session (no screenshotSize wipe mid-tap)
    await target.invoke({ browserId: 'ios-native', action: 'page_screenshot', data: { tabId: 1 } });
    gesture.mockClear();
    touch.mockClear();
    await expect(target.invoke({ browserId: 'ios-native', action: 'page_click', data: { tabId: 1, point: { x: 603, y: 1311 }, clickCount: 2 } }))
      .resolves.toEqual({ clicked: true, clickCount: 2 });
    expect(touch).toHaveBeenCalledOnce();
    expect(gesture).toHaveBeenCalledTimes(2);
    expect(gesture).toHaveBeenNthCalledWith(1, { x: 201, y: 437 }, { x: 201, y: 437 }, screen, 55, expect.any(AbortSignal));
    expect(gesture).toHaveBeenNthCalledWith(2, { x: 201, y: 437 }, { x: 201, y: 437 }, screen, 55, expect.any(AbortSignal));

    // 3. Horizontal scroll
    gesture.mockClear();
    await expect(target.invoke({ browserId: 'ios-native', action: 'page_scroll', data: { tabId: 1, direction: 'right' } }))
      .resolves.toEqual({ scrolled: true, direction: 'right' });
    expect(gesture).toHaveBeenCalledOnce();

    // 4. Multi-touch pinch via fingers
    await expect(target.invoke({
      browserId: 'ios-native', action: 'page_drag',
      data: {
        tabId: 1,
        fingers: [
          { from: { x: 150, y: 400 }, to: { x: 80, y: 400 } },
          { from: { x: 250, y: 400 }, to: { x: 320, y: 400 } },
        ],
        durationMs: 400,
      },
    })).resolves.toEqual({ dragged: true, fingers: 2 });
    expect(multiGesture).toHaveBeenCalledOnce();

    // 5. Native get_logs (syslog)
    const logs = await target.invoke({ browserId: 'ios-native', action: 'get_logs', data: { tabId: 1, level: 'error' } });
    expect(readLogs).toHaveBeenCalledWith({ limit: 100, level: 'error', filter: undefined, bundleId: undefined }, expect.any(AbortSignal));
    expect(logs).toEqual({ logs: [{ level: 'error', source: 'App', text: 'boom' }], total: 1, source: 'syslog' });
  } finally { await target.dispose(); }
});

it('preserves sibling snapshot refs when a pre-dispatch click fails on one changed control', async () => {
  const { screen, snapshot, gesture } = fixture();
  const secondButton: AxNode = { ...button, id: '914:2', label: 'Keep working', rect: { x: 20, y: 200, width: 120, height: 40 } };
  snapshot.mockResolvedValue({ ...screen, nodes: [app, button, secondButton] });
  const target = await IosNative.open(phone, undefined, true, signal());
  try {
    const snap = await target.invoke({ browserId: 'ios-native', action: 'page_snapshot', data: { tabId: 1 } }) as { snapshot: string };
    const firstRef = snap.snapshot.match(/(@e\d+) \[button "Show options"\]/)?.[1];
    const secondRef = snap.snapshot.match(/(@e\d+) \[button "Keep working"\]/)?.[1];
    expect(firstRef).toBeDefined();
    expect(secondRef).toBeDefined();
    // First button moved; second button is still unchanged.
    snapshot.mockResolvedValue({ ...screen, nodes: [app, { ...button, rect: { ...button.rect!, x: 9 } }, secondButton] });
    await expect(target.invoke({ browserId: 'ios-native', action: 'page_click', data: { tabId: 1, selector: firstRef } }))
      .rejects.toMatchObject({ pageActionFailureStage: 'precondition' });
    expect(gesture).not.toHaveBeenCalled();
    // Sibling ref from the same snapshot remains valid without re-snapshotting.
    await expect(target.invoke({ browserId: 'ios-native', action: 'page_click', data: { tabId: 1, selector: secondRef } }))
      .resolves.toEqual({ clicked: true });
    expect(gesture).toHaveBeenCalledExactlyOnceWith({ x: 80, y: 220 }, { x: 80, y: 220 }, expect.anything(), 55, expect.any(AbortSignal));
  } finally { await target.dispose(); }
});

it('omits cards buried behind a bottom tab bar and taps the exposed area of partially occluded cards', async () => {
  const { screen, snapshot, gesture } = fixture();
  const tab1: AxNode = { ...button, id: '914:20', role: 'tab', label: 'Jobs', rect: { x: 0, y: 790, width: 201, height: 50 } };
  const tab2: AxNode = { ...button, id: '914:21', role: 'tab', label: 'Profile', rect: { x: 201, y: 790, width: 201, height: 50 } };
  const buriedCard: AxNode = { ...button, id: '914:22', label: 'Buried card', rect: { x: 16, y: 786, width: 370, height: 150 } };
  const partialCard: AxNode = { ...button, id: '914:23', label: 'Partial card', rect: { x: 16, y: 730, width: 370, height: 150 } };
  snapshot.mockResolvedValue({ ...screen, nodes: [app, partialCard, buriedCard, tab1, tab2] });
  const target = await IosNative.open(phone, undefined, true, signal());
  try {
    const snap = await target.invoke({ browserId: 'ios-native', action: 'page_snapshot', data: { tabId: 1 } }) as { snapshot: string };
    expect(snap.snapshot).not.toMatch(/@e\d+ \[button "Buried card"\]/);
    const partialRef = snap.snapshot.match(/(@e\d+) \[button "Partial card"\]/)?.[1];
    const tabRef = snap.snapshot.match(/(@e\d+) \[tab "Jobs"\]/)?.[1];
    expect(partialRef).toBeDefined();
    expect(tabRef).toBeDefined();
    await target.invoke({ browserId: 'ios-native', action: 'page_click', data: { tabId: 1, selector: partialRef } });
    // Exposed area above tabBarTop (790) is [730, 790] -> center y = 760.
    expect(gesture).toHaveBeenLastCalledWith({ x: 201, y: 760 }, { x: 201, y: 760 }, expect.anything(), 55, expect.any(AbortSignal));
  } finally { await target.dispose(); }
});
