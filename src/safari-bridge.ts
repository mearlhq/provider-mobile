import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { filterCookiesForUrl, type CookieCandidate } from '@mearl/browser-core';

export interface SafariTarget {
  id: string;
  url: string;
  title: string;
  application?: { bundle?: string; name?: string };
}

type Message = {
  id?: number;
  sessionId?: string;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: unknown;
};

function convertCookieToWebKit(params: Record<string, unknown>) {
  const { url, expires, sameSite, partitionKey, ...cookie } = params;
  const expiration = typeof expires === 'number' && expires >= 0 ? expires * 1000 : 0;
  return {
    cookie: {
      name: cookie.name,
      value: cookie.value,
      domain: cookie.domain ?? (typeof url === 'string' ? new URL(url).hostname : undefined),
      path: cookie.path ?? '/',
      expires: expiration,
      session: expiration === 0,
      secure: cookie.secure === true,
      httpOnly: cookie.httpOnly === true,
      sameSite: sameSite ?? 'Lax',
    },
    ...(partitionKey ? { shouldPartition: true } : {}),
  };
}

function bridgeClient(front: WebSocket, endpoint: string, gesturePrefix: string, identifyExpression: string) {
  const back = new WebSocket(endpoint, { handshakeTimeout: 5_000 });
  const pending = new Map<string, { method: string; urls?: string[] }>();
  const attaching = new Map<string, string>();
  const sessionTargets = new Map<string, string>();
  const contexts = new Map<string, Map<number, Record<string, unknown>>>();
  const browserRequests = new Map<number, { id: number; sessionId: string }>();
  const pausedResponses = new Set<string>();
  const evaluations = new Map<string, { objectId?: string }>();
  let nextCleanupId = -1;
  const queue: string[] = [];
  const key = (message: Message) => `${message.sessionId ?? ''}:${message.id}`;
  const stop = () => {
    pending.clear();
    attaching.clear();
    sessionTargets.clear();
    contexts.clear();
    browserRequests.clear();
    pausedResponses.clear();
    evaluations.clear();
    queue.length = 0;
    front.terminate();
    back.terminate();
  };
  front.once('close', stop);
  front.on('error', stop);
  back.once('close', stop);
  back.on('error', stop);
  back.on('open', () => {
    for (const message of queue.splice(0)) back.send(message);
  });
  front.on('message', data => {
    try {
      const message = JSON.parse(data.toString()) as Message;
      const params = message.params ?? {};
      try {
        if (message.method === 'Runtime.evaluate' && params.expression === identifyExpression) {
          const value = message.sessionId ? sessionTargets.get(message.sessionId) : undefined;
          front.send(JSON.stringify({ id: message.id, sessionId: message.sessionId, result: {
            result: value ? { type: 'string', value } : { type: 'undefined' },
          } }));
          return;
        } else if (message.method === 'Runtime.evaluate' &&
            typeof params.expression === 'string' && params.expression.startsWith(gesturePrefix)) {
          message.params = { ...params, expression: params.expression.slice(gesturePrefix.length), userGesture: true };
        } else if (message.method === 'Runtime.evaluate' && message.sessionId &&
            params.awaitPromise === true && params.returnByValue === true) {
          // WebKit exposes Runtime.awaitPromise separately from Runtime.evaluate.
          evaluations.set(key(message), {});
          message.params = { ...params, awaitPromise: false, returnByValue: false };
        } else if (message.method === 'Target.attachToTarget' && typeof params.targetId === 'string') {
          attaching.set(key(message), params.targetId);
        } else if (message.method === 'Runtime.enable' && message.sessionId) {
          const target = sessionTargets.get(message.sessionId);
          for (const context of (target && contexts.get(target)?.values()) || []) {
            front.send(JSON.stringify({
              method: 'Runtime.executionContextCreated', sessionId: message.sessionId, params: { context },
            }));
          }
        } else if (message.sessionId && (message.method === 'Network.getCookies' || message.method === 'Network.getAllCookies')) {
          const urls = Array.isArray(params.urls) ? params.urls.filter((url): url is string => typeof url === 'string') : undefined;
          pending.set(key(message), { method: message.method, urls });
          message.method = 'Page.getCookies';
          message.params = {};
        } else if (message.sessionId && message.method === 'Network.setCookie') {
          message.params = convertCookieToWebKit(params);
          pending.set(key(message), { method: message.method });
          message.method = 'Page.setCookie';
        } else if (message.sessionId && typeof params.requestId === 'string' &&
            message.method === 'Fetch.fulfillRequest' && pausedResponses.delete(`${message.sessionId}:${params.requestId}`)) {
          const responseHeaders = Array.isArray(params.responseHeaders) ? params.responseHeaders : [];
          const headers = Object.fromEntries(responseHeaders.map(({ name, value }) => [name, value]));
          const mimeType = Object.entries(headers).find(([name]) => name.toLowerCase() === 'content-type')?.[1];
          message.method = 'Network.interceptWithResponse';
          message.params = {
            requestId: params.requestId, content: params.body ?? '', base64Encoded: true,
            status: params.responseCode, ...(params.responsePhrase ? { statusText: params.responsePhrase } : {}),
            ...(mimeType ? { mimeType: String(mimeType).split(';')[0] } : {}), headers,
          };
        } else if (message.sessionId && typeof params.requestId === 'string' &&
            (message.method === 'Fetch.continueResponse' || message.method === 'Fetch.failRequest')) {
          pausedResponses.delete(`${message.sessionId}:${params.requestId}`);
        }
      } catch {
        front.send(JSON.stringify({ id: message.id, sessionId: message.sessionId, error: { code: -32602, message: 'Invalid Safari compatibility parameters.' } }));
        return;
      }
      // Chromium exposes these commands through a page session as well as the browser connection.
      if (message.sessionId && typeof message.id === 'number' &&
          ['Target.getTargets', 'Target.attachToTarget', 'Target.detachFromTarget'].includes(message.method ?? '')) {
        const id = nextCleanupId--;
        browserRequests.set(id, { id: message.id, sessionId: message.sessionId });
        message.id = id;
        delete message.sessionId;
      }
      const encoded = JSON.stringify(message);
      if (back.readyState === WebSocket.OPEN) back.send(encoded);
      else if (back.readyState === WebSocket.CONNECTING && queue.length < 128) queue.push(encoded);
      else stop();
    } catch {
      stop();
    }
  });
  back.on('message', data => {
    if (front.readyState !== WebSocket.OPEN) return;
      let wire = data.toString();
    try {
      const message = JSON.parse(wire) as Message;
      if (typeof message.id === 'number' && message.id < 0) {
        const request = browserRequests.get(message.id);
        if (!request) return;
        browserRequests.delete(message.id);
        Object.assign(message, request);
        wire = JSON.stringify(message);
      }
      const evaluation = evaluations.get(key(message));
      if (evaluation) {
        const result = message.result?.result as { objectId?: string; subtype?: string; className?: string } | undefined;
        if (!evaluation.objectId && result?.objectId && !message.result?.exceptionDetails && !message.result?.wasThrown) {
          evaluation.objectId = result.objectId;
          const promise = result.subtype === 'promise' || result.className === 'Promise';
          back.send(JSON.stringify({
            id: message.id, sessionId: message.sessionId,
            method: promise ? 'Runtime.awaitPromise' : 'Runtime.callFunctionOn',
            params: promise ? { promiseObjectId: result.objectId, returnByValue: true } : {
              objectId: result.objectId, functionDeclaration: 'function () { return this; }', returnByValue: true,
            },
          }));
          return;
        }
        evaluations.delete(key(message));
        if (evaluation.objectId) back.send(JSON.stringify({
          id: nextCleanupId--, sessionId: message.sessionId, method: 'Runtime.releaseObject',
          params: { objectId: evaluation.objectId },
        }));
        if (message.result?.wasThrown && !message.result.exceptionDetails) {
          message.result.exceptionDetails = { text: 'Evaluation threw', exception: result };
          front.send(JSON.stringify(message));
          return;
        }
      }
      const target = attaching.get(key(message));
      if (target) {
        attaching.delete(key(message));
        if (typeof message.result?.sessionId === 'string') sessionTargets.set(message.result.sessionId, target);
      }
      const contextTarget = message.sessionId && sessionTargets.get(message.sessionId);
      if (contextTarget) {
        if (message.method === 'Runtime.executionContextCreated') {
          const context = message.params?.context as Record<string, unknown> | undefined;
          if (typeof context?.id === 'number') {
            const cache = contexts.get(contextTarget) ?? new Map();
            cache.set(context.id, context);
            contexts.set(contextTarget, cache);
          }
        } else if (message.method === 'Runtime.executionContextsCleared') {
          contexts.delete(contextTarget);
        } else if (message.method === 'Runtime.executionContextDestroyed' && typeof message.params?.executionContextId === 'number') {
          contexts.get(contextTarget)?.delete(message.params.executionContextId);
        }
      }
      if (message.method === 'Target.detachedFromTarget' && typeof message.params?.sessionId === 'string')
        sessionTargets.delete(message.params.sessionId);
      if (message.method === 'Fetch.requestPaused' && message.sessionId &&
          typeof message.params?.requestId === 'string' && typeof message.params.responseStatusCode === 'number') {
        if (pausedResponses.size >= 2048) pausedResponses.delete(pausedResponses.values().next().value!);
        pausedResponses.add(`${message.sessionId}:${message.params.requestId}`);
      }
      const request = pending.get(key(message));
      if (!request) { front.send(wire); return; }
      pending.delete(key(message));
      if (!message.error) {
        if (request.method === 'Network.setCookie') {
          message.result = { ...message.result, success: true };
        } else if (!Array.isArray(message.result?.cookies)) {
          message.error = { code: -32601, message: 'This Safari target does not expose Web Inspector cookies.' };
          delete message.result;
        } else {
          const cookies = (message.result.cookies as Array<CookieCandidate & { expires?: number }>).map(({ partitionKey, ...cookie }) => ({
            ...cookie,
            ...(partitionKey ? { partitionKey } : {}),
            ...(typeof cookie.expires === 'number' && cookie.expires > 1e11 ? { expires: cookie.expires / 1000 } : {}),
          }));
          message.result = {
            ...message.result,
            cookies: request.urls?.length
              ? cookies.filter(cookie => request.urls!.some(url => filterCookiesForUrl([cookie], url).length))
              : cookies,
          };
        }
      }
      front.send(JSON.stringify(message));
    } catch {
      stop();
    }
  });
}

export async function openSafariBridge(upstream: string, port: number) {
  const secret = randomUUID();
  const gesturePrefix = `/* mearl:${secret} */`;
  const identifyExpression = `/* mearl:target:${secret} */ undefined`;
  const path = `/devtools/browser/${secret}`;
  const server = createServer((_request, response) => response.writeHead(404).end());
  const sockets = new WebSocketServer({ server, path });
  sockets.on('connection', socket => bridgeClient(socket, upstream, gesturePrefix, identifyExpression));
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Safari compatibility bridge did not bind to TCP');
  return {
    endpoint: `ws://127.0.0.1:${address.port}${path}`,
    gestureExpression: (expression: string) => gesturePrefix + expression,
    identifyExpression,
    async listTargets(): Promise<SafariTarget[]> {
      const response = await fetch(`http://127.0.0.1:${port}/api/targets`, {
        redirect: 'error', signal: AbortSignal.timeout(1_500),
      });
      if (!response.ok) {
        await response.body?.cancel();
        return [];
      }
      const body = await response.json() as { targets?: SafariTarget[] };
      return Array.isArray(body.targets) ? body.targets : [];
    },
    async dispose() {
      for (const socket of sockets.clients) socket.terminate();
      sockets.close();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

export type SafariBridge = Awaited<ReturnType<typeof openSafariBridge>>;
