import { resolvePageEvalExpression } from '@mearl/browser-core';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Window } from 'happy-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SafariActions, type SafariNativeAccess, type SafariNativeDispatch } from '../safari-actions.js';
import { SafariDownloadHandoff, type SafariCaptureDownload } from '../ios/download-capture.js';
import type { IosNative } from '../ios-native.js';
import type { SafariBridge } from '../safari-bridge.js';
import type { BrowserConnection } from '../transport.js';

const tabs: Window[] = [];

function fixture(html = '', wrapObservation = false, dispatch?: SafariNativeDispatch, capture?: SafariCaptureDownload, syncedDownloads?: string) {
  const window = new Window({ url: 'https://example.com/test', settings: { enableJavaScriptEvaluation: true } });
  tabs.push(window);
  let activeWindow = window;
  let child: Window | undefined;
  vi.spyOn(window.Element.prototype, 'getBoundingClientRect').mockImplementation(() => new window.DOMRect(0, 0, 100, 30));
  vi.spyOn(window.Range.prototype, 'getBoundingClientRect').mockImplementation(() => new window.DOMRect(0, 0, 100, 30));
  window.document.body.innerHTML = html;
  const invoke = vi.fn<BrowserConnection['invoke']>(async request => {
    if (request.action === 'tab_list' && dispatch)
      return { tabs: [{ tabId: 1, bundleId: 'com.apple.mobilesafari' }] };
    if (capture && request.action === 'page_eval' && request.data?.expression === 'fixtureTarget')
      return { result: 'target-1' };
    if (request.action === 'page_frames' && child) {
      return { frames: [
        { frameId: 'main', isMainFrame: true, url: window.location.href },
        { frameId: 'child', isMainFrame: false, url: child.location.href, name: 'child frame' },
      ] };
    }
    if (request.action !== 'page_eval') return { forwarded: request.action, ...request.data };
    const expression = resolvePageEvalExpression(request.data as never);
    const data = { result: await (request.data?.frameId === 'child' ? child! : activeWindow).eval(expression) };
    if (!wrapObservation || request.data?.observe === false) return data;
    return { action: { name: 'page_eval', success: true, data }, observation: { mode: 'delta' } };
  });
  const bridge = capture ? { identifyExpression: 'fixtureTarget' } as SafariBridge : undefined;
  const safari = new SafariActions({ invoke, isAlive: () => true, async dispose() {} }, bridge, dispatch, capture, undefined, { directory: syncedDownloads });
  const run = (action: string, data = {}, deadline?: number) =>
    safari.invoke({ action, data: { tabId: 1, ...data }, deadline }) as Promise<any>;
  const useDocument = (document: Window) => { activeWindow = document; };
  const useChild = (document: Window) => { child = document; tabs.push(document); };
  return { window, document: window.document, invoke, run, useDocument, useChild, dispose: () => safari.dispose() };
}

afterEach(async () => {
  await Promise.all(tabs.splice(0).map(window => window.happyDOM.close()));
  vi.restoreAllMocks();
});

describe('Safari action adapter', () => {
  it('includes an open shadow root and routes child-frame refs back to their frame', async () => {
    const { document, run, useChild } = fixture('<div id="host"></div><iframe></iframe>');
    const frame = new Window({ url: 'https://frame.example/test', settings: { enableJavaScriptEvaluation: true } });
    useChild(frame);
    vi.spyOn(frame.Element.prototype, 'getBoundingClientRect').mockImplementation(() => new frame.DOMRect(0, 0, 100, 30));
    vi.spyOn(frame.Range.prototype, 'getBoundingClientRect').mockImplementation(() => new frame.DOMRect(0, 0, 100, 30));
    frame.document.body.innerHTML = '<input aria-label="Frame input">';
    const root = document.querySelector('#host')!.attachShadow({ mode: 'open' });
    root.innerHTML = '<button>Shadow action</button>';
    const clicked = vi.fn();
    const hovered = vi.fn();
    root.querySelector('button')!.addEventListener('click', clicked);
    root.querySelector('button')!.addEventListener('mouseenter', hovered);

    const { snapshot } = await run('page_snapshot');
    expect(snapshot).toContain('child frame');
    const shadowRef = snapshot.match(/(@e\d+) \[button "Shadow action"/)![1];
    await run('page_hover', { selector: shadowRef });
    await run('page_click', { selector: shadowRef });
    await run('page_type', { selector: snapshot.match(/(@e\d+) \[textbox "Frame input"/)![1], text: 'typed in frame' });
    expect(clicked).toHaveBeenCalledOnce();
    expect(hovered).toHaveBeenCalledOnce();
    expect(frame.document.querySelector('input')!.value).toBe('typed in frame');
  });

  it('binds trusted touch to the iOS App and restores the DOM labels on success and failure', async () => {
    const dispatch = vi.fn<SafariNativeDispatch>();
    const { window, document, run } = fixture('<button aria-label="Open">A</button><button id="drop">B</button>', false, dispatch);
    const button = document.querySelector('button')!;
    const drop = document.querySelector('#drop')!;
    drop.getBoundingClientRect = () => new window.DOMRect(0, 30, 100, 30);
    vi.spyOn(document, 'elementFromPoint').mockImplementation((_x, y) => y > 30 ? drop : button);
    dispatch.mockImplementationOnce(async (bundle, input, verify) => {
      expect(bundle).toBe('com.apple.mobilesafari');
      expect(input).toMatchObject({ kind: 'touch', markers: [button.getAttribute('aria-label')] });
      expect(button.getAttribute('aria-label')).toMatch(/^Mearl touch /);
      await verify();
    });
    const { snapshot } = await run('page_snapshot');
    const selector = snapshot.match(/(@e\d+) \[button "Open"/)?.[1];
    expect(selector).toBeDefined();
    await expect(run('page_click', { selector, clickMode: 'touch' })).resolves.toMatchObject({ clicked: true, dispatchMode: 'touch' });
    expect(button.getAttribute('aria-label')).toBe('Open');
    dispatch.mockImplementationOnce(async (_bundle, input) => {
      expect(input).toMatchObject({ kind: 'touch', markers: [button.getAttribute('aria-label'), drop.getAttribute('aria-label')] });
      throw new Error('Native input stopped');
    });
    await expect(run('page_drag', { from: selector, to: '#drop', dragMode: 'touch' })).rejects.toThrow('Native input stopped');
    expect(button.getAttribute('aria-label')).toBe('Open');
    expect(drop.hasAttribute('aria-label')).toBe(false);
  });

  it('requests native keyboard input only for a visible and focused page', async () => {
    const dispatch = vi.fn<SafariNativeDispatch>(async (_bundle, _input, verify) => verify());
    const { document, run } = fixture('', false, dispatch);
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    await expect(run('page_press', { key: 'Enter', pressMode: 'keyboard' })).rejects.toThrow('Select this page');
    expect(dispatch).not.toHaveBeenCalled();
    focus.mockReturnValue(true);
    await expect(run('page_press', { key: 'Enter', pressMode: 'keyboard' })).resolves.toEqual({ pressed: true, dispatchMode: 'keyboard' });
    expect(dispatch).toHaveBeenCalledExactlyOnceWith('com.apple.mobilesafari', { kind: 'keyboard', key: 'Enter', modifiers: undefined },
      expect.any(Function), undefined);
  });

  it('keeps the Safari tab route when Web Inspector is blocked by the native UI', async () => {
    const button = { id: '41:105', pid: 41, label: 'OK', role: 'button', disabled: false };
    const input = { id: '41:106', pid: 41, label: 'Prompt', role: 'textbox', disabled: false };
    const click = vi.fn(async () => ({ clicked: true, dispatchMode: 'touch' }));
    const type = vi.fn(async () => ({ typed: true }));
    const hostedSnapshot = vi.fn(async (_bundle: string, _data: object, next: () => string) => {
      const buttonRef = next(), inputRef = next();
      return { result: { source: 'ax', mode: 'full', snapshot: `${buttonRef} [button "OK"]\n${inputRef} [textbox "Prompt"]` },
        refs: new Map([[buttonRef, button], [inputRef, input]]) };
    });
    const native = { hostedSnapshot, hostedClick: click, hostedType: type } as unknown as IosNative;
    const access: SafariNativeAccess = async (bundle, _deadline, run) => {
      expect(bundle).toBe('com.apple.mobilesafari');
      return run(native);
    };
    const invoke = vi.fn<BrowserConnection['invoke']>(async request => {
      if (request.action === 'tab_list') return { tabs: [{ tabId: 7, bundleId: 'com.apple.mobilesafari' }] };
      throw new Error('WebKit command timed out: Runtime.evaluate');
    });
    const safari = new SafariActions({ invoke, isAlive: () => true, async dispose() {} }, undefined, undefined, undefined, access);
    const run = (action: string, data = {}) => safari.invoke({ action, data: { tabId: 7, ...data } }) as Promise<any>;
    const { snapshot, source, hint } = await run('page_snapshot');
    expect(source).toBe('ax');
    expect(hint).toContain('native dialogs');
    const buttonRef = snapshot.match(/(@e\d+) \[button/)[1];
    const inputRef = snapshot.match(/(@e\d+) \[textbox/)[1];
    await expect(run('page_click', { selector: buttonRef, tabId: 9 })).rejects.toThrow('not found');
    await expect(run('page_click', { selector: buttonRef, clickMode: 'dom' })).rejects.toThrow('auto or touch');
    await expect(run('page_type', { selector: inputRef, text: 'answer' })).resolves.toEqual({ typed: true });
    await expect(run('page_click', { selector: buttonRef })).rejects.toThrow('not found');
    const updated = await run('page_snapshot');
    const updatedRef = updated.snapshot.match(/(@e\d+) \[button/)[1];
    await expect(run('page_click', { selector: updatedRef })).resolves.toMatchObject({ clicked: true });
    expect(click).toHaveBeenCalledExactlyOnceWith('com.apple.mobilesafari', button, undefined);
    expect(type).toHaveBeenCalledExactlyOnceWith('com.apple.mobilesafari', input, 'answer', true, undefined);
    await expect(run('page_snapshot', { mode: 'dom' })).rejects.toThrow('WebKit command timed out');
    expect(hostedSnapshot).toHaveBeenCalledTimes(2);
    await expect(run('page_click', { selector: updatedRef })).rejects.toThrow('not found');
  });

  it('preserves the original Web Inspector timeout when the foreground tab cannot be identified', async () => {
    const access = vi.fn<SafariNativeAccess>();
    const invoke = vi.fn<BrowserConnection['invoke']>(async request => {
      if (request.action === 'tab_list') return { tabs: [
        { tabId: 3, bundleId: 'com.apple.mobilesafari' }, { tabId: 7, bundleId: 'com.apple.mobilesafari' },
      ] };
      throw new Error('WebKit command timed out: Runtime.evaluate');
    });
    const safari = new SafariActions({ invoke, isAlive: () => true, async dispose() {} }, undefined, undefined, undefined, access);
    await expect(safari.invoke({ action: 'page_snapshot', data: { tabId: 7 } })).rejects.toThrow('WebKit command timed out');
    expect(access).not.toHaveBeenCalled();
  });

  it('arms a download before clicking a Safari control and returns the captured file', async () => {
    const url = 'https://example.com/report';
    const capture = vi.fn<SafariCaptureDownload>(async (targetId, expected, _deadline, trigger) => {
      expect(targetId).toBe('target-1');
      expect(expected).toBe(url);
      return { file: { url, disposition: "attachment; filename*=UTF-8''report%20one.txt", bytes: Buffer.from('content') },
        action: await trigger() };
    });
    const { run, invoke, dispose } = fixture('<button id="export">Export</button>', false, undefined, capture);
    try {
      const result = await run('page_download', { trigger: { selector: '#export' }, url });
      expect(result).toMatchObject({ filename: 'report one.txt', action: { forwarded: 'page_click' } });
      expect(await readFile(result.filePath, 'utf8')).toBe('content');
      expect(capture).toHaveBeenCalledOnce();
      expect(invoke.mock.calls.filter(([request]) => request.action === 'page_click')).toHaveLength(1);
    } finally { await dispose(); }
  });

  it('copies a confirmed Safari system download from an opted-in sync folder without clicking again', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mearl-safari-sync-fixture-'));
    const url = 'https://example.com/download';
    const capture = vi.fn<SafariCaptureDownload>(async (_targetId, _expected, _deadline, trigger) => {
      const action = await trigger();
      const attachment = new SafariDownloadHandoff('Check Downloads on the device.', {
        url, disposition: 'attachment; filename="fixture.txt"', expectedBytes: 5,
      });
      attachment.action = action;
      await writeFile(join(directory, 'fixture.txt'), 'proof');
      throw attachment;
    });
    const { invoke, run, dispose } = fixture('<button id="export">Export</button>', false, undefined, capture, directory);
    try {
      const result = await run('page_download', { trigger: { selector: '#export' }, url });
      expect(result).toMatchObject({ filename: 'fixture.txt', action: { forwarded: 'page_click' } });
      expect(await readFile(result.filePath, 'utf8')).toBe('proof');
      expect(invoke.mock.calls.filter(([request]) => request.action === 'page_click')).toHaveLength(1);
    } finally {
      await dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('returns one binary artifact for a direct same-origin download link', async () => {
    const { window, run, dispose } = fixture('<a href="/file" download="fixture.bin">Export</a>');
    const bytes = new Uint8Array([0, 17, 128, 255]);
    const fetch = vi.spyOn(window, 'fetch').mockResolvedValueOnce(new window.Response(bytes));
    try {
      const { snapshot } = await run('page_snapshot');
      const selector = snapshot.match(/(@e\d+) \[link "Export"/)?.[1];
      expect(selector).toBeDefined();
      const result = await run('page_download', { trigger: { selector }, url: 'https://example.com/file' });
      expect(result).toMatchObject({ filename: 'fixture.bin', owned: true, action: { dispatchMode: 'safari-link' } });
      expect(await readFile(result.filePath)).toEqual(Buffer.from(bytes));
      expect(fetch).toHaveBeenCalledOnce();
      expect(fetch).toHaveBeenCalledWith('https://example.com/file', expect.objectContaining({ credentials: 'same-origin', redirect: 'error' }));
      await expect(run('page_download', { trigger: { selector }, url: 'https://example.com/other' })).rejects.toThrow('no longer matches');
      expect(fetch).toHaveBeenCalledOnce();
      await dispose();
      await expect(readFile(result.filePath)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally { await dispose(); }
  });

  it('stages host file bytes in Safari and dispatches file input changes', async () => {
    const { document, run } = fixture('<input id="upload" type="file">');
    const directory = await mkdtemp(join(tmpdir(), 'mearl-safari-upload-test-'));
    const input = document.querySelector('input')!;
    const changed = vi.fn();
    input.addEventListener('change', changed);
    try {
      const file = join(directory, 'upload.txt');
      await writeFile(file, 'file contents');
      await expect(run('page_upload', { selector: '#upload', filePaths: [file], observe: false }))
        .resolves.toMatchObject({ uploaded: true, fileCount: 1 });
      expect(input.files?.[0]?.name).toBe('upload.txt');
      expect(await input.files?.[0]?.text()).toBe('file contents');
      expect(changed).toHaveBeenCalledOnce();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('builds a scoped DOM snapshot, masks password values, and types into a returned ref', async () => {
    const { document, run } = fixture(`
      <main id="main"><h1>Example</h1><label for="query">Search</label><input id="query">
      <input type="password" value="secret-example"><button hidden>Hidden</button></main>`);
    const result = await run('page_snapshot', { mode: 'viewport', rootSelector: '#main', query: { text: 'Search', role: 'textbox' } });
    const { ref } = result.matches[0];
    expect(result).toMatchObject({ source: 'dom', mode: 'viewport', matchCount: 1 });
    expect(result.snapshot).toContain(`${ref} [textbox "Search"]`);
    await expect(run('page_type', { selector: ref, text: 'hello' })).resolves.toMatchObject({ typed: true });
    expect(document.querySelector('input')!.value).toBe('hello');
    const nested = await run('page_snapshot', { rootRef: ref, ancestorDepth: 1 });
    expect(nested.snapshot).toContain('Example');
    expect(nested.snapshot).not.toContain('secret-example');
    expect(nested.snapshot).not.toContain('Hidden');
    await expect(run('page_type', { selector: ref, text: 'stale' })).rejects.toThrow('Run page_snapshot again');
  });

  it('clicks by visible text within a ref scope, preserves the prior snapshot, and rejects ambiguous or stale targets', async () => {
    const { document, run } = fixture(`
      <section id="scope" role="region" aria-label="Buttons"><button>Submit</button></section>
      <button id="other">Submit</button>`);
    const clicked = vi.fn();
    document.querySelector('#scope button')!.addEventListener('click', clicked);
    const snapshot = await run('page_snapshot', { mode: 'dom' });
    const scope = snapshot.snapshot.match(/(@e\d+) \[region "Buttons"\]/)![1];
    await expect(run('page_click', { text: 'Submit', role: 'button' })).rejects.toThrow('matched 2 elements');
    const returned = await run('page_click', { text: 'Submit', role: 'button', scope });
    expect(returned).toMatchObject({ clicked: true, dispatchMode: 'dom', requestedTarget: { kind: 'text', name: 'Submit', scope } });
    expect(clicked).toHaveBeenCalledOnce();
    const button = snapshot.snapshot.match(/(@e\d+) \[button "Submit"\]/)![1];
    document.querySelector('#scope button')!.replaceWith(document.createElement('button'));
    await expect(run('page_click', { selector: button })).rejects.toThrow('Snapshot ref is stale');
    await expect(run('page_click', { point: { x: 10, y: 10 }, clickMode: 'touch' })).rejects.toThrow('only provides DOM input');
    await expect(run('page_click', { selector: '#other' })).resolves.toMatchObject({ forwarded: 'page_click', clickMode: 'dom' });
  });

  it('keeps the requested snapshot mode and reports viewport fallback', async () => {
    const { run } = fixture('<p>Read only</p>');
    await expect(run('page_snapshot', { mode: 'interactive' })).resolves.toMatchObject({
      mode: 'interactive', fallbackMode: 'viewport', snapshot: expect.stringContaining('Read only'),
    });
  });

  it('inspects the exact node from a Safari snapshot and rejects a stale ref', async () => {
    const { document, run } = fixture('<button id="submit" style="display:block">Submit</button><button>Other</button>');
    const snapshot = await run('page_snapshot', { query: { role: 'button', text: 'Submit' } });
    const selector = snapshot.matches[0].ref;
    const result = await run('page_inspect', { selector, styles: ['display'] });
    expect(result).toMatchObject({ count: 1, matches: [{ tag: 'button', computedStyle: { display: 'block' } }] });
    document.querySelector('#submit')!.replaceWith(document.createElement('button'));
    await expect(run('page_inspect', { selector })).rejects.toThrow('Snapshot ref is stale');
  });

  it('drags a Safari snapshot ref with DOM touch input and checks the mode before dispatch', async () => {
    const { document, window, invoke, run } = fixture('<div id="source">Item</div><div id="drop">Drop</div>', true);
    const source = document.querySelector('#source')!;
    const drop = document.querySelector('#drop')!;
    Object.defineProperty(drop, 'getBoundingClientRect', { value: () => new window.DOMRect(200, 0, 100, 30) });
    Object.defineProperty(document, 'elementFromPoint', { value: () => source });
    const pointerUp = vi.fn();
    source.addEventListener('pointerup', pointerUp);
    const snapshot = await run('page_snapshot', { query: { text: 'Item' } });
    const from = snapshot.matches[0].ref;
    await expect(run('page_drag', { from, to: '#drop', dragMode: 'touch' })).rejects.toThrow('only provides DOM input');
    expect(invoke).toHaveBeenCalledOnce();
    await expect(run('page_drag', { from, to: '#drop', durationMs: 100 })).resolves.toMatchObject({
      action: {
        name: 'page_drag',
        success: true,
        data: { dragged: true, from: { requested: from }, to: { requested: '#drop' }, dispatchMode: 'dom', pointerType: 'touch' },
      },
    });
    expect(pointerUp).toHaveBeenCalledOnce();
    source.remove();
    await expect(run('page_drag', { from, to: '#drop' })).rejects.toThrow('Snapshot ref is stale');
    expect(pointerUp).toHaveBeenCalledOnce();
  });

  it('scrolls a snapshot container and forwards normal scroll and wait requests', async () => {
    const { document, run } = fixture('<section role="region" aria-label="Scrollable" style="overflow:auto"><p>Content</p></section>');
    const scrollable = document.querySelector('section')!;
    Object.defineProperties(scrollable, {
      clientHeight: { value: 100 }, scrollHeight: { value: 400 },
      clientWidth: { value: 100 }, scrollWidth: { value: 100 },
    });
    const snapshot = await run('page_snapshot', { query: { role: 'region' } });
    await run('page_scroll', { selector: snapshot.matches[0].ref, direction: 'down', distance: 50 });
    expect(scrollable.scrollTop).toBe(50);
    await expect(run('page_scroll', { direction: 'bottom' })).resolves.toMatchObject({ forwarded: 'page_scroll' });
    await expect(run('page_wait', { selector: 'section' })).resolves.toMatchObject({ forwarded: 'page_wait' });
  });

  it('returns the invoked action name and result inside the Native Host observation', async () => {
    const { document, invoke, run } = fixture('<button>Submit</button>', true);
    const snapshot = await run('page_snapshot', { query: { role: 'button' } });
    const selector = snapshot.matches[0].ref;
    await expect(run('page_click', { selector })).resolves.toMatchObject({
      action: { name: 'page_click', success: true, data: { clicked: true, dispatchMode: 'dom' } },
      observation: { mode: 'delta' },
    });
    expect(invoke).toHaveBeenLastCalledWith(expect.objectContaining({
      action: 'page_eval', data: expect.objectContaining({ observe: {} }),
    }));
    document.querySelector('button')!.remove();
    await expect(run('page_click', { selector })).resolves.toMatchObject({
      action: { name: 'page_click', success: false, stage: 'precondition', error: expect.stringContaining('Snapshot ref is stale') },
    });
  });

  it('uses exact entry keys for available Navigation API history', async () => {
    const { window, run } = fixture();
    let index = 1;
    const entries = [{ key: '1', index: 0 }, { key: '2', index: 1 }];
    Object.defineProperty(window, 'navigation', { value: {
      get currentEntry() { return entries[index]; },
      entries: () => entries,
      traverseTo(key: string) {
        index = entries.findIndex(entry => entry.key === key);
        window.history.replaceState(null, '', `#page-${key}`);
        return { committed: Promise.resolve(), finished: Promise.resolve() };
      },
    } });
    await expect(run('page_navigate', { history: 'back' })).resolves.toMatchObject({ history: 'back', url: 'https://example.com/test#page-1' });
    await expect(run('page_navigate', { history: 'forward' })).resolves.toMatchObject({ history: 'forward', url: 'https://example.com/test#page-2' });
  });

  it('observes a real traversal request in both directions across origins', async () => {
    const { window, run, useDocument } = fixture();
    const previous = new Window({ url: 'https://other.example/previous', settings: { enableJavaScriptEvaluation: true } });
    tabs.push(previous);
    Object.defineProperty(window, 'navigation', { value: {
      currentEntry: { key: 'current', index: 0 },
      entries: () => [{ key: 'current', index: 0 }],
      traverseTo: vi.fn(),
    } });
    const back = vi.spyOn(window.history, 'back').mockImplementation(() => useDocument(previous));
    const forward = vi.spyOn(previous.history, 'forward').mockImplementation(() => useDocument(window));
    await expect(run('page_navigate', { history: 'back' })).resolves.toMatchObject({
      success: true, history: 'back', url: 'https://other.example/previous',
    });
    await expect(run('page_navigate', { history: 'forward' })).resolves.toMatchObject({
      success: true, history: 'forward', url: 'https://example.com/test',
    });
    expect(back).toHaveBeenCalledOnce();
    expect(forward).toHaveBeenCalledOnce();
  });

  it('does not report success or repeat a traversal when no history entry is observed', async () => {
    const { window, run } = fixture();
    const back = vi.spyOn(window.history, 'back').mockImplementation(() => {});
    const traversal = run('page_navigate', { history: 'back' }, Date.now() + 220);
    const failure = expect(traversal).rejects.toThrow('Safari did not confirm back');
    await expect(run('page_navigate', { history: 'forward' })).rejects.toThrow('already in progress');
    await failure;
    expect(back).toHaveBeenCalledOnce();
  });

  it('supports standard key presses through DOM dispatch and reports native input limits', async () => {
    const { invoke, run } = fixture();
    await expect(run('page_press', { key: 'Escape', observe: false })).resolves.toMatchObject({
      forwarded: 'page_press', key: 'Escape', pressMode: 'dom', observe: false,
    });
    await expect(run('page_press', { key: 'Enter', pressMode: 'keyboard' })).rejects.toThrow('only provides DOM input');
    await expect(run('page_press', { key: 'Enter', dialogId: 'dialog-1' })).rejects.toThrow('cannot control native browser dialogs');
    expect(invoke).toHaveBeenCalledOnce();
  });
});
