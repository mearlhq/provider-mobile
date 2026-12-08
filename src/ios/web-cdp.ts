import { randomUUID } from 'node:crypto';
import { safariBundle, simctl } from './simulator.js';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket, WebSocketServer } from 'ws';
import { HeaderRuleSet, parseJsonResponseText, PageActionPreconditionError, type SetRuleParams } from '@mearl/browser-core';
import { checkSafariDownloadTrigger, SafariDownloadCapture, SafariDownloadHandoff, SafariDownloadUnobserved, type SafariCaptureDownload } from './download-capture.js';
import { isSafariPickerUrl } from '../safari-local-file.js';
import { setSafariPageTimezone } from './page-timezone.js';
import type { JsonValue } from '@mearl/provider';
import type { Phone } from '../devices.js';
import { holdIosInspectorAwake, WebInspector, type InspectorPage, type ProtocolObject } from './web-inspector.js';

type Message = {
  id?: number;
  method?: string;
  params?: ProtocolObject;
  result?: ProtocolObject;
  error?: { code: number; message: string; data?: unknown };
  sessionId?: string;
};

function object(value: unknown): ProtocolObject {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as ProtocolObject : {};
}

function protocolError(raw: NonNullable<Message['error']>) {
  return Object.assign(new Error(raw.message), { code: raw.code });
}

function version() {
  return { protocolVersion: '1.3', product: 'Safari', revision: '', userAgent: 'Safari', jsVersion: '' };
}

function targetInfo(page: InspectorPage, attached: boolean) {
  return { targetId: page.id, type: 'page', title: page.title, url: page.url, attached, canAccessOpener: false };
}

type Pending = { target?: string; finish: (reply: Message) => void };
type FetchPattern = { url: string; stage: 'request' | 'response'; isRegex: true };
const rulePattern: FetchPattern = { url: '^.*$', stage: 'request', isRegex: true };
let wireSequence = Math.floor(Math.random() * 1_000_000_000);

export type SafariPickerSession = {
  evaluate<T>(source: string, args: JsonValue[], waitForPromise?: boolean): Promise<T>;
  close(): Promise<void>;
};

export type OpenSafariPickerSession = (targetId: string, url: string, deadline: number) => Promise<SafariPickerSession>;
export interface SafariHeaderRuleControl {
  set(data: SetRuleParams, targetId?: string, deadline?: number): Promise<unknown>;
  list(): ReturnType<HeaderRuleSet['list']>;
  clear(): Promise<void>;
}

class PageSession {
  readonly id = randomUUID().toUpperCase();
  private inner?: string;
  private closed = false;
  private closing = false;
  private release?: Promise<void>;
  private readonly pending = new Map<number, Pending>();
  private wake?: NodeJS.Timeout;
  private readonly domains = new Set<string>();
  private readonly requests = new Map<string, ProtocolObject>();
  private fetchPatterns: FetchPattern[] = [];
  private interceptions: FetchPattern[] = [];
  private interceptionQueue: Promise<unknown> = Promise.resolve();
  private download?: SafariDownloadCapture;
  private readonly contexts = new Set<number>();
  private readonly timezoneKey: string;
  private timezone = '';
  private timezoneRevision = Date.now();
  private timezoneKnown = false;
  private timezoneQueue: Promise<unknown> = Promise.resolve();
  private frame: ProtocolObject = {};
  private commits = 0;
  private lifecycleEvents = false;

  constructor(readonly page: InspectorPage, private readonly inspector: WebInspector,
    private readonly emit: (message: Message) => void, private readonly headerRules?: () => HeaderRuleSet) {
    this.timezoneKey = `mearl.timezone.${page.id}`;
  }

  async open() {
    await this.inspector.attach(this.page, this.id);
    await this.waitForTarget();
  }

  private async waitForTarget() {
    const deadline = Date.now() + 4000;
    while (!this.inner && !this.closed && this.inspector.active && Date.now() < deadline) await delay(25);
    if (!this.inner || this.closed) throw new Error('The iPhone did not attach the Web Inspector page. Bring it to the foreground and retry.');
    return this.inner;
  }

  close(): Promise<void> {
    if (this.release) return this.release;
    this.closing = true;
    this.download?.stop('The Safari page closed before the attachment could be copied.');
    if (!this.inspector.active) this.cancel();
    this.release = (async () => {
      await this.timezoneQueue;
      if (this.timezone && this.inspector.active && this.inner)
        await this.applyTimezone('', ++this.timezoneRevision).catch(() => {});
      this.closed = true;
      this.cancel();
      if (this.inspector.active) await this.inspector.detach(this.page, this.id).catch(() => {});
    })();
    return this.release;
  }

  private cancel(target?: string) {
    for (const pending of this.pending.values()) if (!target || pending.target === target)
      pending.finish({ error: { code: -32000, message: 'The WebKit page changed or disconnected.' } });
  }

  private sendEvent(method: string, params: ProtocolObject = {}) { this.emit({ method, params, sessionId: this.id }); }

  receive(message: Message) {
    const params = message.params ?? {};
    switch (message.method) {
      case 'Target.targetCreated': {
        const info = object(params.targetInfo);
        if (typeof info.targetId !== 'string' || (info.type && info.type !== 'page')) return;
        if (info.isProvisional === true && this.timezone)
          void this.forward(info.targetId, ++wireSequence, 'Page.setBootstrapScript', {
            source: this.timezoneSource(this.timezone, this.timezoneRevision),
          }).catch(() => {});
        else if (!this.inner && info.isProvisional !== true) this.inner = info.targetId;
        return;
      }
      case 'Target.didCommitProvisionalTarget': {
        if (typeof params.newTargetId !== 'string') return;
        const previous = this.inner;
        this.inner = params.newTargetId;
        if (previous) this.cancel(previous);
        this.sendEvent('Runtime.executionContextsCleared');
        this.requests.clear();
        this.contexts.clear();
        if (this.timezone && !this.closing) {
          const reapply = this.timezoneQueue.then(async () => {
            if (this.timezone && !this.closing) await this.applyTimezone(this.timezone, ++this.timezoneRevision);
          });
          this.timezoneQueue = reapply.catch(() => {});
        }
        for (const domain of this.domains) void this.rpc(domain).catch(() => {});
        this.interceptions = [];
        if (this.fetchPatterns.length || this.headerRules?.().size) void this.updateInterceptions().catch(() => {});
        return;
      }
      case 'Target.targetDestroyed':
        if (typeof params.targetId === 'string') {
          this.cancel(params.targetId);
          if (params.targetId === this.inner) this.inner = undefined;
        }
        return;
      case 'Target.dispatchMessageFromTarget':
        if (typeof params.message === 'string' && typeof params.targetId === 'string') {
          const reply = JSON.parse(params.message) as Message;
          if (reply.id !== undefined) this.pending.get(reply.id)?.finish(reply);
          else if (params.targetId === this.inner) this.event(reply);
        }
        return;
      default:
        if (message.id !== undefined) {
          // An outer error means WebKit never accepted the forwarded command.
          if (message.error) this.pending.get(message.id)?.finish(message);
        } else this.event(message);
    }
  }

  private event(message: Message) {
    const { method, params = {} } = message;
    if (!method) return;
    this.download?.observe(method, params);
    if (method === 'Runtime.executionContextCreated') {
      const context = object(params.context);
      if (context.type && context.type !== 'normal') return;
      if (typeof context.id === 'number') this.contexts.add(context.id);
      params.context = { origin: '', ...context, auxData: { isDefault: true, type: 'default', frameId: context.frameId } };
    } else if (method === 'Runtime.executionContextDestroyed') {
      const context = params.executionContextId ?? params.id;
      if (typeof context === 'number') this.contexts.delete(context);
    } else if (method === 'Runtime.executionContextsCleared') {
      this.contexts.clear();
    } else if (method === 'Page.frameNavigated') {
      const frame = object(params.frame);
      if (!frame.parentId) { this.frame = frame; this.commits++; }
    } else if (method === 'Console.messageAdded') {
      const entry = object(params.message);
      this.sendEvent('Log.entryAdded', { entry: { source: entry.source ?? 'javascript',
        level: entry.level === 'log' ? 'info' : entry.level, text: entry.text ?? '',
        timestamp: typeof entry.timestamp === 'number' ? entry.timestamp * 1000 : Date.now(), url: entry.url,
        lineNumber: entry.line, stackTrace: entry.stackTrace } });
      return;
    } else if (method === 'Network.requestWillBeSent' && typeof params.requestId === 'string') {
      if (this.requests.size >= 512) this.requests.delete(this.requests.keys().next().value!);
      this.requests.set(params.requestId, params);
    } else if (method === 'Network.loadingFailed') {
      if (typeof params.requestId === 'string') this.requests.delete(params.requestId);
    } else if (method === 'Network.requestIntercepted' || method === 'Network.responseIntercepted') {
      const id = params.requestId;
      const meta = typeof id === 'string' ? this.requests.get(id) : undefined;
      const response = object(params.response);
      const request = object(params.request ?? meta?.request ?? { url: response.url, method: 'GET', headers: {} });
      const stage = method === 'Network.responseIntercepted' ? 'response' : 'request';
      const url = request.url;
      const forwarded = typeof url === 'string' && this.fetchPatterns.some(pattern =>
        pattern.stage === stage && new RegExp(pattern.url).test(url));
      if (!forwarded) {
        if (typeof id !== 'string') return;
        const headers = stage === 'request' && this.ruleHeaders(request, meta);
        const resume = () => this.rpc('Network.interceptContinue', { requestId: id, stage });
        void (headers ? this.rpc('Network.interceptWithRequest', { requestId: id, headers }).catch(resume) : resume()).catch(() => {});
        return;
      }
      this.sendEvent('Fetch.requestPaused', { requestId: id, networkId: id, frameId: meta?.frameId ?? this.frame.id,
        resourceType: meta?.type ?? 'Other', request,
        ...(method === 'Network.responseIntercepted' ? { responseStatusCode: response.status, responseStatusText: response.statusText,
          responseHeaders: Object.entries(object(response.headers)).map(([name, value]) => ({ name, value: String(value) })) } : {}) });
      return;
    }
    this.sendEvent(method, params);
    const lifecycle = method === 'Page.loadEventFired' ? 'load' : method === 'Page.domContentEventFired' ? 'DOMContentLoaded' : undefined;
    if (this.lifecycleEvents && lifecycle && this.frame.id) this.sendEvent('Page.lifecycleEvent',
      { name: lifecycle, frameId: this.frame.id, loaderId: this.frame.loaderId, timestamp: params.timestamp });
  }

  private async rpc(method: string, params: ProtocolObject = {}): Promise<ProtocolObject> {
    const targetId = await this.waitForTarget();
    const id = ++wireSequence;
    return new Promise((resolve, reject) => {
      const finish = (message: Message) => {
        clearTimeout(timer);
        this.pending.delete(id);
        if (!this.pending.size && this.wake) { clearInterval(this.wake); this.wake = undefined; }
        if (message.error) reject(protocolError(message.error));
        else resolve(message.result ?? {});
      };
      const timeout = method === 'Page.enable' ? 3500 : 5000;
      const timer = setTimeout(() => finish({ error: { code: -32000, message: method === 'Page.enable'
        ? 'The iPhone Web Inspector page did not respond. Unlock the iPhone and bring the App to the foreground.'
        : `WebKit command timed out: ${method}` } }), timeout);
      this.pending.set(id, { target: targetId, finish });
      // WebKit can withhold a completed reply until the next page message.
      // A read-only command flushes it without evaluating script in the page.
      this.wake ??= setInterval(() => {
        if (this.inner) void this.forward(this.inner, ++wireSequence, 'Page.getResourceTree', {}).catch(() => {});
      }, 300).unref();
      void this.forward(targetId, id, method, params)
        .catch(error => finish({ error: { code: -32000, message: String(error.message ?? error) } }));
    });
  }

  private forward(targetId: string, id: number, method: string, params: ProtocolObject) {
    return this.inspector.command(this.page, this.id, { id, method: 'Target.sendMessageToTarget', params: {
      targetId, message: JSON.stringify({ id, method, params }),
    } });
  }

  private async evaluate(expression: string) {
    const result = await this.rpc('Runtime.evaluate', { expression, returnByValue: true });
    if (result.wasThrown) throw new Error('WebKit could not evaluate a page helper.');
    return object(object(result.result).value);
  }

  async evaluatePicker<T>(source: string, args: JsonValue[], waitForPromise: boolean) {
    const expression = `(${source})(...${JSON.stringify(args)})`;
    const evaluated = await this.rpc('Runtime.evaluate', { expression, returnByValue: !waitForPromise });
    if (evaluated.wasThrown || evaluated.exceptionDetails) throw new Error('Safari could not evaluate the local file picker.');
    const result = object(evaluated.result);
    if (!waitForPromise) return result.value as T;
    const objectId = result.objectId;
    if (typeof objectId !== 'string' || (result.subtype !== 'promise' && result.className !== 'Promise'))
      throw new Error('Safari did not start reading the selected file.');
    try {
      const awaited = await this.rpc('Runtime.awaitPromise', { promiseObjectId: objectId, returnByValue: true });
      if (awaited.wasThrown || awaited.exceptionDetails) throw new Error('Safari could not read the selected file.');
      return object(awaited.result).value as T;
    } finally { void this.rpc('Runtime.releaseObject', { objectId }).catch(() => {}); }
  }

  private async screenshot(params: ProtocolObject) {
    if (params.format && params.format !== 'png') throw new Error('iOS Web Inspector screenshots use PNG.');
    const clip = params.clip ? object(params.clip) : await this.evaluate(
      '({x: scrollX, y: scrollY, width: innerWidth, height: innerHeight})');
    const rect = Object.fromEntries(['x', 'y', 'width', 'height'].map(key => [key, Math.trunc(Number(clip[key]))]));
    if (!Object.values(rect).every(Number.isFinite) || rect.width <= 0 || rect.height <= 0)
      throw new Error('The iPhone did not report a valid viewport.');
    const { dataURL } = await this.rpc('Page.snapshotRect', { ...rect, coordinateSystem: 'Page' });
    const data = typeof dataURL === 'string' ? /^data:image\/[^;,]+;base64,([\s\S]+)$/.exec(dataURL)?.[1] : undefined;
    if (!data) throw new Error('The iPhone did not return a screenshot.');
    return { data };
  }

  private async responseBody(params: ProtocolObject) {
    const result = await this.rpc('Network.getResponseBody', params);
    const request = typeof params.requestId === 'string' ? this.requests.get(params.requestId) : undefined;
    const url = object(request?.request).url;
    if (typeof result.body !== 'string' || typeof url !== 'string' || !URL.canParse(url)) return result;
    const query = new URL(url).searchParams;
    const callback = query.get('callback') ?? query.get('jsonp');
    if (!callback || !/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(callback)) return result;
    const body = (result.base64Encoded ? Buffer.from(result.body, 'base64').toString('utf8') : result.body).trim();
    const wrapper = body.replace(/^\/\*\*\/\s*/, '');
    if (!wrapper.startsWith(callback + '(')) return result;
    const parsed = parseJsonResponseText(wrapper);
    if (parsed === wrapper) return result;
    return { body: JSON.stringify(parsed), base64Encoded: false };
  }

  private async navigate(url: unknown) {
    if (typeof url !== 'string') throw new Error('Page.navigate needs a URL.');
    const currentUrl = typeof this.frame.url === 'string' ? this.frame.url : this.page.url;
    const destination = new URL(url, currentUrl || undefined);
    const commits = this.commits;
    let dispatchError: unknown;
    // A new document can replace the target before the JavaScript reply arrives.
    void this.rpc('Runtime.evaluate', { expression: `location.href = ${JSON.stringify(destination.href)}` })
      .catch(error => { dispatchError = error; });
    const deadline = Date.now() + 4000;
    while (!this.closed && this.commits === commits && Date.now() < deadline) await delay(40);
    if (this.commits !== commits) return { frameId: this.frame.id, loaderId: this.frame.loaderId };
    const current = await this.evaluate('({href:location.href})');
    if (current.href !== destination.href)
      throw new Error('Safari did not confirm the navigation. Check the current page before retrying.', { cause: dispatchError });
    return { frameId: this.frame.id };
  }

  private timezoneSource(zone: string, revision: number) {
    return `(${setSafariPageTimezone.toString()})(${JSON.stringify(this.timezoneKey)},${JSON.stringify(zone)},${revision})`;
  }

  private async applyTimezone(zone: string, revision: number) {
    const expression = this.timezoneSource(zone, revision);
    await this.rpc('Page.setBootstrapScript', zone ? { source: expression } : {});
    const contexts = this.contexts.size ? [...this.contexts] : [undefined];
    await Promise.all(contexts.map(async contextId => {
      const result = await this.rpc('Runtime.evaluate', { expression, returnByValue: true,
        ...(contextId !== undefined ? { contextId } : {}) });
      if (result.wasThrown || object(result.result).value !== true)
        throw new Error('Safari did not confirm a change to the page timezone.');
    }));
  }

  private async updateTimezone(zone: string) {
    try {
      await this.applyTimezone(zone, ++this.timezoneRevision);
      this.timezone = zone;
      this.timezoneKnown = true;
    } catch (error) {
      if (this.inspector.active && this.inner)
        await this.applyTimezone(this.timezone, ++this.timezoneRevision).catch(() => {});
      throw error;
    }
  }

  private setTimezone(zone: unknown) {
    if (typeof zone !== 'string' || this.closing || zone.length > 128)
      throw new PageActionPreconditionError('Supply an IANA timezone or an empty string to restore the device timezone.');
    const next = zone.trim();
    if (next) {
      if (!/^[a-zA-Z][a-zA-Z0-9_+/-]*$/.test(next))
        throw new PageActionPreconditionError('Supply an IANA timezone for Safari, such as Asia/Shanghai.');
      try { new Intl.DateTimeFormat('en-US', { timeZone: next }); }
      catch { throw new PageActionPreconditionError('Safari timezone must be a valid IANA identifier.'); }
    }
    const update = this.timezoneQueue.then(async () => {
      if (next !== this.timezone || !this.timezoneKnown) await this.updateTimezone(next);
      return {};
    });
    this.timezoneQueue = update.catch(() => {});
    return update;
  }

  async captureDownload(url: string | undefined, deadline: number, trigger: () => Promise<unknown>) {
    if (this.download) throw new PageActionPreconditionError('Another download capture is active on this Safari tab.');
    const capture = new SafariDownloadCapture(url, deadline, requestId => this.rpc('Network.getResponseBody', { requestId }));
    this.download = capture;
    try {
      if (!this.domains.has('Network.enable')) await this.invoke('Network.enable', {});
      if (Date.now() >= deadline) throw new PageActionPreconditionError('The Safari download deadline passed before clicking.');
      capture.start();
      const action = await trigger();
      checkSafariDownloadTrigger(action);
      try { return { file: await capture.result, action }; }
      catch (error) {
        if (error instanceof SafariDownloadHandoff || error instanceof SafariDownloadUnobserved) error.action = action;
        throw error;
      }
    } finally {
      capture.stop('Safari download capture ended.');
      this.download = undefined;
    }
  }

  private async enableFetch(patterns: FetchPattern[]) {
    for (const pattern of patterns) await this.rpc('Network.addInterception', { ...pattern });
    return this.rpc('Network.setInterceptionEnabled', { enabled: true });
  }

  private ruleHeaders(request: ProtocolObject, meta: ProtocolObject | undefined, headers = object(request.headers)) {
    if (typeof request.url !== 'string') return;
    const type = meta?.type;
    const resourceType = type === 'XHR' || type === 'Fetch' ? 'xmlhttprequest'
      : type === 'Document' && this.frame.id && meta?.frameId
        ? (meta.frameId === this.frame.id ? 'main_frame' : 'sub_frame') : undefined;
    if (!resourceType) return;
    const replacements = this.headerRules?.().apply(request.url, resourceType,
      Object.entries(headers).map(([name, value]) => ({ name, value: String(value) })));
    return replacements && headerRecord(replacements);
  }

  updateInterceptions(hostPatterns?: FetchPattern[]) {
    const operation = this.interceptionQueue.then(async () => {
      const previousHost = this.fetchPatterns;
      const nextHost = hostPatterns ?? previousHost;
      const combined = [...new Map([
        ...nextHost, ...(this.headerRules?.().size ? [rulePattern] : []),
      ].map(pattern => [JSON.stringify(pattern), pattern])).values()];
      const before = this.interceptions;
      this.fetchPatterns = nextHost;
      if (JSON.stringify(before) !== JSON.stringify(combined)) {
        this.interceptions = [];
        try {
          if (before.length) await this.disableFetch(before);
          if (combined.length) await this.enableFetch(combined);
          this.interceptions = combined;
        } catch (error) {
          this.fetchPatterns = previousHost;
          await this.disableFetch(combined).catch(() => {});
          if (before.length) {
            try { await this.enableFetch(before); this.interceptions = before; }
            catch { /* The page can disappear during a network update. */ }
          }
          throw error;
        }
      }
      return {};
    });
    this.interceptionQueue = operation.catch(() => {});
    return operation;
  }

  async attachHeaderRules() {
    if (this.headerRules?.().size) {
      if (!this.frame.id) await this.invoke('Page.getFrameTree', {});
      if (!this.domains.has('Network.enable')) {
        await this.invoke('Network.enable', {});
        return;
      }
    }
    await this.updateInterceptions();
  }

  async invoke(method: string, params: ProtocolObject): Promise<ProtocolObject> {
    if (this.domains.has(method)) return {};
    switch (method) {
      case 'Runtime.evaluate':
      case 'Runtime.callFunctionOn': {
        const { userGesture, throwOnSideEffect, ...webKit } = params;
        if (throwOnSideEffect) throw protocolError({ code: -32601, message: 'WebKit cannot guarantee side-effect-free evaluation.' });
        if (userGesture !== undefined) webKit.emulateUserGesture = userGesture === true;
        return this.rpc(method, webKit);
      }
      case 'Runtime.runIfWaitingForDebugger': return {};
      case 'Log.enable':
      case 'Log.disable': method = method === 'Log.enable' ? 'Console.enable' : 'Console.disable'; break;
      case 'Log.clear': return this.rpc('Console.clearMessages');
      case 'Page.getFrameTree': {
        const result = await this.rpc('Page.getResourceTree');
        const frame = object(object(result.frameTree).frame);
        if (frame.id) this.frame = frame;
        return result;
      }
      case 'Page.captureScreenshot': return this.screenshot(params);
      case 'Page.navigate': return this.navigate(params.url);
      case 'Network.getResponseBody': return this.responseBody(params);
      case 'Page.setLifecycleEventsEnabled': this.lifecycleEvents = params.enabled === true; return {};
      case 'Fetch.enable': {
        const input = Array.isArray(params.patterns) && params.patterns.length ? params.patterns : [{}];
        const patterns = input.map(value => {
          const pattern = object(value);
          const glob = typeof pattern.urlPattern === 'string' ? pattern.urlPattern : '*';
          const url = '^' + glob.split('*').map(part => part.replace(/[|\\{}()[\]^$+?.]/g, '\\$&')).join('.*') + '$';
          return { url, stage: pattern.requestStage === 'Response' ? 'response' : 'request', isRegex: true } satisfies FetchPattern;
        });
        return this.updateInterceptions(patterns);
      }
      case 'Fetch.disable': return this.updateInterceptions([]);
      case 'Fetch.continueResponse': return this.rpc('Network.interceptContinue', { requestId: params.requestId, stage: 'response' });
      case 'Fetch.continueRequest': {
        const { requestId, url, method, postData, headers } = params;
        const meta = typeof requestId === 'string' ? this.requests.get(requestId) : undefined;
        const replacement = this.ruleHeaders(object(meta?.request), meta, headers === undefined ? undefined : headerRecord(headers));
        if (url === undefined && method === undefined && postData === undefined && headers === undefined && !replacement)
          return this.rpc('Network.interceptContinue', { requestId, stage: 'request' });
        return this.rpc('Network.interceptWithRequest', { requestId, url, method, postData,
          headers: replacement ?? (headers === undefined ? undefined : headerRecord(headers)) });
      }
      case 'Fetch.failRequest': return this.rpc('Network.interceptRequestWithError', { requestId: params.requestId, errorType: 'General' });
      case 'Fetch.fulfillRequest': {
        const headers = headerRecord(params.responseHeaders);
        const mimeType = Object.entries(headers).find(([name]) => name.toLowerCase() === 'content-type')?.[1];
        return this.rpc('Network.interceptRequestWithResponse', { requestId: params.requestId, content: params.body ?? '',
          base64Encoded: true, status: params.responseCode, statusText: params.responsePhrase ?? '',
          mimeType: mimeType?.split(';', 1)[0] ?? 'text/plain', headers });
      }
      case 'Network.setCacheDisabled': return this.rpc('Network.setResourceCachingDisabled', { disabled: params.cacheDisabled });
      case 'Emulation.setTimezoneOverride': return this.setTimezone(params.timezoneId);
      case 'Emulation.setFocusEmulationEnabled':
      case 'Page.bringToFront':
        throw protocolError({ code: -32601, message: `${method} is unavailable through iOS Web Inspector.` });
    }
    const result = await this.rpc(method, params);
    if (['Page.enable', 'Runtime.enable', 'Network.enable', 'Console.enable', 'DOM.enable'].includes(method)) this.domains.add(method);
    if (method === 'Network.enable' && this.headerRules?.().size) {
      if (!this.frame.id) await this.invoke('Page.getFrameTree', {});
      await this.updateInterceptions();
    }
    if (method.endsWith('.disable')) this.domains.delete(method.replace(/disable$/, 'enable'));
    return result;
  }

  private async disableFetch(patterns: FetchPattern[]) {
    const result = await this.rpc('Network.setInterceptionEnabled', { enabled: false });
    for (const pattern of patterns) await this.rpc('Network.removeInterception', { ...pattern }).catch(() => {});
    return result;
  }
}

function headerRecord(value: unknown) {
  return Object.fromEntries((Array.isArray(value) ? value : []).flatMap(header => {
    const { name, value } = object(header);
    return typeof name === 'string' && typeof value === 'string' ? [[name, value]] : [];
  }));
}

function bridgeConnection(socket: WebSocket, inspector: WebInspector, owned: Map<string, PageSession>, headerRules: () => HeaderRuleSet) {
  type Attachment = { session: PageSession; ready: Promise<void>; ids: Set<string> };
  const sessions = new Map<string, Attachment>();
  const attachments = new Map<string, Attachment>();
  const visible = new Map<string, string>();
  let discover = false;
  let closed = false;
  const send = (message: Message) => { if (!closed && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message)); };
  const detach = async (id: string) => {
    const attachment = sessions.get(id);
    if (!attachment) return;
    const { session, ids } = attachment;
    sessions.delete(id);
    ids.delete(id);
    send({ method: 'Target.detachedFromTarget', params: { sessionId: id, targetId: session.page.id } });
    if (ids.size) return;
    try { await session.close(); }
    finally {
      attachments.delete(session.id);
      if (owned.get(session.page.id) === session) owned.delete(session.page.id);
    }
  };
  const change = () => {
    const pages = new Map(inspector.pages.filter(page => !isSafariPickerUrl(page.url)).map(page => [page.id, page]));
    for (const [id, { session }] of sessions) if (!pages.has(session.page.id)) void detach(id);
    if (!discover) return;
    for (const id of visible.keys()) if (!pages.has(id)) {
      visible.delete(id);
      send({ method: 'Target.targetDestroyed', params: { targetId: id } });
    }
    for (const page of pages.values()) {
      const info = targetInfo(page, owned.has(page.id));
      const key = JSON.stringify(info);
      const previous = visible.get(page.id);
      if (key !== previous) {
        visible.set(page.id, key);
        send({ method: previous === undefined ? 'Target.targetCreated' : 'Target.targetInfoChanged', params: { targetInfo: info } });
      }
    }
  };
  const receive = (sessionId: string, message: Message) => {
    try { attachments.get(sessionId)?.session.receive(message); }
    catch { socket.terminate(); }
  };
  const invoke = async (message: Message): Promise<ProtocolObject> => {
    const { method, params = {}, sessionId } = message;
    if (!method) throw protocolError({ code: -32600, message: 'Missing CDP method.' });
    if (sessionId) {
      const session = sessions.get(sessionId)?.session;
      if (!session) throw new Error('The Web Inspector page session is closed.');
      return session.invoke(method, params);
    }
    switch (method) {
      case 'Browser.getVersion': return version();
      case 'Target.getBrowserContexts': return { browserContextIds: [] };
      case 'Target.setDiscoverTargets':
        discover = params.discover === true;
        if (discover) change();
        else visible.clear();
        return {};
      case 'Target.getTargets':
        await inspector.refresh();
        return { targetInfos: inspector.pages.filter(page => !isSafariPickerUrl(page.url)).map(page => targetInfo(page, owned.has(page.id))) };
      case 'Target.getTargetInfo':
      case 'Target.attachToTarget': {
        const page = inspector.pages.find(page => page.id === params.targetId && !isSafariPickerUrl(page.url));
        if (!page) throw new Error('The iPhone Web Inspector page no longer exists.');
        if (method === 'Target.getTargetInfo') return { targetInfo: targetInfo(page, owned.has(page.id)) };
        const existing = owned.get(page.id);
        let attachment = existing && attachments.get(existing.id);
        if (existing && !attachment?.ids.size) throw new Error('The Web Inspector page is already attached.');
        if (!attachment) {
          const session = new PageSession(page, inspector, event => {
            for (const id of attachments.get(session.id)?.ids ?? []) send({ ...event, sessionId: id });
          }, headerRules);
          attachment = { session, ready: session.open(), ids: new Set() };
          owned.set(page.id, session);
          attachments.set(session.id, attachment);
        }
        // Frame evaluation opens a temporary CDP session on the same tab. WebKit
        // permits one physical debugger per page, so reuse it on this connection.
        const id = existing ? randomUUID().toUpperCase() : attachment.session.id;
        attachment.ids.add(id);
        sessions.set(id, attachment);
        try {
          await attachment.ready;
          if (closed || !sessions.has(id)) throw new Error('The debugger disconnected before attaching.');
          send({ method: 'Target.attachedToTarget', params: { sessionId: id,
            targetInfo: targetInfo(page, true), waitingForDebugger: false } });
          return { sessionId: id };
        } catch (error) { await detach(id); throw error; }
      }
      case 'Target.detachFromTarget': {
        if (typeof params.sessionId === 'string') await detach(params.sessionId);
        return {};
      }
      default: throw protocolError({ code: -32601, message: `${method} is unavailable through iOS Web Inspector.` });
    }
  };
  inspector.events.on('change', change);
  inspector.events.on('message', receive);
  const close = () => {
    if (closed) return;
    closed = true;
    inspector.events.off('change', change);
    void Promise.allSettled([...sessions.keys()].map(detach)).finally(() => inspector.events.off('message', receive));
  };
  socket.once('close', close);
  socket.on('error', close);
  socket.on('message', async data => {
    let message: Message;
    try { message = JSON.parse(data.toString()) as Message; }
    catch { socket.close(1007); return; }
    if (!message || typeof message !== 'object' || !Number.isSafeInteger(message.id)) return;
    const { id, sessionId } = message;
    try { send({ id, sessionId, result: await invoke(message) }); }
    catch (error) {
      const { code, message } = error as { code?: number; message?: string };
      send({ id, sessionId, error: { code: typeof code === 'number' ? code : -32000, message: message ?? String(error) } });
    }
  });
}

export async function serveWebInspector(inspector: WebInspector) {
  const path = `/devtools/browser/${randomUUID()}`;
  const owned = new Map<string, PageSession>();
  const pickerSessions = new Set<() => Promise<void>>();
  let ruleSet = new HeaderRuleSet();
  let ruleQueue: Promise<unknown> = Promise.resolve();
  const updateRules = <T>(run: () => Promise<T>) => {
    const result = ruleQueue.then(run);
    ruleQueue = result.catch(() => {});
    return result;
  };
  const debugPages = () => [...owned.values()].filter(session => !isSafariPickerUrl(session.page.url));
  const headerRules: SafariHeaderRuleControl = {
    list: () => ruleSet.list(),
    set(data, targetId, deadline) {
      return updateRules(async () => {
        const pages = debugPages();
        if (data.enabled === false) {
          const result = ruleSet.remove(data.ruleId, 'Safari set_rule');
          if (result.affectedCount && !ruleSet.size) await Promise.allSettled(pages.map(page => page.attachHeaderRules()));
          return result;
        }
        const page = targetId ? owned.get(targetId) : pages.at(-1);
        if (!page || !pages.includes(page))
          throw new PageActionPreconditionError('Open an inspectable Safari tab or supply its tabId to set a request header rule.');
        if (deadline !== undefined && deadline <= Date.now())
          throw new PageActionPreconditionError('The Safari header rule deadline passed before installing the rule.');
        const result = ruleSet.add(data, 'Safari set_rule');
        try {
          await page.attachHeaderRules();
          if (deadline !== undefined && deadline <= Date.now())
            throw new PageActionPreconditionError('The Safari header rule installation exceeded its deadline.');
        } catch (error) {
          ruleSet.remove(result.ruleId);
          await page.attachHeaderRules().catch(() => {});
          throw error;
        }
        // Installed rules also apply when any other debugger page becomes active.
        void Promise.allSettled(pages.filter(candidate => candidate !== page).map(candidate => candidate.attachHeaderRules()));
        return result;
      });
    },
    clear: () => updateRules(async () => {
      if (!ruleSet.size) return;
      ruleSet = new HeaderRuleSet();
      await Promise.allSettled(debugPages().map(page => page.attachHeaderRules()));
    }),
  };
  let port = 0;
  const localHost = () => `127.0.0.1:${port}`;
  const endpoint = () => `ws://${localHost()}${path}`;
  const server = createServer((request, response) => {
    if (request.method !== 'GET' || request.headers.host !== localHost() || request.headers.origin) {
      response.writeHead(403).end(); return;
    }
    if (!inspector.active) { response.writeHead(503).end(); return; }
    if (request.url === '/json/version') {
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ...version(), webSocketDebuggerUrl: endpoint() }));
    } else if (request.url === '/api/targets') {
      const targets = inspector.pages.map(({ id, url, title, bundle, name }) => ({ id, url, title, application: { bundle, name } }));
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ targets }));
    } else response.writeHead(404).end();
  });
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });
  server.on('upgrade', (request, socket, head) => {
    if (!inspector.active || request.url !== path || request.headers.host !== localHost() || request.headers.origin) { socket.destroy(); return; }
    sockets.handleUpgrade(request, socket, head, front => bridgeConnection(front, inspector, owned, () => ruleSet));
  });
  inspector.events.once('closed', () => { for (const socket of sockets.clients) socket.terminate(); });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('The Safari debugger could not bind to loopback.');
  port = address.port;
  const captureDownload: SafariCaptureDownload = (targetId, url, deadline, trigger) => {
    const session = owned.get(targetId);
    if (!session) throw new PageActionPreconditionError('The Safari page is no longer attached. Run tab_list again.');
    return session.captureDownload(url, deadline, trigger);
  };
  const openPickerPage: OpenSafariPickerSession = async (targetId, url, deadline) => {
    const find = () => inspector.pages.find(page => page.id === targetId && page.url === url &&
      page.bundle === 'com.apple.mobilesafari');
    const page = find();
    if (!isSafariPickerUrl(url) || !page || owned.has(page.id) || deadline <= Date.now())
      throw new PageActionPreconditionError('The isolated Safari picker page is no longer available.');
    const session = new PageSession(page, inspector, () => {});
    owned.set(page.id, session);
    const receive = (sessionId: string, message: Message) => {
      if (sessionId === session.id) session.receive(message);
    };
    const detach = async () => {
      try { await session.close(); }
      finally {
        inspector.events.off('message', receive);
        inspector.events.off('closed', disconnect);
        pickerSessions.delete(detach);
        if (owned.get(page.id) === session) owned.delete(page.id);
      }
    };
    const disconnect = () => { void detach(); };
    inspector.events.on('message', receive);
    inspector.events.once('closed', disconnect);
    pickerSessions.add(detach);
    try { await session.open(); }
    catch (error) { await detach(); throw error; }

    return {
      async evaluate<T>(source: string, args: JsonValue[], waitForPromise = false) {
        if (!find() || Date.now() >= deadline)
          throw new PageActionPreconditionError('The isolated Safari picker page changed or expired.');
        return session.evaluatePicker<T>(source, args, waitForPromise);
      },
      async close() {
        try {
          if (inspector.active && find())
            await session.evaluatePicker('(url) => { if (location.href === url) window.close(); }', [url], false);
        } catch { /* The temporary tab may already have closed. */ }
        finally { await detach(); }
      },
    };
  };
  return { port, endpoint: endpoint(), captureDownload, openPickerPage, headerRules, async dispose() {
    await Promise.allSettled([...pickerSessions].map(close => close()));
    await Promise.all([...owned.values()].map(session => session.close()));
    for (const socket of sockets.clients) socket.terminate();
    sockets.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  } };
}

export async function openIosWebCdp(phone: Phone, signal: AbortSignal) {
  // On a cold Simulator the socket can be present before Safari's inspection service has started.
  const simulator = phone.connection === 'simulator';
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(simulator ? 35_000 : 9000)]);
  const inspector = await WebInspector.open(phone, deadline);
  const assertion = new AbortController();
  inspector.events.once('closed', () => assertion.abort());
  try {
    const cdp = await serveWebInspector(inspector);
    if (!simulator) void holdIosInspectorAwake(phone, assertion.signal);
    return { ...cdp, launchSafari: async (signal: AbortSignal) => {
      if (simulator) await simctl(['launch', phone.id, safariBundle], signal);
      else await inspector.launchSafari(AbortSignal.any([signal, AbortSignal.timeout(8000)]));
    }, async dispose() {
      assertion.abort();
      try { await cdp.dispose(); }
      finally { inspector.close(); }
    } };
  } catch (error) { inspector.close(); throw error; }
}
