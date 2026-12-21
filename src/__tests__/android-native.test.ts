import { expect, it, vi } from 'vitest';
import { AndroidNative, parseAndroidHierarchy } from '../android-native.js';

const phone = { id: 'android-fixture', name: 'Android', connection: 'usb', status: 'ready' } as const;
const appId = 'org.mearl.android';
const xml = (buttonX = 10, focus = true) => `<?xml version="1.0" encoding="UTF-8"?>
<hierarchy rotation="0">
  <node package="${appId}" class="android.widget.FrameLayout" enabled="true" bounds="[0,0][400,800]">
    <node package="${appId}" class="android.widget.Button" enabled="true" clickable="true"
      text="Show &amp; select" resource-id="${appId}:id/select" bounds="[${buttonX},10][110,60]"/>
    <node package="${appId}" class="android.widget.EditText" enabled="true"
      password="true" text="do-not-expose" focused="${focus}" content-desc="Password" bounds="[10,70][110,110]"/>
  </node>
</hierarchy>`;

function adbf(running = false) {
  let current = appId;
  let hierarchy = xml();
  const run = vi.fn(async ([mode, command]: string[]) => {
    if (mode === 'get-state') return Buffer.from('device\n');
    if (command === 'dumpsys window displays')
      return Buffer.from(`  mCurrentFocus=Window{cafebab0 u0 ${current}/.MainActivity}\n`);
    if (command === 'dumpsys window windows')
      return Buffer.from('');
    if (command === 'wm size') return Buffer.from('Physical size: 400x800\n');
    if (command === `pidof ${appId} || true` && running) return Buffer.from('1234\n');
    if (command?.includes('uiautomator dump ')) return Buffer.from(hierarchy);
    if (command?.startsWith('cmd package resolve-activity')) return Buffer.from(`${appId}/.MainActivity\n`);
    if (command?.startsWith('am start -W ')) {
      current = appId;
      return Buffer.from(`Status: ok\nLaunchState: ${running ? 'HOT' : 'COLD'}\n`);
    }
    return Buffer.alloc(0);
  });
  const open = (id?: string, attach = true, url?: string) =>
    AndroidNative.open(phone, id, attach, new AbortController().signal, undefined, undefined, url, run);
  const input = () => run.mock.calls.map(([args]) => args[1]).filter(command => command?.startsWith('input '));
  return { run, open, input, setWindow: (name: string) => { current = name; },
    setXml: (document: string) => { hierarchy = document; } };
}

function invoke(target: AndroidNative, action: Parameters<AndroidNative['invoke']>[0]['action'],
  data: Parameters<AndroidNative['invoke']>[0]['data'] = {}) {
  return target.invoke({ browserId: 'android-native:fixture', action, data: { tabId: 1, ...data } });
}

it('reads a typed hierarchy and dispatches a reference click without capturing a screenshot', async () => {
  const { open, run, input } = adbf();
  const target = await open(appId);
  const { snapshot } = await invoke(target, 'page_snapshot') as { snapshot: string };
  expect(snapshot).not.toContain('do-not-expose');
  const selector = snapshot.match(/(@e\d+) \[button "Show & select"/)?.[1];
  expect(selector).toBeDefined();
  await expect(invoke(target, 'page_click', { selector })).resolves.toEqual({ clicked: true });
  expect(input()).toEqual(['input tap 60 35']);
  expect(run.mock.calls.every(([args]) => args[0] === 'shell')).toBe(true);
  await expect(invoke(target, 'page_click', { selector })).rejects.toThrow('current @eN');
});

it('rejects relocated refs and a foreign foreground without issuing input', async () => {
  const { open, input, setXml, setWindow } = adbf();
  const target = await open(appId);
  const { snapshot } = await invoke(target, 'page_snapshot') as { snapshot: string };
  const selector = snapshot.match(/(@e\d+) \[button "Show & select"/)?.[1];
  setXml(xml(12));
  await expect(invoke(target, 'page_click', { selector })).rejects.toThrow('moved or changed');
  setWindow('org.mearl.other');
  await expect(invoke(target, 'page_press', { key: 'Enter' })).rejects.toThrow('foreground');
  expect(input()).toEqual([]);
});

it('rejects unsafe package syntax, quotes text, and clears a focused field', async () => {
  const { open, input, run } = adbf();
  await expect(open('org.mearl.app; unapproved', false)).rejects.toThrow('package name');
  expect(run).not.toHaveBeenCalled();
  const target = await open(appId);
  await expect(invoke(target, 'page_type', { selector: ':focus', text: "O'Reilly & home", clearFirst: true }))
    .resolves.toEqual({ typed: true, textLength: 15 });
  expect(input()).toEqual(['input keycombination 113 29', "input text 'O'\\''Reilly%s&%shome'"]);
  await expect(invoke(target, 'page_type', { selector: ':focus', text: '原生' })).rejects.toThrow('printable ASCII');
});

it('delivers a quoted deep link to the requested package even when the App is already in front', async () => {
  const { open, run } = adbf(true);
  const target = await open(appId, false, "exampleapp://detail?name=O'Reilly&from=mobile");
  expect(target.owned).toBe(false);
  expect(run.mock.calls.map(([args]) => args[1])).toEqual([
    `pidof ${appId} || true`,
    `am start -W --user current -a android.intent.action.VIEW -d 'exampleapp://detail?name=O'\\''Reilly&from=mobile' -p ${appId}`,
    'dumpsys window displays',
  ]);
});

it('accepts a caller-supplied activity and categories for URL launches', async () => {
  const run = vi.fn(async ([mode, command]: string[]) => {
    if (mode === 'get-state') return Buffer.from('device\n');
    if (command?.startsWith('pidof')) return Buffer.from('');
    if (command?.startsWith('am start')) return Buffer.from('Status: ok\nLaunchState: COLD\n');
    if (command === 'dumpsys window displays')
      return Buffer.from(`  mCurrentFocus=Window{cafebab0 u0 ${appId}/.MainActivity}\n`);
    return Buffer.alloc(0);
  });
  await AndroidNative.open(
    phone, appId, false, new AbortController().signal, undefined, undefined,
    'https://example.test/path',
    { activity: 'com.example.BrowserActivity', categories: ['BROWSABLE'] },
    run,
  );
  expect(run.mock.calls.map(([args]) => args[1])).toContain(
    `am start -W --user current -a android.intent.action.VIEW -d 'https://example.test/path' -c 'android.intent.category.BROWSABLE' -n '${appId}/com.example.BrowserActivity'`,
  );
});

it('keeps package scoping when only categories are supplied', async () => {
  const run = vi.fn(async ([mode, command]: string[]) => {
    if (mode === 'get-state') return Buffer.from('device\n');
    if (command?.startsWith('pidof')) return Buffer.from('');
    if (command?.startsWith('am start')) return Buffer.from('Status: ok\n');
    if (command === 'dumpsys window displays')
      return Buffer.from(`  mCurrentFocus=Window{cafebab0 u0 ${appId}/.MainActivity}\n`);
    return Buffer.alloc(0);
  });
  await AndroidNative.open(
    phone, appId, false, new AbortController().signal, undefined, undefined,
    'https://example.test/item',
    { categories: ['BROWSABLE'] },
    run,
  );
  expect(run.mock.calls.map(([args]) => args[1])).toContain(
    `am start -W --user current -a android.intent.action.VIEW -d 'https://example.test/item' -c 'android.intent.category.BROWSABLE' -p ${appId}`,
  );
});

it('rejects activity or categories without a URL', async () => {
  await expect(AndroidNative.open(
    phone, appId, false, new AbortController().signal, undefined, undefined,
    undefined, { activity: 'com.example.BrowserActivity' }, vi.fn(async () => Buffer.alloc(0)),
  )).rejects.toThrow('require url');
});

it('reports when no exported activity accepts a launch URL', async () => {
  const url = 'secret://one-time-token';
  const run = vi.fn(async ([mode, command]: string[]) => {
    if (mode === 'get-state') return Buffer.from('device\n');
    if (command?.startsWith('pidof')) return Buffer.from('');
    if (command?.startsWith('am start')) {
      const error = new Error(`Command failed: am start ${url}`);
      Object.assign(error, {
        stderr: Buffer.from('Error: Activity not started, unable to resolve Intent { dat=secret://one-time-token }\n'),
      });
      throw error;
    }
    return Buffer.alloc(0);
  });
  const error = await AndroidNative.open(phone, appId, false, new AbortController().signal, undefined, undefined, url, run)
    .then(() => undefined, failure => failure);
  expect(error).toMatchObject({
    message: expect.stringContaining('No exported activity in this app accepts the URL.'),
    pageActionFailureStage: 'precondition',
  });
  expect(String(error)).not.toContain('one-time-token');
});

it('keeps the system reason when a URL launch fails for another cause', async () => {
  const run = vi.fn(async ([mode, command]: string[]) => {
    if (mode === 'get-state') return Buffer.from('device\n');
    if (command?.startsWith('pidof')) return Buffer.from('');
    if (command?.startsWith('am start')) throw new Error('device offline');
    return Buffer.alloc(0);
  });
  await expect(AndroidNative.open(phone, appId, false, new AbortController().signal, undefined, undefined, 'exampleapp://detail', run))
    .rejects.toThrow('device offline');
});

it('falls back to dumpsys window windows on older Android when displays omits mCurrentFocus', async () => {
  const run = vi.fn(async ([mode, command]: string[]) => {
    if (mode === 'get-state') return Buffer.from('device\n');
    if (command === 'dumpsys window displays') return Buffer.from('WINDOW MANAGER DISPLAY CONTENTS\n');
    if (command === 'dumpsys window windows')
      return Buffer.from(`  mCurrentFocus=Window{cafebab0 u0 ${appId}/.MainActivity}\n`);
    return Buffer.alloc(0);
  });
  const target = await AndroidNative.open(phone, appId, true, new AbortController().signal, undefined, undefined, undefined, run);
  expect(target.owned).toBe(false);
  expect(run.mock.calls.map(([args]) => args[1])).toEqual(['dumpsys window displays', 'dumpsys window windows']);
});

it('rejects XML document types and allows text-based native waits', async () => {
  expect(() => parseAndroidHierarchy('<!DOCTYPE hierarchy SYSTEM "file:///fixture"><hierarchy rotation="0"/>')).toThrow('DTD');
  const { open } = adbf();
  const target = await open(appId);
  await expect(invoke(target, 'page_wait', { text: 'Show & select', exact: true })).resolves.toEqual({ waited: true });
});

it('recognizes Android AutoCompleteTextView and SearchAutoComplete controls as editable textboxes', async () => {
  const { open, input, setXml } = adbf();
  setXml(`<hierarchy rotation="0"><node class="androidx.appcompat.widget.SearchView$SearchAutoComplete" text="Search…" resource-id="" package="${appId}" bounds="[20,20][320,80]" enabled="true" focusable="true" focused="true" clickable="true" scrollable="false" checkable="false" checked="false" password="false"/></hierarchy>`);
  const target = await open(appId);
  const { snapshot } = await invoke(target, 'page_snapshot') as { snapshot: string };
  const ref = snapshot.match(/(@e\d+) \[textbox/)?.[1];
  expect(ref).toBeDefined();
  await expect(invoke(target, 'page_type', { selector: ref, text: 'WLAN', clearFirst: true }))
    .resolves.toEqual({ typed: true, textLength: 4 });
  expect(input()).toEqual(['input keycombination 113 29', "input text 'WLAN'"]);
});

it('uses MOVE_END + DEL on Android <= 12 and commits CJK IME composing text when unchanged', async () => {
  const run = vi.fn(async ([mode, command]: string[]) => {
    if (mode === 'get-state') return Buffer.from('device\n');
    if (command === 'dumpsys window displays')
      return Buffer.from(`  mCurrentFocus=Window{cafebab0 u0 ${appId}/.MainActivity}\n`);
    if (command === 'getprop ro.build.version.sdk') return Buffer.from('31\n');
    if (command?.includes('uiautomator dump '))
      return Buffer.from(`<hierarchy rotation="0"><node class="android.widget.AutoCompleteTextView" text="Search…" resource-id="" package="${appId}" bounds="[20,20][320,80]" enabled="true" focusable="true" focused="true" clickable="true" scrollable="false" checkable="false" checked="false" password="false"/></hierarchy>`);
    return Buffer.alloc(0);
  });
  const target = await AndroidNative.open(phone, appId, true, new AbortController().signal, undefined, undefined, undefined, run);
  const { snapshot } = await invoke(target, 'page_snapshot') as { snapshot: string };
  const ref = snapshot.match(/(@e\d+) \[textbox/)?.[1];
  await expect(invoke(target, 'page_type', { selector: ref, text: 'WLAN', clearFirst: true }))
    .resolves.toEqual({ typed: true, textLength: 4 });
  const inputs = run.mock.calls.map(([args]) => args[1]).filter(cmd => cmd?.startsWith('input '));
  expect(inputs).toEqual([
    'input keyevent 123 67 67 67 67 67 67 67 67 67 67 67',
    "input text 'WLAN'",
    'input keyevent 66',
  ]);
});

it('supports longPress, doubleTap, horizontal scroll, system keys, ADBKeyboard Unicode input, and logcat get_logs', async () => {
  const run = vi.fn(async ([mode, command]: string[]) => {
    if (mode === 'get-state') return Buffer.from('device\n');
    if (command === 'dumpsys window displays')
      return Buffer.from(`  mCurrentFocus=Window{cafebab0 u0 ${appId}/.MainActivity}\n`);
    if (command === 'wm size') return Buffer.from('Physical size: 1080x2400\n');
    if (command === 'getprop ro.build.version.sdk') return Buffer.from('34\n');
    if (command === `pidof ${appId} || true`) return Buffer.from('4321\n');
    if (command === 'ime list -s') return Buffer.from('com.google.android.inputmethod.latin/.LatinIME\ncom.android.adbkeyboard/.AdbIME\n');
    if (command === 'settings get secure default_input_method') return Buffer.from('com.google.android.inputmethod.latin/.LatinIME\n');
    if (command?.startsWith('logcat -d ')) {
      return Buffer.from(
        '12-20 23:12:01.001 I/ActivityTaskManager( 4321): Displayed main\n'
        + '12-20 23:12:02.002 E/AppNet( 4321): request failed\n',
      );
    }
    if (command?.includes('uiautomator dump ')) {
      return Buffer.from(`<hierarchy rotation="0"><node class="android.widget.EditText" text="" resource-id="id/input" package="${appId}" bounds="[100,200][500,300]" enabled="true" focusable="true" focused="true" clickable="true" scrollable="false" checkable="false" checked="false" password="false"/></hierarchy>`);
    }
    return Buffer.alloc(0);
  });
  const target = await AndroidNative.open(phone, appId, true, new AbortController().signal, undefined, undefined, undefined, run);

  // Long press
  await expect(invoke(target, 'page_click', { point: { x: 200, y: 250 }, longPress: true, durationMs: 900 }))
    .resolves.toEqual({ clicked: true, longPress: true, durationMs: 900 });
  // Double tap
  await expect(invoke(target, 'page_click', { point: { x: 200, y: 250 }, clickCount: 2 }))
    .resolves.toEqual({ clicked: true, clickCount: 2 });
  // Horizontal scroll
  await expect(invoke(target, 'page_scroll', { direction: 'right', distance: 500 }))
    .resolves.toEqual({ scrolled: true, direction: 'right' });
  // System recents key
  await expect(invoke(target, 'page_press', { key: 'recents' }))
    .resolves.toEqual({ pressed: true });
  // Unicode CJK via ADBKeyboard
  await expect(invoke(target, 'page_type', { selector: ':focus', text: '飞猪机票' }))
    .resolves.toEqual({ typed: true, textLength: 4, dispatchMode: 'adb-keyboard' });
  // Logcat get_logs
  const logs = await invoke(target, 'get_logs', { level: 'error', filter: 'failed' }) as {
    logs: Array<{ level: string; source: string; text: string }>; source: string;
  };
  expect(logs.source).toBe('logcat');
  expect(logs.logs).toHaveLength(1);
  expect(logs.logs[0]).toMatchObject({ level: 'error', source: 'AppNet', text: 'request failed' });

  const cmds = run.mock.calls.map(([args]) => args[1]);
  expect(cmds).toContain('input swipe 200 250 200 250 900');
  expect(cmds).toContain('input keyevent 187');
  expect(cmds.some(cmd => cmd?.includes('am broadcast -a ADB_INPUT_B64 --es msg'))).toBe(true);
  expect(cmds).toContain("ime set 'com.google.android.inputmethod.latin/.LatinIME'");
});

it('supplements sparse Android AX trees with host OCR fallback and clicks OCR refs', async () => {
  // Minimal valid 1080x2400 PNG header (signature + IHDR)
  const pngHeader = Buffer.alloc(33);
  Buffer.from('89504e470d0a1a0a', 'hex').copy(pngHeader, 0);
  pngHeader.writeUInt32BE(13, 8);
  pngHeader.write('IHDR', 12, 'ascii');
  pngHeader.writeUInt32BE(1080, 16);
  pngHeader.writeUInt32BE(2400, 20);

  const run = vi.fn(async ([mode, command]: string[]) => {
    if (mode === 'get-state') return Buffer.from('device\n');
    if (mode === 'exec-out' && command === 'screencap') return pngHeader;
    if (command === 'dumpsys window displays')
      return Buffer.from(`  mCurrentFocus=Window{cafebab0 u0 ${appId}/.MainActivity}\n`);
    if (command === 'wm size') return Buffer.from('Physical size: 1080x2400\n');
    if (command?.includes('uiautomator dump ')) {
      return Buffer.from(`<hierarchy rotation="0"><node class="android.view.View" text="" resource-id="" package="${appId}" bounds="[0,0][1080,2400]" enabled="true" focusable="false" focused="false" clickable="false" scrollable="false" checkable="false" checked="false" password="false"/></hierarchy>`);
    }
    return Buffer.alloc(0);
  });
  const ocrRunner = vi.fn(async () => ({
    items: [{ text: '开始游戏', cx: 0.5, cy: 0.75 }],
  }));
  const target = await AndroidNative.open(
    phone, appId, true, new AbortController().signal, undefined, 'app', undefined, undefined, run, ocrRunner,
  );
  const snap = await invoke(target, 'page_snapshot', { ocr: 'auto' }) as {
    snapshot: string; source: string; ocrCount?: number;
  };
  expect(snap.source).toBe('ax+ocr');
  expect(snap.ocrCount).toBe(1);
  expect(snap.snapshot).toContain('[ocr_text "开始游戏"]');
  const ocrRef = /(@e\d+)\s+\[ocr_text "开始游戏"\]/.exec(snap.snapshot)?.[1];
  expect(ocrRef).toBeTruthy();

  await expect(invoke(target, 'page_click', { selector: ocrRef })).resolves.toEqual({ clicked: true });
  const inputs = run.mock.calls.map(([args]) => args[1]).filter(cmd => cmd?.startsWith('input '));
  expect(inputs).toContain('input tap 540 1800');
});

it('dispatches multi-touch pinch via sendevent when fingers is passed to page_drag', async () => {
  const run = vi.fn(async ([mode, command]: string[]) => {
    if (mode === 'get-state') return Buffer.from('device\n');
    if (command === 'dumpsys window displays')
      return Buffer.from(`  mCurrentFocus=Window{cafebab0 u0 ${appId}/.MainActivity}\n`);
    if (command === 'wm size') return Buffer.from('Physical size: 1080x2400\n');
    if (command === 'getevent -lp') {
      return Buffer.from(
        'add device 1: /dev/input/event2\n'
        + '  ABS_MT_POSITION_X : value 0, min 0, max 1080\n'
        + '  ABS_MT_POSITION_Y : value 0, min 0, max 2400\n',
      );
    }
    if (command?.includes('uiautomator dump ')) {
      return Buffer.from(`<hierarchy rotation="0"><node class="android.view.View" text="Map" resource-id="" package="${appId}" bounds="[0,0][1080,2400]" enabled="true" focusable="false" focused="false" clickable="false" scrollable="false" checkable="false" checked="false" password="false"/></hierarchy>`);
    }
    return Buffer.alloc(0);
  });
  const target = await AndroidNative.open(phone, appId, true, new AbortController().signal, undefined, 'app', undefined, run);
  await expect(invoke(target, 'page_drag', {
    fingers: [
      { from: { x: 400, y: 1200 }, to: { x: 200, y: 1200 } },
      { from: { x: 680, y: 1200 }, to: { x: 880, y: 1200 } },
    ],
    durationMs: 400,
  })).resolves.toEqual({ dragged: true, fingers: 2 });
  const sendCmd = run.mock.calls.map(([args]) => args[1]).find(cmd => cmd?.includes('sendevent /dev/input/event2'));
  expect(sendCmd).toBeTruthy();
  expect(sendCmd).toContain('sendevent /dev/input/event2 3 47 0');
  expect(sendCmd).toContain('sendevent /dev/input/event2 3 47 1');
});
