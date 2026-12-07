import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket, WebSocketServer } from 'ws';
import { parseJsonResponseText } from '@mearl/browser-core';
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
let wireSequence = Math.floor(Math.random() * 1_000_000_000);

class PageSession {
  readonly id = randomUUID().toUpperCase();
  private inner?: string;
  private closed = false;
  private release?: Promise<void>;
  private readonly pending = new Map<number, Pending>();
  private wake?: NodeJS.Timeout;
  private readonly domains = new Set<string>();
  private readonly requests = new Map<string, ProtocolObject>();
  private fetchPatterns: FetchPattern[] = [];
  private frame: ProtocolObject = {};
  private commits = 0;
  private lifecycleEvents = false;

  constructor(readonly page: InspectorPage, private readonly inspector: WebInspector,
    private readonly emit: (message: Message) => void) {}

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
    this.closed = true;
    this.cancel();
    this.release = this.inspector.active ? this.inspector.detach(this.page, this.id).catch(() => {}) : Promise.resolve();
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
        if (!this.inner && (!info.type || info.type === 'page') && info.isProvisional !== true && typeof info.targetId === 'string')
          this.inner = info.targetId;
        return;
      }
      case 'Target.didCommitProvisionalTarget': {
        if (typeof params.newTargetId !== 'string') return;
        const previous = this.inner;
        this.inner = params.newTargetId;
        if (previous) this.cancel(previous);
        this.sendEvent('Runtime.executionContextsCleared');
        this.requests.clear();
        for (const domain of this.domains) void this.rpc(domain).catch(() => {});
        if (this.fetchPatterns.length) void this.enableFetch(this.fetchPatterns).catch(() => {});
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
    if (method === 'Runtime.executionContextCreated') {
      const context = object(params.context);
      if (context.type && context.type !== 'normal') return;
      params.context = { origin: '', ...context, auxData: { isDefault: true, type: 'default', frameId: context.frameId } };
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
      this.sendEvent('Fetch.requestPaused', { requestId: id, networkId: id, frameId: meta?.frameId ?? this.frame.id,
        resourceType: meta?.type ?? 'Other', request: params.request ?? meta?.request ?? { url: response.url, method: 'GET', headers: {} },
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

  private async enableFetch(patterns: FetchPattern[]) {
    for (const pattern of patterns) await this.rpc('Network.addInterception', { ...pattern });
    return this.rpc('Network.setInterceptionEnabled', { enabled: true });
  }

  async invoke(method: string, params: ProtocolObject): Promise<ProtocolObject> {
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
        if (this.fetchPatterns.length) await this.disableFetch();
        try {
          const result = await this.enableFetch(patterns);
          this.fetchPatterns = patterns;
          return result;
        } catch (error) {
          await this.disableFetch(patterns).catch(() => {});
          throw error;
        }
      }
      case 'Fetch.disable': return this.disableFetch();
      case 'Fetch.continueResponse': return this.rpc('Network.interceptContinue', { requestId: params.requestId, stage: 'response' });
      case 'Fetch.continueRequest': {
        const { requestId, url, method, postData, headers } = params;
        if (url === undefined && method === undefined && postData === undefined && headers === undefined)
          return this.rpc('Network.interceptContinue', { requestId, stage: 'request' });
        return this.rpc('Network.interceptWithRequest', { requestId, url, method, postData, headers: headers === undefined ? undefined : headerRecord(headers) });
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
      case 'Emulation.setFocusEmulationEnabled':
      case 'Page.bringToFront':
        throw protocolError({ code: -32601, message: `${method} is unavailable through iOS Web Inspector.` });
    }
    const result = await this.rpc(method, params);
    if (['Page.enable', 'Runtime.enable', 'Network.enable', 'Console.enable', 'DOM.enable'].includes(method)) this.domains.add(method);
    if (method.endsWith('.disable')) this.domains.delete(method.replace(/disable$/, 'enable'));
    return result;
  }

  private async disableFetch(patterns = this.fetchPatterns) {
    this.fetchPatterns = [];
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

function bridgeConnection(socket: WebSocket, inspector: WebInspector, owned: Map<string, PageSession>) {
  const sessions = new Map<string, PageSession>();
  const visible = new Map<string, string>();
  let discover = false;
  let closed = false;
  const send = (message: Message) => { if (!closed && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message)); };
  const detach = async (session: PageSession) => {
    sessions.delete(session.id);
    try { await session.close(); }
    finally { if (owned.get(session.page.id) === session) owned.delete(session.page.id); }
    send({ method: 'Target.detachedFromTarget', params: { sessionId: session.id, targetId: session.page.id } });
  };
  const change = () => {
    const pages = new Map(inspector.pages.map(page => [page.id, page]));
    for (const session of sessions.values()) if (!pages.has(session.page.id)) void detach(session);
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
    try { sessions.get(sessionId)?.receive(message); }
    catch { socket.terminate(); }
  };
  const invoke = async (message: Message): Promise<ProtocolObject> => {
    const { method, params = {}, sessionId } = message;
    if (!method) throw protocolError({ code: -32600, message: 'Missing CDP method.' });
    if (sessionId) {
      const session = sessions.get(sessionId);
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
        return { targetInfos: inspector.pages.map(page => targetInfo(page, owned.has(page.id))) };
      case 'Target.getTargetInfo':
      case 'Target.attachToTarget': {
        const page = inspector.pages.find(page => page.id === params.targetId);
        if (!page) throw new Error('The iPhone Web Inspector page no longer exists.');
        if (method === 'Target.getTargetInfo') return { targetInfo: targetInfo(page, owned.has(page.id)) };
        if (owned.has(page.id)) throw new Error('The Web Inspector page is already attached.');
        const session = new PageSession(page, inspector, send);
        owned.set(page.id, session);
        sessions.set(session.id, session);
        try {
          await session.open();
          if (closed) throw new Error('The debugger disconnected before attaching.');
          send({ method: 'Target.attachedToTarget', params: { sessionId: session.id,
            targetInfo: targetInfo(page, true), waitingForDebugger: false } });
          return { sessionId: session.id };
        } catch (error) { await detach(session); throw error; }
      }
      case 'Target.detachFromTarget': {
        const session = typeof params.sessionId === 'string' ? sessions.get(params.sessionId) : undefined;
        if (session) await detach(session);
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
    inspector.events.off('message', receive);
    for (const session of sessions.values()) void detach(session);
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
    sockets.handleUpgrade(request, socket, head, front => bridgeConnection(front, inspector, owned));
  });
  inspector.events.once('closed', () => { for (const socket of sockets.clients) socket.terminate(); });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('The Safari debugger could not bind to loopback.');
  port = address.port;
  return { port, endpoint: endpoint(), async dispose() {
    await Promise.all([...owned.values()].map(session => session.close()));
    for (const socket of sockets.clients) socket.terminate();
    sockets.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  } };
}

export async function openIosWebCdp(phone: Phone, signal: AbortSignal) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(9000)]);
  const inspector = await WebInspector.open(phone, deadline);
  const assertion = new AbortController();
  inspector.events.once('closed', () => assertion.abort());
  try {
    const cdp = await serveWebInspector(inspector);
    void holdIosInspectorAwake(phone, assertion.signal);
    return { ...cdp, launchSafari: (signal: AbortSignal) => inspector.launchSafari(AbortSignal.any([signal, AbortSignal.timeout(8000)])), async dispose() {
      assertion.abort();
      try { await cdp.dispose(); }
      finally { inspector.close(); }
    } };
  } catch (error) { inspector.close(); throw error; }
}
