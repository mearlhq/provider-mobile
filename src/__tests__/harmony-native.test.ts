import { describe, expect, it, vi } from 'vitest';
import { parseHdcTargets, discoverPhones, type Phone } from '../devices.js';
import { HarmonyNative, parseHarmonyLayout, type Hdc } from '../harmony-native.js';

const phone: Phone = { id: '7001005458323933328a', name: 'Mate 70', connection: 'usb', status: 'ready' };

const sampleLayout = JSON.stringify({
  attributes: {
    type: 'root',
    bounds: '[0,0][1260,2720]',
    bundleName: 'com.example.harmony',
    enabled: 'true',
  },
  children: [
    {
      attributes: {
        type: 'Column',
        bounds: '[0,0][1260,2720]',
        bundleName: 'com.example.harmony',
        enabled: 'true',
        scrollable: 'true',
      },
      children: [
        {
          attributes: {
            type: 'Button',
            text: '提交',
            id: 'submit_btn',
            bounds: '[100,400][500,520]',
            bundleName: 'com.example.harmony',
            enabled: 'true',
            clickable: 'true',
          },
          children: [],
        },
        {
          attributes: {
            type: 'TextInput',
            text: '旧内容',
            description: '搜索框',
            id: 'search_input',
            bounds: '[80,200][1180,320]',
            bundleName: 'com.example.harmony',
            enabled: 'true',
            focusable: 'true',
            focused: 'true',
          },
          children: [],
        },
      ],
    },
  ],
});

function createHdcMock() {
  const calls: string[][] = [];
  let launched = false;
  const hdc: Hdc = vi.fn(async (args: string[]) => {
    calls.push(args);
    const cmd = args[0] === 'shell' ? args[1] ?? '' : args.join(' ');
    if (cmd.startsWith('aa dump -l')) {
      const current = launched ? 'com.example.harmony' : 'com.ohos.sceneboard';
      return Buffer.from(`Mission ID #1\n  state #FOREGROUND\n  bundle name [${current}]\n`);
    }
    if (cmd.startsWith('bm dump -n')) {
      return Buffer.from('{"mainElementName":"MainAbility"}');
    }
    if (cmd.startsWith('aa start ')) {
      launched = true;
      return Buffer.from('start ability successfully.\n');
    }
    if (cmd.startsWith('uitest dumpLayout')) {
      return Buffer.from(sampleLayout);
    }
    if (cmd.startsWith("hidumper -s RenderService -a 'screen'")) {
      return Buffer.from('activeMode: 1260x2720, refreshRate=120\n');
    }
    if (cmd.startsWith('hilog -x')) {
      return Buffer.from(
        '12-20 23:10:01.123  1234  5678 I A03d00/JSAPP: page ready\n'
        + '12-20 23:10:02.456  1234  5678 E A03d00/JSAPP: network timeout\n',
      );
    }
    if (cmd === 'echo ok') {
      return Buffer.from('ok\n');
    }
    return Buffer.from('');
  });
  return { hdc, calls };
}

describe('HarmonyOS device discovery & layout parsing', () => {
  it('parses hdc list targets -v output', () => {
    const output = [
      '7001005458323933328a\tUSB\tConnected\tlocalhost',
      '192.168.1.55:5555\tTCP\tConnected\tlocalhost',
      'offline01\tUSB\tOffline\tlocalhost',
    ].join('\n');
    expect(parseHdcTargets(output)).toEqual([
      { id: '7001005458323933328a', name: 'HarmonyOS', connection: 'usb', status: 'ready' },
      { id: '192.168.1.55:5555', name: 'HarmonyOS', connection: 'wifi', status: 'ready' },
      { id: 'offline01', name: 'HarmonyOS', connection: 'usb', status: 'offline' },
    ]);
    expect(parseHdcTargets('[Empty]\n')).toEqual([]);
  });

  it('discovers HarmonyOS devices and enriches model names', async () => {
    const run = vi.fn(async (_file: string, args: string[]) => {
      if (args[0] === 'list') return '7001005458323933328a\tUSB\tConnected\tlocalhost\n';
      if (args.includes('param get const.product.model')) return 'HUAWEI Mate 70\n';
      return '';
    });
    const discovery = await discoverPhones('harmony', run);
    expect(discovery.devices).toEqual([
      { id: '7001005458323933328a', name: 'HUAWEI Mate 70', connection: 'usb', status: 'ready' },
    ]);
  });

  it('parses HarmonyOS uitest layout JSON', () => {
    const tree = parseHarmonyLayout(sampleLayout);
    expect(tree.nodes).toHaveLength(1);
    expect(tree.nodes[0].children[0].children).toHaveLength(2);
    expect(tree.nodes[0].children[0].children[0].name).toBe('提交');
    expect(tree.nodes[0].children[0].children[1].value).toBe('旧内容');
  });
});

describe('HarmonyNative actions', () => {
  it('launches an app, snapshots, clicks (single/double/longPress), types UTF-8, scrolls horizontally, presses keys, and reads hilog', async () => {
    const { hdc, calls } = createHdcMock();
    const target = await HarmonyNative.open(
      phone, 'com.example.harmony', false, new AbortController().signal, Date.now() + 10_000, 'app', undefined, hdc,
    );
    expect(target.owned).toBe(true);
    expect(calls.some(args => args[1]?.includes("aa start -b 'com.example.harmony' -a 'MainAbility'"))).toBe(true);

    const snapshot = await target.invoke({
      browserId: 'harmony-native:1', action: 'page_snapshot', data: { tabId: 1 }, deadline: Date.now() + 10_000,
    }) as { snapshot: string };
    expect(snapshot.snapshot).toContain('[button "提交"]');
    expect(snapshot.snapshot).toContain('[textbox "搜索框"]');
    const buttonRef = /(@e\d+)\s+\[button "提交"\]/.exec(snapshot.snapshot)?.[1];
    const inputRef = /(@e\d+)\s+\[textbox "搜索框"\]/.exec(snapshot.snapshot)?.[1];
    expect(buttonRef).toBeTruthy();
    expect(inputRef).toBeTruthy();

    // Long press on button
    const longRes = await target.invoke({
      browserId: 'harmony-native:1', action: 'page_click',
      data: { tabId: 1, selector: buttonRef, longPress: true }, deadline: Date.now() + 10_000,
    });
    expect(longRes).toEqual({ clicked: true, longPress: true });
    expect(calls.some(args => args[1] === 'uitest uiInput longClick 300 460')).toBe(true);

    // Double click by point
    const dblRes = await target.invoke({
      browserId: 'harmony-native:1', action: 'page_click',
      data: { tabId: 1, point: { x: 300, y: 460 }, clickCount: 2 }, deadline: Date.now() + 10_000,
    });
    expect(dblRes).toEqual({ clicked: true, clickCount: 2 });
    expect(calls.some(args => args[1] === 'uitest uiInput doubleClick 300 460')).toBe(true);

    // UTF-8 / CJK inputText with clearFirst
    await target.invoke({
      browserId: 'harmony-native:1', action: 'page_type',
      data: { tabId: 1, selector: ':focus', text: '鸿蒙测试', clearFirst: true }, deadline: Date.now() + 10_000,
    });
    expect(calls.some(args => args[1] === "uitest uiInput inputText 630 260 '鸿蒙测试'")).toBe(true);

    // Horizontal scroll
    const scrollRes = await target.invoke({
      browserId: 'harmony-native:1', action: 'page_scroll',
      data: { tabId: 1, direction: 'right', distance: 400 }, deadline: Date.now() + 10_000,
    });
    expect(scrollRes).toEqual({ scrolled: true, direction: 'right' });
    expect(calls.some(args => args[1]?.startsWith('uitest uiInput swipe '))).toBe(true);

    // Key press
    await target.invoke({
      browserId: 'harmony-native:1', action: 'page_press',
      data: { tabId: 1, key: 'Back' }, deadline: Date.now() + 10_000,
    });
    expect(calls.some(args => args[1] === 'uitest uiInput keyEvent Back')).toBe(true);

    // Native hilog
    const logs = await target.invoke({
      browserId: 'harmony-native:1', action: 'get_logs',
      data: { tabId: 1, level: 'error', filter: 'timeout' }, deadline: Date.now() + 10_000,
    }) as { logs: Array<{ level: string; text: string }>; source: string };
    expect(logs.source).toBe('hilog');
    expect(logs.logs).toHaveLength(1);
    expect(logs.logs[0]).toMatchObject({ level: 'error', text: 'network timeout' });

    // Close owned app
    await target.close(Date.now() + 10_000);
    expect(calls.some(args => args[1] === "aa force-stop 'com.example.harmony'")).toBe(true);
  });
});
