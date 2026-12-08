import { readFile } from 'node:fs/promises';
import { resolvePageEvalExpression } from '@mearl/browser-core';
import { Window } from 'happy-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { SafariDownloadHandoff, SafariDownloadUnobserved, type SafariCaptureDownload } from '../ios/download-capture.js';
import type { OpenSafariPickerSession } from '../ios/web-cdp.js';
import { SafariActions } from '../safari-actions.js';
import type { SafariBridge } from '../safari-bridge.js';
import { showSafariLocalFilePicker } from '../safari-local-file.js';
import type { BrowserConnection } from '../transport.js';

const windows: Window[] = [];
const filename = 'invoice.txt';
const url = 'https://example.com/download';

function createWindow(url: string) {
  const page = new Window({ url, settings: { enableJavaScriptEvaluation: true } });
  Object.defineProperty(page, 'origin', { value: new URL(url).origin });
  windows.push(page);
  return page;
}

afterEach(async () => {
  await Promise.all(windows.splice(0).map(page => page.happyDOM.close()));
  vi.restoreAllMocks();
});

function pickerFixture(observed = true) {
  const opener = createWindow('https://example.com/');
  let picker: Window | undefined;
  let captured = false;
  let available = false;
  const bytes = Buffer.alloc(768 * 1024 + 1, 15);
  bytes[bytes.length - 1] = 200;
  const tabs = () => [
    { tabId: 7, title: '', url: opener.location.href },
    ...(picker ? [{ tabId: 8, title: picker.document.title, url: picker.location.href }] : []),
  ];
  const bridge = {
    identifyExpression: 'fixture-target',
    listTargets: async () => tabs().map(tab => ({ id: String(tab.tabId), title: tab.title, url: tab.url,
      application: { bundle: 'com.apple.mobilesafari' } })),
    gestureExpression: (source: string) => source,
  } as SafariBridge;
  const invoke = vi.fn<BrowserConnection['invoke']>(async request => {
    if (request.action === 'tab_list') return { tabs: tabs().filter(tab => tab.tabId === 7) };
    if (request.action === 'page_click') {
      expect(request.data.tabId).toBe(7);
      captured = true;
      return { clicked: true };
    }
    const expression = request.data.expression as string;
    if (expression === bridge.identifyExpression) return { result: 'source-target' };
    const opened = /window\.open\("(about:blank#mearl-file-[^"]+)"/.exec(expression);
    if (opened) {
      picker = createWindow(opened[1]);
      return { result: true };
    }
    throw new Error('Unexpected Safari bridge request.');
  });
  const openPicker: OpenSafariPickerSession = async (target, expectedUrl) => {
    expect(target).toBe('8');
    const page = picker;
    expect(page?.location.href).toBe(expectedUrl);
    if (!page) throw new Error('Picker is missing.');
    return {
      async evaluate<T>(source, args) {
        if (available && source.includes('inspectSafariLocalSelection')) {
          const input = page.document.querySelector('input');
          expect(input).not.toBeNull();
          const transfer = new page.DataTransfer();
          transfer.items.add(new page.File([bytes], filename, { type: 'text/plain' }));
          input!.files = transfer.files;
          available = false;
        }
        const expression = resolvePageEvalExpression({ expression: source, args } as never);
        return await page.eval(expression) as T;
      },
      async close() { picker = undefined; },
    };
  };
  const capture = vi.fn<SafariCaptureDownload>(async (targetId, _expected, _deadline, trigger) => {
    expect(targetId).toBe('source-target');
    const action = await trigger();
    const error = observed
      ? new SafariDownloadHandoff('Device download handoff.', {
        url, disposition: `attachment; filename="${filename}"`, expectedBytes: bytes.length,
      })
      : new SafariDownloadUnobserved('The Web Inspector did not expose the device download.');
    error.action = action;
    available = true;
    throw error;
  });
  const safari = new SafariActions({ invoke, isAlive: () => true, async dispose() {} }, bridge, undefined, capture,
    undefined, { picker: openPicker });
  return { safari, invoke, capture, bytes, clicked: () => captured, open: () => !!picker };
}

it.each([true, false])('copies a selected local attachment without replaying its click (observed=%s)', async observed => {
  const { safari, capture, invoke, bytes, open, clicked } = pickerFixture(observed);
  try {
    const result = await safari.invoke({ action: 'page_download', data: {
      tabId: 7, trigger: { point: { x: 12, y: 20 } }, url: observed ? url : `https://example.com/${filename}`,
    } }) as { filename: string; filePath: string; action: unknown };
    expect(result.filename).toBe(filename);
    expect(result.action).toEqual({ clicked: true });
    expect(await readFile(result.filePath)).toEqual(bytes);
    expect(capture).toHaveBeenCalledOnce();
    expect(invoke.mock.calls.filter(([request]) => request.action === 'page_click')).toHaveLength(1);
    expect(clicked()).toBe(true);
    expect(open()).toBe(false);
  } finally { await safari.dispose(); }
});

it('refuses to create a picker in a webpage or a blank document with an opener', async () => {
  const website = createWindow('https://example.com/');
  const expression = `(${showSafariLocalFilePicker.toString()})`;
  expect(await website.eval(`${expression}(location.href, "k", "download.txt")`)).toBe(false);
  expect(website.document.querySelector('input')).toBeNull();

  const blank = createWindow('about:blank#mearl-file-test');
  Object.defineProperty(blank, 'opener', { value: website });
  expect(await blank.eval(`${expression}(location.href, "k", "download.txt")`)).toBe(false);
  expect(blank.document.querySelector('input')).toBeNull();
});
