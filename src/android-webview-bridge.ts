import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { WebSocket, WebSocketServer } from 'ws';

interface WebViewPage {
  id: string;
  type: string;
  title: string;
  url: string;
  webSocketDebuggerUrl: string;
}

interface Command {
  id: number;
  method: string;
  sessionId?: string;
  params?: Record<string, unknown>;
}

export async function readAndroidWebViewPages(port: number): Promise<WebViewPage[]> {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`, {
    redirect: 'error', signal: AbortSignal.timeout(1_500),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('Android WebView target listing is unavailable.');
  }
  const pages: WebViewPage[] = await response.json();
  if (!Array.isArray(pages)) throw new Error('Invalid Android WebView target listing.');
  return pages.filter(page => typeof page?.id === 'string' && page.type === 'page' &&
    typeof page.webSocketDebuggerUrl === 'string' && typeof page.url === 'string');
}

function connectBrowser(front: WebSocket, port: number) {
  const sessions = new Map<string, { targetId: string; socket: WebSocket }>();
  const children = new Map<string, string>();
  let targets = new Map<string, WebViewPage>();
  let refreshing: Promise<WebViewPage[]> | undefined;
  let discovering = false;
  const send = (message: Record<string, unknown>) => {
    if (front.readyState === WebSocket.OPEN) front.send(JSON.stringify(message));
  };
  const info = (page: WebViewPage) => ({
    targetId: page.id, url: page.url, title: page.title ?? '', type: 'page',
    attached: [...sessions.values()].some(session => session.targetId === page.id), canAccessOpener: false,
  });
  const refresh = () => refreshing ??= readAndroidWebViewPages(port).then(pages => {
    const next = new Map(pages.map(page => [page.id, page]));
    if (discovering) {
      for (const targetId of targets.keys()) {
        if (!next.has(targetId)) send({ method: 'Target.targetDestroyed', params: { targetId } });
      }
      for (const page of next.values()) {
        const previous = targets.get(page.id);
        if (!previous || previous.url !== page.url || previous.title !== page.title) {
          send({ method: previous ? 'Target.targetInfoChanged' : 'Target.targetCreated', params: { targetInfo: info(page) } });
        }
      }
    }
    targets = next;
    return pages;
  }).finally(() => { refreshing = undefined; });
  const timer = setInterval(() => { if (discovering) void refresh().catch(() => {}); }, 800);
  timer.unref();
  front.once('close', () => {
    clearInterval(timer);
    for (const { socket } of sessions.values()) socket.terminate();
    sessions.clear();
  });
  front.on('error', () => front.terminate());

  async function attach(targetId: unknown) {
    if (typeof targetId !== 'string') throw new Error('Invalid Android WebView target');
    const pages = await refresh();
    const page = pages.find(candidate => candidate.id === targetId);
    if (!page) throw new Error('Android WebView target was closed.');
    const url = new URL(page.webSocketDebuggerUrl);
    if (url.protocol !== 'ws:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
        url.port !== String(port) || !url.pathname.startsWith('/devtools/page/') || url.username || url.password)
      throw new Error('Android WebView did not return a local page endpoint.');
    url.hostname = '127.0.0.1';
    const socket = new WebSocket(url, { handshakeTimeout: 3_000 });
    const sessionId = randomUUID();
    sessions.set(sessionId, { socket, targetId });
    socket.on('message', bytes => {
      try {
        const message = JSON.parse(bytes.toString());
        const nested = message.params?.sessionId;
        if (typeof nested === 'string' && message.method === 'Target.attachedToTarget') children.set(nested, sessionId);
        if (typeof nested === 'string' && message.method === 'Target.detachedFromTarget') children.delete(nested);
        send({ ...message, sessionId: message.sessionId ?? sessionId });
      } catch { socket.terminate(); }
    });
    socket.once('close', () => {
      sessions.delete(sessionId);
      for (const [child, parent] of children) if (parent === sessionId) children.delete(child);
      send({ method: 'Target.detachedFromTarget', params: { sessionId, targetId } });
    });
    socket.on('error', () => socket.terminate());
    await once(socket, 'open');
    send({ method: 'Target.attachedToTarget', params: { sessionId, targetInfo: info(page), waitingForDebugger: false } });
    return { sessionId };
  }

  front.on('message', async bytes => {
    let command: Command;
    try { command = JSON.parse(bytes.toString()); }
    catch { front.terminate(); return; }
    const { id, method, sessionId, params } = command;
    try {
      if (sessionId) {
        const parent = children.get(sessionId);
        const current = sessions.get(parent ?? sessionId);
        if (current?.socket.readyState !== WebSocket.OPEN) throw new Error('Android WebView session is closed.');
        current.socket.send(JSON.stringify({ id, method, params, ...(parent ? { sessionId } : {}) }));
        return;
      }
      let result: Record<string, unknown>;
      switch (method) {
        case 'Target.getTargets':
          result = { targetInfos: (await refresh()).map(info) };
          break;
        case 'Target.setDiscoverTargets':
          if (!discovering && params?.discover === true) targets.clear();
          discovering = params?.discover === true;
          if (discovering) await refresh();
          result = {};
          break;
        case 'Target.setAutoAttach':
          result = {};
          break;
        case 'Target.attachToTarget':
          result = await attach(params?.targetId);
          break;
        case 'Target.detachFromTarget':
          if (typeof params?.sessionId === 'string') sessions.get(params.sessionId)?.socket.close();
          result = {};
          break;
        default:
          send({ id, error: { code: -32601, message: `${method} is not available on this Android App WebView.` } });
          return;
      }
      send({ id, result });
    } catch (error) {
      send({ id, sessionId, error: { code: -32000, message: (error as Error).message } });
    }
  });
}

/** Adapt WebViews that expose per-page sockets but no browser-level debugger socket. */
export async function openAndroidWebViewBridge(port: number) {
  await readAndroidWebViewPages(port);
  const path = `/devtools/browser/${randomUUID()}`;
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, path });
  server.on('connection', socket => connectBrowser(socket, port));
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Android WebView bridge could not bind to TCP.');
  return {
    endpoint: `ws://127.0.0.1:${address.port}${path}`,
    async dispose() {
      for (const socket of server.clients) socket.terminate();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}
