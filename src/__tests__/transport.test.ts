import { once } from 'node:events';
import { WebSocket } from 'ws';
import { expect, it } from 'vitest';
import { binaryPlist, parsePlist, record, type PlistRecord } from '../ios/plist.js';
import { StreamBuffer } from '../ios/usb.js';
import { WebInspector } from '../ios/web-inspector.js';
import { serveWebInspector } from '../ios/web-cdp.js';
import { openSafariBridge } from '../safari-bridge.js';

const app = 'PID:41';
const application = { WIRApplicationBundleIdentifierKey: 'org.mearl.webview', WIRApplicationNameKey: 'Fixture' };
const page = { WIRTypeKey: 'WIRTypeWeb', WIRPageIdentifierKey: 2, WIRTitleKey: 'Fixture', WIRURLKey: 'https://example.com/' };

function inspectorFixture() {
  const input = new StreamBuffer();
  const commands: string[] = [];
  const gestureFlags: unknown[] = [];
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
        report('_rpc_reportConnectedApplicationList:', { WIRApplicationDictionaryKey: { [app]: application } });
      if (__selector === '_rpc_forwardGetListing:')
        report('_rpc_applicationSentListing:', { WIRApplicationIdentifierKey: app, WIRListingKey: { '2': page } });
      if (__selector === '_rpc_forwardSocketSetup:') {
        attached = String(args.WIRSenderKey);
        event({ method: 'Target.targetCreated', params: { targetInfo: { targetId: 'page-initial' } } });
      }
      if (__selector === '_rpc_forwardSocketData:') {
        const { params } = JSON.parse((args.WIRSocketDataKey as Buffer).toString());
        const { id, method, params: input } = JSON.parse(params.message);
        commands.push(`${params.targetId}:${method}`);
        if (method === 'Runtime.evaluate') gestureFlags.push(input.emulateUserGesture);
        const bodies: Record<string, string> = { jsonp: 'fixture.cb({"error":"会话过期","data":{}});',
          malformed: 'fixture.cb({"data":[);', wrong: 'other.cb({"data":42});' };
        const result = method === 'Runtime.evaluate' ? { result: { value: 42 } }
          : method === 'Network.getResponseBody' ? { body: Buffer.from(bodies[input.requestId]).toString('base64'), base64Encoded: true } : {};
        event({ method: 'Target.dispatchMessageFromTarget', params: { targetId: params.targetId, message: JSON.stringify({ id, result }) } });
      }
    },
  });
  return { inspector, commands, gestureFlags, event, unplug: () => input.end(new Error('USB disconnected')) };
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
