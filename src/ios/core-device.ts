import { randomInt, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { deflateSync } from 'node:zlib';
import { binaryPlist } from './plist.js';
import { DeviceServices, RemoteXpc, XpcFileTransfer, XpcInt, XpcUuid, xpcRecord, type Xpc, type XpcRecord } from './xpc.js';

const appService = 'com.apple.coredevice.appservice';
const displayService = 'com.apple.coredevice.displayservice';
const touchService = 'com.apple.coredevice.hid.universalhidservice';
export const pasteboardService = 'com.apple.coredevice.pasteboardservice';
export const screenshotService = 'com.apple.coredevice.screencaptureservice';
const feature = 'com.apple.coredevice.feature.';
const action = 'com.apple.coredevice.action.';

function invocation(name: string, input: XpcRecord, actionName?: string): XpcRecord {
  return {
    'CoreDevice.CoreDeviceDDIProtocolVersion': new XpcInt(2),
    'CoreDevice.coreDeviceVersion': { components: [629n, 3n], originalComponentsCount: new XpcInt(2), stringValue: '629.3' },
    'CoreDevice.deviceIdentifier': randomUUID(),
    'CoreDevice.input': input,
    'CoreDevice.invocationIdentifier': randomUUID(),
    'CoreDevice.featureIdentifier': feature + name,
    'CoreDevice.action': {},
    ...(actionName ? { 'CoreDevice.actionIdentifier': action + actionName } : {}),
  };
}

async function invoke(service: RemoteXpc, name: string, input: XpcRecord, signal: AbortSignal, actionName?: string) {
  const response = await service.request(invocation(name, input, actionName), signal);
  if (response['CoreDevice.output'] === undefined) {
    const error = dict(response['CoreDevice.error']);
    const message = dict(error?.userInfo)?.NSLocalizedDescription;
    throw new Error(`The iPhone rejected ${name}${typeof message === 'string' ? `: ${message}` : '.'}`);
  }
  return response['CoreDevice.output'];
}

function dict(value: Xpc | undefined) {
  return value && typeof value === 'object' && !Array.isArray(value) && !Buffer.isBuffer(value)
    && !(value instanceof XpcUuid) && !(value instanceof XpcInt) && !(value instanceof XpcFileTransfer) ? value : undefined;
}

function processId(value: Xpc | undefined) {
  const raw = dict(value)?.processIdentifier;
  const id = Number(raw);
  return Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

export interface NativeProcess { pid: number; path?: string; bundleId?: string }

export class NativeAppService {
  private screenshotXpc?: RemoteXpc;
  private screenshotQueue: Promise<void> = Promise.resolve();
  constructor(private readonly services: DeviceServices) {}

  close() {
    this.screenshotXpc?.close();
    this.screenshotXpc = undefined;
  }

  async launch(bundleId: string, signal: AbortSignal, url?: string) {
    const service = await this.services.xpc(appService, signal);
    try {
      const response = xpcRecord(await invoke(service, 'launchapplication', {
        applicationSpecifier: { bundleIdentifier: { _0: bundleId } },
        options: { arguments: [], environmentVariables: {}, standardIOUsesPseudoterminals: true,
          startStopped: false, terminateExisting: false, user: { shortName: 'mobile' },
          platformSpecificOptions: binaryPlist({}),
          ...(url === undefined ? {} : { payloadURL: { relative: url } }) },
        standardIOIdentifiers: {},
      }, signal));
      const pid = processId(response.processToken) ?? processId(response);
      if (!pid) throw new Error('The iPhone did not identify the launched App process.');
      return pid;
    } finally { service.close(); }
  }

  async processes(signal: AbortSignal) {
    const service = await this.services.xpc(appService, signal);
    try {
      await service.send(invocation('streamprocesslist', {
        actualInput: {}, streamProxy: { sideChannel: new XpcUuid() },
      }), true);
      const processes: NativeProcess[] = [];
      while (true) {
        const response = await service.receive(signal);
        const status = dict(response['CoreDevice.XPCMessageKey.sideChannelStatus']);
        if (!status || status.receivedError !== undefined) throw new Error('The iPhone could not list App processes.');
        if (Object.hasOwn(status, 'finishStreaming')) return processes;
        const batch = dict(status.pushing)?.elements;
        if (!Array.isArray(batch)) continue;
        for (const item of batch) {
          const entry = dict(item);
          const pid = processId(entry);
          if (!entry || !pid) continue;
          const url = typeof entry.executableURL === 'string' ? entry.executableURL : dict(entry.executableURL)?.relative;
          processes.push({ pid, path: typeof url === 'string' ? url : undefined,
            bundleId: typeof entry.bundleIdentifier === 'string' ? entry.bundleIdentifier : undefined });
        }
      }
    } finally { service.close(); }
  }

  async terminate(pid: number, signal: AbortSignal) {
    const service = await this.services.xpc(appService, signal);
    try {
      await invoke(service, 'sendsignaltoprocess', { process: { processIdentifier: new XpcInt(pid) }, signal: new XpcInt(15) }, signal);
    } finally { service.close(); }
  }

  async screenshot(signal: AbortSignal) {
    signal.throwIfAborted();
    const previous = this.screenshotQueue;
    let release!: () => void;
    this.screenshotQueue = new Promise<void>(resolve => { release = resolve; });
    try {
      await waitForTurn(previous, signal);
      return await this.captureScreenshotLocked(signal);
    } finally {
      release();
    }
  }

  private async captureScreenshotLocked(signal: AbortSignal) {
    for (let attempt = 0; attempt < 3; attempt++) {
      let service = this.screenshotXpc;
      if (!service) {
        service = await this.services.xpc(screenshotService, signal);
        this.screenshotXpc = service;
      }
      try {
        const output = xpcRecord(await invoke(service, 'capturescreenshot', { displayUniqueID: null, requestedFormat: 'png' }, signal));
        if (!Buffer.isBuffer(output.image)) throw new Error('The iPhone did not return a PNG image.');
        return output.image;
      } catch (error) {
        const busy = error instanceof Error && /already in progress/i.test(error.message);
        if (!busy) {
          if (this.screenshotXpc === service) this.screenshotXpc = undefined;
          service.close();
        }
        if (attempt === 2 || signal.aborted) throw error;
        if (busy) await delay(180, undefined, { signal });
      }
    }
    throw new Error('The iPhone did not return a PNG image.');
  }
}

function waitForTurn(previous: Promise<void>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    previous.then(() => {
      signal.removeEventListener('abort', onAbort);
      if (signal.aborted) reject(signal.reason);
      else resolve();
    });
  });
}

function varint(value: number | bigint) {
  const bytes: number[] = [];
  let n = BigInt(value);
  while (n >= 128n) { bytes.push(Number(n & 127n) | 128); n >>= 7n; }
  bytes.push(Number(n));
  return Buffer.from(bytes);
}

function protoField(field: number, value: number | bigint | string | Buffer) {
  if (typeof value === 'number' || typeof value === 'bigint')
    return Buffer.concat([varint(field * 8), varint(value)]);
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value);
  return Buffer.concat([varint(field * 8 + 2), varint(bytes.length), bytes]);
}

function audioOffer() {
  const fields = (items: [number, number | bigint | string | Buffer][]) =>
    Buffer.concat(items.map(([id, value]) => protoField(id, value)));
  const endpoint = fields([[2, 1], [3, 'Mac17,7'], [4, '2205.3.1'], [5, '25F71']]);
  const settings = fields([[1, randomInt(0, 2 ** 32)], [2, 0], [3, 0], [4, 24191], [5, 0], [6, 0]]);
  const tiers: number[][] = [[4074, 0, 16384], [1, 299], [0, 60000000, 262144], [4, 6500],
    [0, 20000000, 98304], [0, 100000000, 1048576], [0, 40000000, 12288], [0, 6000000, 131072],
    [16, 4100], [0, 75000000, 524288]];
  // The device requires a media negotiation to authorize HID. Use only an
  // audio offer. We never decode, store, or request video for input.
  const media = fields([[1, 1], [2, 1], [3, settings], [6, 'Viceroy 1.7.0'], [8, 0],
    ...tiers.map((tier): [number, Buffer] => [9, fields(tier.map((value, index) => [index + 1, value]))]),
    [13, 17137179377605574656n], [14, 2], [16, 0], [18, 1]]);
  return binaryPlist({ avcMediaStreamOptionRemoteEndpointInfo: endpoint, avcMediaStreamNegotiatorMode: 6,
    avcMediaStreamNegotiatorMediaBlob: deflateSync(media), avcMediaStreamOptionCallID: randomUUID().toUpperCase() });
}

export interface Point { x: number; y: number }
export interface Size { width: number; height: number }

function coordinate(number: number, dimension: number) {
  return Math.min(65535, Math.max(0, Math.round(number * 65535 / dimension)));
}

export class NativeTouch {
  private constructor(private readonly media: RemoteXpc, private readonly hid: RemoteXpc, private readonly session: XpcUuid,
    private readonly receiver: { close: () => void }, private readonly services: DeviceServices, private readonly remoteSsrc?: bigint) {}

  static async open(services: DeviceServices, signal: AbortSignal) {
    const media = await services.xpc(displayService, signal);
    const receiver = services.tunnel.receiveUdp();
    const session = new XpcUuid();
    let hid: RemoteXpc | undefined;
    let ssrc: bigint | undefined;
    try {
      const output = await invoke(media, 'startmediastream', {
        clientSupportedFeatures: 140n, direction: 'output', negotiatorOffer: audioOffer(),
        options: { AVCMediaStreamNegotiatorAccessNetworkType: { int: new XpcInt(1) },
          AVCMediaStreamNegotiatorTransportProtocolType: { int: new XpcInt(2) },
          avcMediaStreamOptionClientSessionID: { uuid: session } },
        receiverIP: services.tunnel.local, receiverPort: BigInt(receiver.port), senderIP: services.tunnel.remote,
        timeout: 12n, type: 'audio',
      }, signal, 'mediastreamstart');
      const value = dict(dict(dict(output)?.connection)?.streamConfig)?.RemoteSSRC;
      if (typeof value === 'bigint' && value > 0n) ssrc = value;
      hid = await services.xpc(touchService, signal);
      await hid.request(hidRequest({ connectedServices: {} }), signal);
      await receiver.firstPacket(signal);
      await delay(500, undefined, { signal });
      return new NativeTouch(media, hid, session, receiver, services, ssrc);
    } catch (error) {
      hid?.close();
      await stopAudio(media, session, ssrc);
      media.close();
      receiver.close();
      throw error;
    }
  }

  private async report(point: Point, size: Size, active: boolean, contactIndex = 1) {
    const bytes = Buffer.alloc(58);
    bytes.set([9, contactIndex, 5, active ? 0xc2 : 2]);
    bytes.writeUInt16LE(coordinate(point.x, size.width), 4);
    bytes.writeUInt16LE(coordinate(point.y, size.height), 6);
    bytes[40] = 2;
    bytes.writeUIntLE(Number(process.hrtime.bigint() & ((1n << 48n) - 1n)), 44, 6);
    await this.hid.send(hidRequest({ send: { _0: bytes, _1: 257n } }));
  }

  async gesture(from: Point, to: Point, size: Size, durationMs: number, signal: AbortSignal) {
    signal.throwIfAborted();
    const frames = from.x === to.x && from.y === to.y ? 1 : Math.max(2, Math.ceil(durationMs / 24));
    let last = from;
    try {
      await this.report(last, size, true, 1);
      for (let frame = 1; frame <= frames; frame++) {
        await delay(durationMs / frames, undefined, { signal });
        if (frames === 1) break;
        const ratio = frame / frames;
        last = { x: from.x + (to.x - from.x) * ratio, y: from.y + (to.y - from.y) * ratio };
        await this.report(last, size, true, 1);
      }
    } finally { await this.report(last, size, false, 1); }
  }

  async multiGesture(paths: Array<{ from: Point; to: Point }>, size: Size, durationMs: number, signal: AbortSignal) {
    signal.throwIfAborted();
    const frames = Math.max(2, Math.ceil(durationMs / 24));
    const current = paths.map(p => ({ ...p.from }));
    try {
      for (let idx = 0; idx < current.length; idx++) {
        await this.report(current[idx], size, true, idx + 1);
      }
      for (let frame = 1; frame <= frames; frame++) {
        await delay(durationMs / frames, undefined, { signal });
        const ratio = frame / frames;
        for (let idx = 0; idx < paths.length; idx++) {
          const { from, to } = paths[idx];
          current[idx] = { x: from.x + (to.x - from.x) * ratio, y: from.y + (to.y - from.y) * ratio };
          await this.report(current[idx], size, true, idx + 1);
        }
      }
    } finally {
      for (let idx = 0; idx < current.length; idx++) {
        await this.report(current[idx], size, false, idx + 1).catch(() => {});
      }
    }
  }

  async keyboard(signal: AbortSignal) {
    const product = 'Mearl keyboard';
    const usagePage = new XpcInt(1);
    const usage = new XpcInt(6);
    const vendor = new XpcInt(0x05ac);
    const productId = new XpcInt(0x0250);
    const serviceId = 0x100002001n;
    // The UniversalHID keyboard expects a usage bitmap followed by a timestamp.
    const descriptor = Buffer.from('85010507190129e796e8007501150126e7008102a102061aff0af1e019002900750895018101c00600ff0a0201150026ff00750895088102', 'hex');
    const properties: XpcRecord = {
      Manufacturer: { string: 'Mearl' }, Product: { string: product },
      ProductID: { int: productId }, VendorID: { int: vendor },
      PrimaryUsage: { int: usage }, PrimaryUsagePage: { int: usagePage },
      DeviceUsagePairs: { array: [{ dictionary: { DeviceUsage: { int: usage }, DeviceUsagePage: { int: usagePage } } }] },
      Transport: { string: 'USB' }, ReportDescriptor: { data: descriptor },
      UniversalControlVirtualService: { bool: true }, _ServiceID: { uint: serviceId },
    };
    const keyboard = await this.services.xpc(touchService, signal);
    let surface = 0n;
    const close = async () => {
      try {
        if (surface) await keyboard.send(hidRequest({ removeService: { _0: surface } }));
      } finally { keyboard.close(); }
    };
    try {
      await keyboard.request(hidRequest({ connectedServices: {} }), signal);
      const response = await keyboard.request(hidRequest({ createService: { _0: {
        DeviceUsagePairs: [{ DeviceUsage: usage, DeviceUsagePage: usagePage }],
        PrimaryUsage: 6n, PrimaryUsagePage: 1n, Product: product, ProductID: productId, VendorID: vendor,
        _CoreDevice_codablePropertyStorage: properties, _ServiceID: serviceId,
      } } }), signal);
      if (typeof response.serviceID !== 'bigint' || response.serviceID <= 0n)
        throw new Error('The iPhone did not register the virtual keyboard.');
      surface = response.serviceID;
      // iOS needs time to attach the virtual keyboard before it accepts reports.
      await delay(700, undefined, { signal });
    } catch (error) {
      await close();
      throw error;
    }
    const press = async (usage: number, modifiers: number[] = []) => {
      const report = (keys: number[]) => {
        const bytes = Buffer.alloc(39);
        bytes[0] = 1;
        for (const key of keys) bytes[1 + (key >> 3)] |= 1 << (key & 7);
        bytes.writeUIntLE(Number(process.hrtime.bigint() & ((1n << 48n) - 1n)), 31, 6);
        return keyboard.send(hidRequest({ send: { _0: bytes, _1: surface } }));
      };
      signal.throwIfAborted();
      try {
        if (modifiers.length) {
          await report(modifiers);
          await delay(20, undefined, { signal });
        }
        await report([...modifiers, usage]);
        await delay(40, undefined, { signal });
      } finally { await report([]); }
    };
    return { press, commandV: () => press(0x19, [0xe3]), close };
  }

  async close() {
    this.hid.close();
    try { await stopAudio(this.media, this.session, this.remoteSsrc); }
    finally { this.receiver.close(); this.media.close(); }
  }
}

function hidRequest(payload: XpcRecord): XpcRecord {
  return { featureIdentifier: feature + 'remote.universalhidservice', messageType: 'Request', payload };
}

async function stopAudio(media: RemoteXpc, session: XpcUuid, ssrc?: bigint) {
  const signal = AbortSignal.timeout(1700);
  try {
    if (ssrc !== undefined) {
      await invoke(media, 'stopmediastream', { stopAll: false, identifiers: [ssrc] }, signal, 'mediastreamstop');
      return;
    }
    const status = dict(await invoke(media, 'getmediastreamserverstatus', {}, signal, 'mediastreamstatus'));
    const sessions = Array.isArray(status?.sessions) ? status.sessions : [];
    const identifiers = sessions.flatMap(stream => {
      const connection = dict(dict(stream)?.connection);
      const options = dict(connection?.options);
      const uuid = dict(options?.avcMediaStreamOptionClientSessionID)?.uuid;
      const id = dict(connection?.streamConfig)?.RemoteSSRC;
      return uuid instanceof XpcUuid && uuid.text.toLowerCase() === session.text.toLowerCase() && typeof id === 'bigint'
        ? [id] : [];
    });
    if (identifiers.length) await invoke(media, 'stopmediastream', { stopAll: false, identifiers }, signal, 'mediastreamstop');
  } catch {
    // Closing a failed transport must also release its local resources.
  }
}
