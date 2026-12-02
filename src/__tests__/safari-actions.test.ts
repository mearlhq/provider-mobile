import { resolvePageEvalExpression } from '@mearl/browser-core';
import { Window } from 'happy-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SafariActions } from '../safari-actions.js';
import type { BrowserConnection } from '../transport.js';

const tabs: Window[] = [];

function fixture(html = '', wrapObservation = false) {
  const window = new Window({ url: 'https://example.com/test', settings: { enableJavaScriptEvaluation: true } });
  tabs.push(window);
  vi.spyOn(window.Element.prototype, 'getBoundingClientRect').mockImplementation(() => new window.DOMRect(0, 0, 100, 30));
  vi.spyOn(window.Range.prototype, 'getBoundingClientRect').mockImplementation(() => new window.DOMRect(0, 0, 100, 30));
  window.document.body.innerHTML = html;
  const invoke = vi.fn<BrowserConnection['invoke']>(async request => {
    if (request.action !== 'page_eval') return { forwarded: request.action, ...request.data };
    const expression = resolvePageEvalExpression(request.data as never);
    const data = { result: await window.eval(expression) };
    if (!wrapObservation || request.data?.observe === false) return data;
    return { action: { name: 'page_eval', success: true, data }, observation: { mode: 'delta' } };
  });
  const safari = new SafariActions({ invoke, isAlive: () => true, async dispose() {} });
  const run = (action: string, data = {}) => safari.invoke({ action, data: { tabId: 1, ...data } }) as Promise<any>;
  return { window, document: window.document, invoke, run };
}

afterEach(async () => {
  await Promise.all(tabs.splice(0).map(window => window.happyDOM.close()));
  vi.restoreAllMocks();
});

describe('Safari action adapter', () => {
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

  it('verifies same-origin history in both directions and reports the browser limits', async () => {
    const { window, run } = fixture();
    Object.defineProperty(window, 'navigation', { value: undefined, configurable: true });
    await expect(run('page_navigate', { history: 'back' })).rejects.toThrow('Safari 26.2 or later');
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
    await expect(run('page_navigate', { history: 'back' })).rejects.toThrow('No adjacent same-origin back entry');
    await expect(run('page_navigate', { history: 'forward' })).resolves.toMatchObject({ history: 'forward', url: 'https://example.com/test#page-2' });
  });
});
