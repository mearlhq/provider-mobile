import { once } from 'node:events';
import { createServer } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { describe, expect, it } from 'vitest';
import { openAndroidWebViewBridge } from '../android-webview-bridge.js';
import { discoverAndroidWebViews } from '../android-webviews.js';
import { openSafariBridge } from '../safari-bridge.js';

async function send(socket: WebSocket, request: Record<string, unknown>) {
  return new Promise<Record<string, any>>((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off('message', read);
      reject(new Error('CDP test command timed out'));
    }, 1_500);
    const read = (data: Buffer) => {
      const message = JSON.parse(data.toString());
      if (message.id !== request.id) return;
      clearTimeout(timer);
      socket.off('message', read);
      resolve(message);
    };
    socket.on('message', read);
    socket.send(JSON.stringify(request));
  });
}

describe('mobile compatibility bridges', () => {
  it('converts Safari cookies inside the selected page session and enables gestures only for provider-marked commands', async () => {
    const upstream = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await once(upstream, 'listening');
    const upstreamPort = (upstream.address() as { port: number }).port;
    upstream.on('connection', socket => socket.on('message', data => {
      const message = JSON.parse(data.toString());
      let result = message.params;
      if (message.method === 'Page.getCookies') {
        result = { cookies: [
          { name: 'test', value: 'value', domain: 'example.com', path: '/', expires: 1_800_000_000_000 },
          { name: 'unrelated', value: 'hidden', domain: 'example.org', path: '/' },
        ] };
      }
      if (message.method === 'Target.attachToTarget') result = { sessionId: 'page' };
      if (message.method === 'Runtime.evaluate' && message.params.expression === 'Promise.resolve(42)') {
        expect(message.params.returnByValue).toBe(false);
        result = { result: { objectId: 'promise42', className: 'Promise' } };
      }
      if (message.method === 'Runtime.awaitPromise') {
        expect(message.params.promiseObjectId).toBe('promise42');
        result = { result: { type: 'number', value: 42 } };
      }
      if (message.method === 'Fetch.enable') socket.send(JSON.stringify({
        sessionId: message.sessionId, method: 'Fetch.requestPaused',
        params: { requestId: 'response1', responseStatusCode: 200 },
      }));
      socket.send(JSON.stringify({ id: message.id, sessionId: message.sessionId, result }));
    }));
    const bridge = await openSafariBridge(`ws://127.0.0.1:${upstreamPort}`, upstreamPort);
    const socket = new WebSocket(bridge.endpoint);
    try {
      await once(socket, 'open');
      await send(socket, { id: 1, method: 'Target.attachToTarget', params: { targetId: 'preview' } });
      const identity = await send(socket, { id: 2, sessionId: 'page', method: 'Runtime.evaluate',
        params: { expression: bridge.identifyExpression } });
      expect(identity.result.result.value).toBe('preview');
      const [cookies, ordinary, gesture, write] = await Promise.all([
        send(socket, { id: 3, sessionId: 'page', method: 'Network.getCookies', params: { urls: ['https://example.com/'] } }),
        send(socket, { id: 4, sessionId: 'page', method: 'Runtime.evaluate', params: { expression: '1' } }),
        send(socket, { id: 5, sessionId: 'page', method: 'Runtime.evaluate', params: { expression: bridge.gestureExpression('window.open("/")') } }),
        send(socket, { id: 6, sessionId: 'page', method: 'Network.setCookie',
          params: { name: 'test', value: 'safe', expires: 1_800_000_000, url: 'https://example.com/' } }),
      ]);
      expect(cookies.result.cookies).toMatchObject([{ name: 'test', expires: 1_800_000_000 }]);
      expect(ordinary.result).toEqual({ expression: '1' });
      expect(gesture.result).toEqual({ expression: 'window.open("/")', userGesture: true });
      expect(write.result).toMatchObject({
        success: true, cookie: { domain: 'example.com', expires: 1_800_000_000_000, sameSite: 'Lax' },
      });
      await expect(send(socket, { id: 7, sessionId: 'page', method: 'Runtime.evaluate',
        params: { expression: 'Promise.resolve(42)', awaitPromise: true, returnByValue: true } }))
        .resolves.toMatchObject({ result: { result: { value: 42 } } });
      await send(socket, { id: 8, sessionId: 'page', method: 'Fetch.enable', params: {} });
      await expect(send(socket, { id: 9, sessionId: 'page', method: 'Fetch.fulfillRequest', params: {
        requestId: 'response1', body: 'dGVzdA==', responseCode: 200,
        responseHeaders: [{ name: 'Content-Type', value: 'text/plain; charset=UTF-8' }],
      } })).resolves.toMatchObject({ result: { content: 'dGVzdA==', base64Encoded: true, mimeType: 'text/plain' } });
    } finally {
      socket.terminate();
      await bridge.dispose();
      for (const client of upstream.clients) client.terminate();
      await new Promise<void>(resolve => upstream.close(() => resolve()));
    }
  });

  it('discovers only Android App WebView sockets and resolves their process identities', async () => {
    const phone = { id: 'test', name: 'Android', status: 'ready', connection: 'usb' } as const;
    const views = await discoverAndroidWebViews(phone, async (_command, args) =>
      args.includes('cat')
        ? '00 00 @chrome_devtools_remote\n00 00 @webview_devtools_remote_125\n00 00 @webview_devtools_remote_126\n'
        : 'PID NAME\n125 com.example.app:renderer\n');
    expect(views).toEqual([
      { socket: 'webview_devtools_remote_125', process: 'com.example.app:renderer', packageId: 'com.example.app' },
      { socket: 'webview_devtools_remote_126', process: 'PID 126' },
    ]);
  });

  it('lists and attaches an Android WebView whose endpoint publishes only page sockets', async () => {
    let upstreamPort = 0;
    const upstream = createServer((_request, response) => response.end(JSON.stringify([{
      type: 'page', id: 'preview', url: 'https://example.com/', title: 'test',
      webSocketDebuggerUrl: `ws://127.0.0.1:${upstreamPort}/devtools/page/preview`,
    }])));
    const upstreamSockets = new WebSocketServer({ server: upstream });
    upstreamSockets.on('connection', socket => socket.on('message', data => {
      const message = JSON.parse(data.toString());
      socket.send(JSON.stringify({ id: message.id, result: { expression: message.params.expression } }));
    }));
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    upstreamPort = (upstream.address() as { port: number }).port;
    const bridge = await openAndroidWebViewBridge(upstreamPort);
    const socket = new WebSocket(bridge.endpoint);
    try {
      await once(socket, 'open');
      const tabs = await send(socket, { id: 1, method: 'Target.getTargets' });
      expect(tabs.result.targetInfos).toMatchObject([{ targetId: 'preview', type: 'page' }]);
      const attached = await send(socket, { id: 2, method: 'Target.attachToTarget', params: { targetId: 'preview', flatten: true } });
      const sessionId = attached.result.sessionId;
      await expect(send(socket, { id: 3, sessionId, method: 'Runtime.evaluate', params: { expression: 'document.title' } }))
        .resolves.toMatchObject({ sessionId, result: { expression: 'document.title' } });
    } finally {
      socket.terminate();
      await bridge.dispose();
      for (const client of upstreamSockets.clients) client.terminate();
      upstreamSockets.close();
      await new Promise<void>(resolve => upstream.close(() => resolve()));
    }
  });
});
