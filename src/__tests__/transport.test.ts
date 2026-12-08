import { once } from 'node:events';
import { createContext, runInContext } from 'node:vm';
import { WebSocket } from 'ws';
import { expect, it } from 'vitest';
import { binaryPlist, parsePlist, record, type PlistRecord } from '../ios/plist.js';
import { StreamBuffer } from '../ios/usb.js';
import { WebInspector } from '../ios/web-inspector.js';
import { SafariDownloadHandoff } from '../ios/download-capture.js';
import { serveWebInspector } from '../ios/web-cdp.js';
import { openSafariBridge } from '../safari-bridge.js';

const app = 'PID:41';
const application = { WIRApplicationBundleIdentifierKey: 'org.mearl.webview', WIRApplicationNameKey: 'Fixture' };
const page = { WIRTypeKey: 'WIRTypeWeb', WIRPageIdentifierKey: 2, WIRTitleKey: 'Fixture', WIRURLKey: 'https://example.com/' };

function inspectorFixture(options: { safari?: boolean; pickerUrl?: string } = {}) {
  const input = new StreamBuffer();
  const commands: string[] = [];
  const nativeCommands: Array<{ method: string; params: Record<string, unknown> }> = [];
  const gestureFlags: unknown[] = [];
  const realm = createContext({});
  const evaluate = (source: string) => runInContext(source, realm);
  let bootstrap: string | undefined;
  let attached: string | undefined;
  const report = (selector: string, args: PlistRecord) => {
    const body = binaryPlist({ __selector: selector, __argument: args });
    const length = Buffer.alloc(4);
    length.writeUInt32BE(body.length);
    input.push(length);
    input.push(body);
  };
  const event = (message: Record<string, unknown>) => {
    if (attached) report('_rpc_applicationSentData:', { WIRDestinationKey: attached,
      WIRMessageDataKey: Buffer.from(JSON.stringify(message)) });
  };
  const inspector = new WebInspector({
    read: (size, signal) => input.read(size, signal),
    close: () => input.end(),
    write: async bytes => {
      const { __selector, __argument } = record(parsePlist(bytes.subarray(4, 4 + bytes.readUInt32BE())));
      const args = record(__argument);
      commands.push(String(__selector));
      if (__selector === '_rpc_getConnectedApplications:')
        report('_rpc_reportConnectedApplicationList:', { WIRApplicationDictionaryKey: { [app]: options.safari
          ? { ...application, WIRApplicationBundleIdentifierKey: 'com.apple.mobilesafari' } : application } });
      if (__selector === '_rpc_forwardGetListing:')
        report('_rpc_applicationSentListing:', { WIRApplicationIdentifierKey: app, WIRListingKey: { '2': page,
          ...(options.pickerUrl ? { '3': { ...page, WIRPageIdentifierKey: 3, WIRURLKey: options.pickerUrl } } : {}) } });
      if (__selector === '_rpc_forwardSocketSetup:') {
        attached = String(args.WIRSenderKey);
        event({ method: 'Target.targetCreated', params: { targetInfo: { targetId: 'page-initial' } } });
      }
      if (__selector === '_rpc_forwardSocketData:') {
        const { params } = JSON.parse((args.WIRSocketDataKey as Buffer).toString());
        const { id, method, params: input } = JSON.parse(params.message);
        commands.push(`${params.targetId}:${method}`);
        nativeCommands.push({ method, params: input });
        if (method === 'Runtime.evaluate') gestureFlags.push(input.emulateUserGesture);
        const bodies: Record<string, string> = { jsonp: 'fixture.cb({"error":"会话过期","data":{}});',
          malformed: 'fixture.cb({"data":[);', wrong: 'other.cb({"data":42});' };
        if (method === 'Page.setBootstrapScript') bootstrap = input.source;
        const result = options.pickerUrl && method === 'Runtime.evaluate' && input.returnByValue === false
          ? { result: { objectId: 'picker-promise', className: 'Promise' } }
          : options.pickerUrl && method === 'Runtime.awaitPromise' ? { result: { value: 'YQ==' } }
          : method === 'Runtime.evaluate' && input.expression.includes('mearl.timezone.')
          ? { result: { value: evaluate(input.expression) } }
          : method === 'Runtime.evaluate' ? { result: { value: 42 } }
          : method === 'Network.getResponseBody' ? { body: Buffer.from(bodies[input.requestId]).toString('base64'), base64Encoded: true } : {};
        event({ method: 'Target.dispatchMessageFromTarget', params: { targetId: params.targetId, message: JSON.stringify({ id, result }) } });
      }
    },
  });
  return { inspector, commands, nativeCommands, gestureFlags, event, evaluate, bootstrap: () => bootstrap, unplug: () => input.end(new Error('USB disconnected')) };
}

function attachClient(socket: WebSocket) {
  const messages = new Map<number, (reply: any) => void>();
  const events = new Map<string, (message: any) => void>();
  let id = 0;
  socket.on('message', raw => {
    const message = JSON.parse(raw.toString());
    messages.get(message.id)?.(message);
    events.get(message.method)?.(message);
  });
  return {
    send: (method: string, params: Record<string, unknown> = {}, sessionId?: string) => {
      const request = ++id;
      return new Promise<any>(resolve => {
        messages.set(request, reply => { messages.delete(request); resolve(reply); });
        socket.send(JSON.stringify({ id: request, method, params, sessionId }));
      });
    },
    next: (method: string) => new Promise<any>(resolve => events.set(method, message => { events.delete(method); resolve(message); })),
  };
}

it('enumerates App WebViews and forwards a flat CDP session across a WebKit target swap', async () => {
  const { inspector, commands, gestureFlags, event } = inspectorFixture();
  await inspector.start(AbortSignal.timeout(3000));
  const cdp = await serveWebInspector(inspector);
  const compatibility = await openSafariBridge(cdp.endpoint, cdp.port);
  const socket = new WebSocket(compatibility.endpoint);
  try {
    await once(socket, 'open');
    const client = attachClient(socket);
    const list = await client.send('Target.getTargets');
    const [target] = list.result.targetInfos;
    expect(target).toMatchObject({ type: 'page', title: 'Fixture', url: page.WIRURLKey });
    await expect(compatibility.listTargets()).resolves.toMatchObject([{ id: target.targetId, application: { bundle: application.WIRApplicationBundleIdentifierKey } }]);
    const attached = await client.send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
    const session = attached.result.sessionId;
    await expect(client.send('Network.enable', {}, session)).resolves.toMatchObject({ result: {} });
    await expect(client.send('Runtime.evaluate', { expression: '6*7' }, session)).resolves.toMatchObject({ result: { result: { value: 42 } } });
    await client.send('Runtime.evaluate', { expression: compatibility.gestureExpression('window.open("/")') }, session);
    expect(gestureFlags).toEqual([undefined, true]);

    const cleared = client.next('Runtime.executionContextsCleared');
    event({ method: 'Target.didCommitProvisionalTarget', params: { oldTargetId: 'page-initial', newTargetId: 'page-next' } });
    await cleared;
    const network = client.next('Network.requestWillBeSent');
    event({ method: 'Target.dispatchMessageFromTarget', params: { targetId: 'page-next', message: JSON.stringify({
      method: 'Network.requestWillBeSent', params: { requestId: '1', request: { url: 'https://example.com/resource' } },
    }) } });
    await expect(network).resolves.toMatchObject({ sessionId: session, params: { requestId: '1' } });
    for (const requestId of ['jsonp', 'malformed', 'wrong']) {
      const captured = client.next('Network.requestWillBeSent');
      event({ method: 'Target.dispatchMessageFromTarget', params: { targetId: 'page-next', message: JSON.stringify({
        method: 'Network.requestWillBeSent', params: { requestId,
          request: { url: 'https://example.com/data?callback=fixture.cb' } },
      }) } });
      await captured;
      const { result } = await client.send('Network.getResponseBody', { requestId }, session);
      if (requestId === 'jsonp') {
        expect(result.base64Encoded).toBe(false);
        expect(JSON.parse(result.body)).toEqual({ error: '会话过期', data: {} });
      } else expect(result.base64Encoded).toBe(true);
    }
    await expect(client.send('Runtime.evaluate', { expression: '6*7' }, session)).resolves.toMatchObject({ result: { result: { value: 42 } } });
    await client.send('Target.detachFromTarget', { sessionId: session });
    expect(commands).toContain('page-next:Network.enable');
    expect(commands).toContain('page-next:Runtime.evaluate');
    expect(commands).toContain('_rpc_forwardDidClose:');
  } finally {
    socket.terminate();
    inspector.close();
    await Promise.all([compatibility.dispose(), cdp.dispose()]);
  }
});

it('shares one Web Inspector attachment with a temporary frame evaluation session', async () => {
  const { inspector, commands } = inspectorFixture();
  await inspector.start(AbortSignal.timeout(3000));
  const cdp = await serveWebInspector(inspector);
  const compatibility = await openSafariBridge(cdp.endpoint, cdp.port);
  const socket = new WebSocket(compatibility.endpoint);
  try {
    await once(socket, 'open');
    const client = attachClient(socket);
    const { result: { targetInfos: [target] } } = await client.send('Target.getTargets');
    const { result: { sessionId } } = await client.send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
    await client.send('Page.enable', {}, sessionId);
    await client.send('Runtime.enable', {}, sessionId);
    const { result: { sessionId: sibling } } = await client.send('Target.attachToTarget', { targetId: target.targetId, flatten: true }, sessionId);
    expect(sibling).not.toBe(sessionId);
    await expect(client.send('Page.enable', {}, sibling)).resolves.toMatchObject({ result: {} });
    await expect(client.send('Runtime.enable', {}, sibling)).resolves.toMatchObject({ result: {} });
    expect(commands.filter(command => command === 'page-initial:Page.enable')).toHaveLength(1);
    expect(commands.filter(command => command === 'page-initial:Runtime.enable')).toHaveLength(1);
    await expect(client.send('Runtime.evaluate', { expression: '6*7', contextId: 2 }, sibling))
      .resolves.toMatchObject({ result: { result: { value: 42 } } });
    await client.send('Target.detachFromTarget', { sessionId: sibling }, sessionId);
    expect(commands.filter(command => command === '_rpc_forwardSocketSetup:')).toHaveLength(1);
    expect(commands).not.toContain('_rpc_forwardDidClose:');
    await expect(client.send('Runtime.evaluate', { expression: '6*7' }, sessionId))
      .resolves.toMatchObject({ result: { result: { value: 42 } } });
    await client.send('Target.detachFromTarget', { sessionId });
    expect(commands.filter(command => command === '_rpc_forwardDidClose:')).toHaveLength(1);
  } finally {
    socket.terminate();
    inspector.close();
    await Promise.all([compatibility.dispose(), cdp.dispose()]);
  }
});

it('applies Safari header rules to matching requests and preserves independent Fetch interception', async () => {
  const { inspector, nativeCommands, event } = inspectorFixture();
  await inspector.start(AbortSignal.timeout(3000));
  const cdp = await serveWebInspector(inspector);
  const socket = new WebSocket(cdp.endpoint);
  try {
    await once(socket, 'open');
    const client = attachClient(socket);
    const { result: { targetInfos: [target] } } = await client.send('Target.getTargets');
    const { result: { sessionId } } = await client.send('Target.attachToTarget', { targetId: target.targetId });
    const rule = await cdp.headerRules.set({
      actionType: 'modifyHeaders', filter: '/matched$', resourceTypes: ['xmlhttprequest'],
      requestHeaders: [{ header: 'X-Test-Rule', operation: 'set', value: 'added' }],
    }, target.targetId) as { ruleId: number };
    const network = (method: string, params: unknown) => event({ method: 'Target.dispatchMessageFromTarget', params: {
      targetId: 'page-initial', message: JSON.stringify({ method, params }),
    } });
    const intercept = (requestId: string, path: string) => {
      const request = { url: `https://example.com/${path}`, headers: { Accept: 'application/json' } };
      network('Network.requestWillBeSent', { requestId, type: 'Fetch', request });
      network('Network.requestIntercepted', { requestId, request });
    };
    intercept('on', 'matched');
    intercept('off', 'other');
    await expect.poll(() => nativeCommands.find(command => command.params?.requestId === 'on')).toEqual({
      method: 'Network.interceptWithRequest', params: { requestId: 'on', headers: { Accept: 'application/json', 'X-Test-Rule': 'added' } },
    });
    await expect.poll(() => nativeCommands.find(command => command.params?.requestId === 'off')).toEqual({
      method: 'Network.interceptContinue', params: { requestId: 'off', stage: 'request' },
    });
    await client.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] }, sessionId);
    const paused = client.next('Fetch.requestPaused');
    intercept('shared', 'matched');
    await expect(paused).resolves.toMatchObject({ sessionId, params: { requestId: 'shared' } });
    await client.send('Fetch.continueRequest', { requestId: 'shared' }, sessionId);
    expect(nativeCommands.find(command => command.params?.requestId === 'shared')).toMatchObject({
      method: 'Network.interceptWithRequest', params: { headers: { 'X-Test-Rule': 'added' } },
    });
    await cdp.headerRules.set({ enabled: false, ruleId: rule.ruleId });
    expect(cdp.headerRules.list().rules).toEqual([]);
    const stillPaused = client.next('Fetch.requestPaused');
    intercept('removed', 'matched');
    await stillPaused;
    await client.send('Fetch.continueRequest', { requestId: 'removed' }, sessionId);
    expect(nativeCommands.find(command => command.params?.requestId === 'removed')?.method).toBe('Network.interceptContinue');
  } finally {
    socket.terminate();
    inspector.close();
    await cdp.dispose();
  }
});

it('applies a Safari page timezone through CDP and restores the active realm on detach', async () => {
  const { inspector, evaluate, bootstrap } = inspectorFixture();
  await inspector.start(AbortSignal.timeout(3000));
  const cdp = await serveWebInspector(inspector);
  const socket = new WebSocket(cdp.endpoint);
  try {
    await once(socket, 'open');
    const client = attachClient(socket);
    const { result: { targetInfos: [target] } } = await client.send('Target.getTargets');
    const { result: { sessionId } } = await client.send('Target.attachToTarget', { targetId: target.targetId });
    const current = evaluate('Intl.DateTimeFormat().resolvedOptions().timeZone');
    await expect(client.send('Emulation.setTimezoneOverride', { timezoneId: 'America/New_York' }, sessionId))
      .resolves.toMatchObject({ result: {} });
    expect(bootstrap()).toContain('America/New_York');
    expect(evaluate('Intl.DateTimeFormat().resolvedOptions().timeZone')).toBe('America/New_York');
    expect(evaluate('new Date(2026, 2, 8, 2, 30).toISOString()')).toBe('2026-03-08T07:30:00.000Z');
    expect(evaluate('new Date(2026, 10, 1, 1, 30).toISOString()')).toBe('2026-11-01T05:30:00.000Z');
    expect(evaluate('new Date("2026-09-01T12:30:00Z").getHours()')).toBe(8);
    expect(evaluate('Date.parse("2026-01-01T12:30")')).toBe(Date.parse('2026-01-01T17:30:00Z'));
    expect(evaluate('Intl.DateTimeFormat("en", { timeZone: "Asia/Tokyo" }).resolvedOptions().timeZone')).toBe('Asia/Tokyo');
    await expect(client.send('Emulation.setTimezoneOverride', { timezoneId: 'Not/A_Zone' }, sessionId))
      .resolves.toMatchObject({ error: { message: expect.stringContaining('valid IANA') } });
    await client.send('Target.detachFromTarget', { sessionId });
    expect(evaluate('Intl.DateTimeFormat().resolvedOptions().timeZone')).toBe(current);
    expect(bootstrap()).toBeUndefined();
  } finally {
    socket.terminate();
    inspector.close();
    await cdp.dispose();
  }
});

it('returns an attachment from the selected Safari page without replaying the request', async () => {
  const { inspector, event, commands } = inspectorFixture();
  await inspector.start(AbortSignal.timeout(3000));
  const cdp = await serveWebInspector(inspector);
  const socket = new WebSocket(cdp.endpoint);
  try {
    await once(socket, 'open');
    const client = attachClient(socket);
    const { result: { targetInfos: [target] } } = await client.send('Target.getTargets');
    await client.send('Target.attachToTarget', { targetId: target.targetId });
    const url = 'https://example.com/report';
    const network = (method: string, params: Record<string, unknown>) => event({
      method: 'Target.dispatchMessageFromTarget', params: { targetId: 'page-initial', message: JSON.stringify({ method, params }) },
    });
    const trigger = async () => {
      network('Network.responseReceived', { requestId: 'old', response: { url, status: 200, headers: { 'Content-Disposition': 'attachment' } } });
      network('Network.loadingFinished', { requestId: 'old' });
      network('Network.requestWillBeSent', { requestId: 'jsonp', request: { url } });
      network('Network.responseReceived', { requestId: 'jsonp', response: {
        url, status: 200, headers: { 'Content-Disposition': 'attachment; filename="data.txt"' },
      } });
      network('Network.loadingFinished', { requestId: 'jsonp', encodedDataLength: 44 });
      return { clicked: true };
    };
    const { file, action } = await cdp.captureDownload(target.targetId, url, Date.now() + 2000, trigger);
    expect(action).toEqual({ clicked: true });
    expect(file).toMatchObject({ url, disposition: 'attachment; filename="data.txt"' });
    expect(file.bytes.toString()).toBe('fixture.cb({"error":"会话过期","data":{}});');
    expect(commands.filter(command => command.endsWith('Network.getResponseBody'))).toHaveLength(1);
  } finally {
    socket.terminate();
    inspector.close();
    await cdp.dispose();
  }
});

it('retains the confirmed filename and original action on a Safari system handoff', async () => {
  const { inspector, event, commands } = inspectorFixture();
  await inspector.start(AbortSignal.timeout(3000));
  const cdp = await serveWebInspector(inspector);
  const socket = new WebSocket(cdp.endpoint);
  try {
    await once(socket, 'open');
    const client = attachClient(socket);
    const { result: { targetInfos: [target] } } = await client.send('Target.getTargets');
    await client.send('Target.attachToTarget', { targetId: target.targetId });
    const url = 'https://example.com/system-file';
    const network = (method: string, params: Record<string, unknown>) => event({
      method: 'Target.dispatchMessageFromTarget', params: { targetId: 'page-initial', message: JSON.stringify({ method, params }) },
    });
    const capture = cdp.captureDownload(target.targetId, url, Date.now() + 2000, async () => {
      const requestId = 'download-1';
      network('Network.requestWillBeSent', { requestId, request: { url } });
      network('Network.responseReceived', { requestId, response: {
        url, status: 200, headers: { 'Content-Disposition': 'attachment; filename="system.bin"', 'Content-Length': '10' },
      } });
      network('Network.loadingFailed', { requestId, canceled: true, errorText: 'Resource was handed off.' });
      return { clicked: true };
    });
    await expect(capture).rejects.toBeInstanceOf(SafariDownloadHandoff);
    await expect(capture).rejects.toMatchObject({
      action: { clicked: true }, attachment: { url, disposition: 'attachment; filename="system.bin"', expectedBytes: 10 },
    });
    expect(commands.some(command => command.endsWith('Network.getResponseBody'))).toBe(false);
  } finally {
    socket.terminate();
    inspector.close();
    await cdp.dispose();
  }
});

it('opens a private Web Inspector session for the isolated download picker', async () => {
  const url = 'about:blank#mearl-file-391bc04a-c27c-43a5-845f-42885587fcac';
  const { inspector, commands } = inspectorFixture({ safari: true, pickerUrl: url });
  await inspector.start(AbortSignal.timeout(3000));
  const cdp = await serveWebInspector(inspector);
  const compatibility = await openSafariBridge(cdp.endpoint, cdp.port);
  const socket = new WebSocket(cdp.endpoint);
  try {
    await once(socket, 'open');
    const targets = await compatibility.listTargets();
    const raw = targets.find(target => target.url === url)!;
    expect(raw).toBeDefined();
    const client = attachClient(socket);
    const { result } = await client.send('Target.getTargets');
    expect(result.targetInfos.map((target: { url: string }) => target.url)).toEqual([page.WIRURLKey]);
    await expect(client.send('Target.attachToTarget', { targetId: raw.id })).resolves.toHaveProperty('error');
    const picker = await cdp.openPickerPage(raw.id, url, Date.now() + 2000);
    await expect(picker.evaluate('() => 42', [])).resolves.toBe(42);
    await expect(picker.evaluate('async () => "YQ=="', [], true)).resolves.toBe('YQ==');
    await picker.close();
    expect(commands).toContain('page-initial:Runtime.awaitPromise');
    expect(commands).toContain('_rpc_forwardDidClose:');
  } finally {
    socket.terminate();
    inspector.close();
    await Promise.all([compatibility.dispose(), cdp.dispose()]);
  }
});

it('closes debugger clients and fails discovery promptly on USB disconnect', async () => {
  const { inspector, unplug } = inspectorFixture();
  await inspector.start(AbortSignal.timeout(3000));
  const cdp = await serveWebInspector(inspector);
  const socket = new WebSocket(cdp.endpoint);
  try {
    await once(socket, 'open');
    const closed = once(socket, 'close');
    unplug();
    await closed;
    const response = await fetch(`http://127.0.0.1:${cdp.port}/json/version`);
    expect(response.status).toBe(503);
  } finally {
    socket.terminate();
    inspector.close();
    await cdp.dispose();
  }
});
