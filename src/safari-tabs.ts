import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { selectMatchingTab, type TabOpenParams } from '@mearl/browser-core';
import type { SafariBridge } from './safari-bridge.js';
import type { BrowserConnection } from './transport.js';

type Request = Parameters<BrowserConnection['invoke']>[0];
type ListedTab = { tabId: number; url?: string; title?: string; appName?: string; bundleId?: string };
type Listing = { count: number; tabs: ListedTab[]; hint?: string };
const safariBundle = 'com.apple.mobilesafari';
const openPageHint = 'Unlock the iPhone, open a webpage in Safari, and run tab_list again. Make sure Safari Web Inspector is enabled.';

export class SafariTabs {
  private readonly created = new Set<number>();
  private opening = false;

  constructor(
    private readonly connection: BrowserConnection,
    private readonly bridge?: SafariBridge,
    private readonly simulator = false,
  ) {}

  async list(request: Request): Promise<Listing> {
    const listing = await this.connection.invoke({ ...request, action: 'tab_list', data: {} }) as Listing;
    if (!Array.isArray(listing?.tabs)) return listing;
    if (!listing.tabs.length) return {
      ...listing,
      hint: this.simulator ? 'Open a webpage in Simulator Safari or an inspectable App WebView, then run tab_list again.'
        : 'Unlock the iPhone and open a webpage in Safari or an App WebView that enables inspection. Make sure Safari Web Inspector is enabled.',
    };
    const targets = await this.bridge?.listTargets().catch(() => []) ?? [];
    const deadline = Math.min(request.deadline ?? Infinity, Date.now() + 1_500);
    return {
      ...listing,
      tabs: await Promise.all(listing.tabs.map(async tab => {
        const matches = targets.filter(candidate => candidate.url === tab.url && candidate.title === (tab.title ?? ''));
        let application = matches[0]?.application;
        if (this.bridge && application && matches.some(candidate => candidate.application?.bundle !== application?.bundle)) {
          const identity = await this.connection.invoke({
            ...request, deadline, action: 'page_eval',
            data: { tabId: tab.tabId, expression: this.bridge.identifyExpression, observe: false },
          }).catch(() => null) as { result?: string } | null;
          application = matches.find(candidate => candidate.id === identity?.result)?.application;
        }
        return application ? {
          ...tab,
          ...(application.name ? { appName: application.name } : {}),
          ...(application.bundle ? { bundleId: application.bundle } : {}),
        } : tab;
      })),
    };
  }

  async targetId(request: Request) {
    if (!this.bridge) return undefined;
    const identity = await this.connection.invoke({
      ...request, action: 'page_eval',
      data: { tabId: request.data?.tabId, expression: this.bridge.identifyExpression, observe: false },
    }) as { result?: string };
    return typeof identity?.result === 'string' && identity.result ? identity.result : undefined;
  }

  async open(request: Request): Promise<unknown> {
    if (this.opening) throw new Error('tab_open: A Safari tab is already being opened.');
    const data = (request.data ?? {}) as unknown as TabOpenParams & { __mearlBlockedTabIds?: number[] };
    let url: URL;
    try { url = new URL(data.url); }
    catch { throw new Error('tab_open: Safari requires an absolute HTTP(S) URL.'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
      throw new Error('tab_open: Safari requires an HTTP(S) URL without credentials.');
    if (data.emulation || data.appProfile || data.os || data.bridgeConfig || data.group || data.closeExisting || data.restoreFocusOnClose)
      throw new Error('tab_open: Safari does not support the requested tab options.');
    if (data.active === false) throw new Error('tab_open: Safari opens new tabs in the foreground.');
    if (data.reuse !== undefined && !['never', 'prefer', 'require'].includes(data.reuse))
      throw new Error('tab_open: reuse must be never, prefer, or require.');
    const deadline = Math.min(request.deadline ?? Infinity, Date.now() + 9_000);
    request = { ...request, deadline };
    this.opening = true;
    try {
      const initial = await this.list(request);
      const blocked = new Set(data.__mearlBlockedTabIds ?? []);
      const candidates = initial.tabs.filter(tab => tab.bundleId === safariBundle && !blocked.has(tab.tabId));
      if (data.reuse === 'prefer' || data.reuse === 'require') {
        const existing = selectMatchingTab(candidates, url.href, data.match);
        if (existing) return { ...existing, opened: false, reused: true };
        if (data.reuse === 'require') throw new Error('tab_open: No matching Safari tab to reuse.');
      }
      const source = data.openerTabId === undefined ? candidates[0] : candidates.find(tab => tab.tabId === data.openerTabId);
      if (!source || !this.bridge) throw new Error(`tab_open: An inspectable Safari opener is required. ${openPageHint}`);
      const opened = await this.openFrom(request, source.tabId, url.href, initial.tabs, deadline);
      this.created.add(opened.tabId);
      return { ...opened, opened: true, reused: false };
    } finally {
      this.opening = false;
    }
  }

  private async openFrom(request: Request, sourceId: number, url: string, initial: ListedTab[], deadline: number) {
    const bridge = this.bridge;
    if (!bridge) throw new Error('An inspectable Safari page is required.');
    const before = new Set(initial.map(tab => tab.tabId));
    await this.connection.invoke({
      ...request, deadline, action: 'page_eval',
      data: {
        tabId: sourceId, observe: false,
        expression: bridge.gestureExpression(`(() => { window.open(${JSON.stringify(url)}, '_blank', 'noopener,noreferrer'); return true; })()`),
      },
    });
    while (Date.now() < deadline) {
      const { tabs } = await this.list({ ...request, deadline });
      const added = tabs.filter(tab => !before.has(tab.tabId) && tab.bundleId === safariBundle && tab.url === url);
      if (added.length > 1) throw new Error('tab_open: More than one new Safari tab matched the URL. Check tab_list.');
      if (added.length === 1) return added[0];
      await delay(120);
    }
    throw new Error('tab_open: Safari did not confirm a new tab for this URL. Check tab_list before retrying.');
  }

  async openLocalPicker(request: Request, deadline: number) {
    const bridge = this.bridge;
    if (!bridge || this.opening) throw new Error('Safari cannot open a local download picker right now.');
    this.opening = true;
    const url = `about:blank#mearl-file-${randomUUID()}`;
    try {
      const { tabs } = await this.list({ ...request, deadline });
      const source = tabs.find(tab => tab.tabId === request.data?.tabId && tab.bundleId === safariBundle);
      if (!source) throw new Error('Local download selection requires the original Safari tab.');
      const rawBefore = new Set((await bridge.listTargets()).map(target => target.id));
      const openDeadline = Math.min(deadline, Date.now() + 6000);
      await this.connection.invoke({
        ...request, deadline: openDeadline, action: 'page_eval', data: {
          tabId: source.tabId, observe: false,
          expression: bridge.gestureExpression(`(() => { window.open(${JSON.stringify(url)}, '_blank', 'noopener,noreferrer'); return true; })()`),
        },
      });
      // Native Host deliberately omits blank pages from ordinary tab_list.
      while (Date.now() < openDeadline) {
        const targets = (await bridge.listTargets()).filter(target => !rawBefore.has(target.id) &&
          target.url === url && target.application?.bundle === safariBundle);
        if (targets.length === 1) return { targetId: targets[0].id, url };
        if (targets.length > 1) break;
        await delay(120);
      }
      throw new Error('Safari did not expose a unique blank picker tab.');
    } finally { this.opening = false; }
  }

  async close(request: Request): Promise<unknown> {
    const { tabId } = (request.data ?? {}) as { tabId?: number };
    if (tabId === undefined || !this.created.has(tabId))
      throw new Error('tab_close: Safari can only close tabs opened by this Mearl connection.');
    const deadline = Math.min(request.deadline ?? Infinity, Date.now() + 6_000);
    const commandDeadline = Math.min(deadline, Date.now() + 2_500);
    await this.connection.invoke({
      ...request, deadline: commandDeadline, action: 'page_eval',
      data: { tabId, observe: false, expression: '(() => { window.close(); return true; })()' },
    }).catch(() => {});
    while (Date.now() < deadline) {
      const { tabs } = await this.list({ ...request, deadline });
      if (!tabs.some(tab => tab.tabId === tabId)) {
        this.created.delete(tabId);
        return { success: true };
      }
      await delay(120);
    }
    throw new Error('tab_close: Safari did not confirm that the tab closed.');
  }

  async cookie(request: Request): Promise<unknown> {
    const data = request.data ?? {};
    if (typeof data.tabId === 'number') return this.connection.invoke(request);
    if (typeof data.url !== 'string' || !/^https?:\/\//.test(data.url))
      throw new Error(`${request.action}: Provide a tabId or an HTTP(S) URL with an open Safari tab.`);
    const origin = new URL(data.url).origin;
    const { tabs } = await this.list(request);
    const matches = tabs.filter(tab => tab.bundleId === safariBundle && tab.url && new URL(tab.url).origin === origin);
    if (matches.length !== 1) throw new Error(`${request.action}: Provide tabId to select the correct Safari or App cookie store.`);
    const result = await this.connection.invoke({ ...request, data: { ...data, tabId: matches[0].tabId } }) as Record<string, unknown>;
    const { tabId: _tabId, ...browserResult } = result;
    return browserResult;
  }
}
