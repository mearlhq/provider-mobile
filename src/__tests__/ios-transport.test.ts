import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { pasteViaClipboard } from '../ios/clipboard.js';
import { NativeAppService, NativeTouch } from '../ios/core-device.js';
import { mountDeveloperImage } from '../ios/developer-image.js';
import { binaryPlist, parsePlist, PlistUid } from '../ios/plist.js';
import { DeviceTunnel } from '../ios/tunnel.js';
import { StreamBuffer } from '../ios/usb.js';
import { RemoteXpc, XpcFileTransfer, xpcRecord, type DeviceServices, type Xpc, type XpcRecord } from '../ios/xpc.js';

it('round-trips signed and unsigned 64-bit plist values with Unicode and keyed archiver references', () => {
  const plist = { values: [-1, -(1n << 63n), (1n << 63n) - 1n, 1n << 63n, (1n << 64n) - 1n],
    title: '雾蓝测 🧪', uid: new PlistUid(1024), data: Buffer.from([0, 0x80, 0xff]) };
  expect(parsePlist(binaryPlist(plist))).toEqual(plist);
});

it('preserves fragmented iOS service bytes across an aborted read', async () => {
  const stream = new StreamBuffer();
  const abort = new AbortController();
  stream.push(Buffer.from('12'));
  const read = stream.read(7, abort.signal);
  const aborted = expect(read).rejects.toMatchObject({ name: 'AbortError' });
  abort.abort();
  await aborted;
  const retried = stream.read(4);
  stream.push(Buffer.from('345'));
  await expect(retried).resolves.toEqual(Buffer.from('1234'));
  stream.end();
  await expect(stream.read(1)).resolves.toEqual(Buffer.from('5'));
  await expect(stream.read(1)).rejects.toThrow('connection closed');
});

it('announces a file on the XPC request and sends it within the peer stream window', async () => {
  const input = new StreamBuffer();
  const signal = AbortSignal.timeout(5_000);
  const write = vi.fn<(bytes: Buffer) => Promise<void>>().mockResolvedValue(undefined);
  const announceWindow = Buffer.from('000006040000000000000400000100', 'hex');
  input.push(announceWindow); // INITIAL_WINDOW_SIZE=256
  const xpc = await RemoteXpc.open({ read: input.read.bind(input), write, close: () => input.end() }, signal);
  const file = new XpcFileTransfer(1, Buffer.alloc(500, 0xa5));
  try {
    await xpc.send({ image: file }, true, signal);
    const request = write.mock.calls.at(-1)![0];
    expect(request.includes(Buffer.from('00a00100010000000000000000f00000', 'hex'))).toBe(true);

    const sending = xpc.sendFile(file, signal);
    await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(6));
    const grantWindow = Buffer.from('00000408000000000500000200', 'hex');
    input.push(grantWindow); // 512 more bytes on stream 5
    await sending;

    const [headers, preamble, first, rest, end] = write.mock.calls.slice(3).map(([bytes]) => bytes);
    expect(headers.toString('hex')).toBe('000000010400000005');
    expect(preamble.readUInt32LE(13)).toBe(0x100001);
    expect(preamble.readBigUInt64LE(25)).toBe(1n);
    expect(first.readUIntBE(0, 3)).toBe(256 - 24);
    expect(Buffer.concat([first.subarray(9), rest.subarray(9)])).toEqual(file.bytes);
    expect(end.toString('hex')).toBe('000000000100000005');
  } finally { xpc.close(); }
});

it('skips asset downloads and signing when the developer cryptex is already installed', async () => {
  const request = vi.fn().mockResolvedValue({ argv: { 'remote-cryptex-array': [
    { 'remote-cryptex-identifier': 'com.apple.MobileAsset.DDI' },
  ] } });
  const close = vi.fn();
  const services = { xpc: vi.fn().mockResolvedValue({ request, close }) } as unknown as DeviceServices;
  const signal = new AbortController().signal;
  await mountDeveloperImage(services, signal);
  expect(request).toHaveBeenCalledExactlyOnceWith({ routine: 'copy-installed', argv: {} }, signal);
  expect(close).toHaveBeenCalledOnce();
});

it('includes the CoreDevice URL payload only for a link launch', async () => {
  const request = vi.fn(async (_input: XpcRecord) => ({
    'CoreDevice.output': { processToken: { processIdentifier: 914n } },
  }));
  const close = vi.fn();
  const xpc = vi.fn().mockResolvedValue({ request, close });
  const apps = new NativeAppService({ xpc } as unknown as DeviceServices);
  const signal = new AbortController().signal;
  const bundleId = 'org.mearl.fixture';
  const url = 'https://example.com/detail?redirect=exampleapp%3A%2F%2Fhome&source=mobile';
  await expect(apps.launch(bundleId, signal, url)).resolves.toBe(914);
  await expect(apps.launch(bundleId, signal)).resolves.toBe(914);
  const [withUrl, plain] = request.mock.calls.map(([input]) => input);
  expect(withUrl).toMatchObject({
    'CoreDevice.featureIdentifier': 'com.apple.coredevice.feature.launchapplication',
    'CoreDevice.input': {
      applicationSpecifier: { bundleIdentifier: { _0: bundleId } },
      options: { terminateExisting: false, payloadURL: { relative: url } },
    },
  });
  expect(xpcRecord(xpcRecord(plain['CoreDevice.input']).options)).not.toHaveProperty('payloadURL');
  expect(xpc).toHaveBeenCalledWith('com.apple.coredevice.appservice', signal);
  expect(close).toHaveBeenCalledTimes(2);
});

it('sends bitmap keyboard reports to the registered service and removes it', async () => {
  const serviceID = 4711n;
  const create = vi.fn(async (input: XpcRecord) => xpcRecord(input.payload).createService ? { serviceID } : {});
  const send = vi.fn(async (_input: XpcRecord) => {});
  const close = vi.fn();
  const media = { request: async () => ({ 'CoreDevice.output': { connection: { streamConfig: { RemoteSSRC: 1n } } } }), close: vi.fn() };
  const touchWire = { request: async () => ({}), close: vi.fn() };
  const keyboardWire = { request: create, send, close };
  const services = {
    xpc: vi.fn().mockResolvedValueOnce(media).mockResolvedValueOnce(touchWire).mockResolvedValueOnce(keyboardWire),
    tunnel: { local: 'fd00::1', remote: 'fd00::2', receiveUdp: () => ({ port: 10000, firstPacket: async () => {}, close: vi.fn() }) },
  } as unknown as DeviceServices;
  const signal = new AbortController().signal;
  const touch = await NativeTouch.open(services, signal);
  try {
    const keyboard = await touch.keyboard(signal);
    try { await keyboard.commandV(); }
    finally { await keyboard.close(); }
    expect(create).toHaveBeenNthCalledWith(2, expect.objectContaining({ payload: { createService: { _0: expect.objectContaining({
      _CoreDevice_codablePropertyStorage: expect.objectContaining({
        ReportDescriptor: { data: expect.objectContaining({ length: 56 }) },
      }),
    }) } } }), signal);
    const payloads = send.mock.calls.map(([input]) => xpcRecord(input.payload));
    const reports = payloads.slice(0, 3).map(payload => xpcRecord(payload.send));
    expect(reports.map(report => report._1)).toEqual([serviceID, serviceID, serviceID]);
    expect(reports.map(report => {
      const bytes = report._0 as Buffer;
      return [bytes.length, bytes[0], bytes[1 + (0x19 >> 3)], bytes[1 + (0xe3 >> 3)]];
    })).toEqual([[39, 1, 0, 8], [39, 1, 2, 8], [39, 1, 0, 0]]);
    expect(payloads[3]).toEqual({ removeService: { _0: serviceID } });
    expect(close).toHaveBeenCalledOnce();
  } finally { await touch.close(); }
});

const textType = 'public.utf8-plain-text';
const textItem = (text: string) => ({ types: [textType], data: { [textType]: { data: Buffer.from(text) } } });

function clipboardFixture(initial: Xpc[]) {
  let items = initial;
  let changeCount = 0n;
  const copy = (updated: Xpc[]) => { items = updated; changeCount++; };
  const request = vi.fn(async (input: XpcRecord) => {
    if (input.command === 'PULL') return { command: 'PULL_REPLY', pasteboard: { items, metadata: { changeCount } } };
    if (input.command !== 'SET' || !Array.isArray(input.items)) throw new Error('Unexpected pasteboard request');
    copy(input.items);
    return { command: 'SET_REPLY' };
  });
  const close = vi.fn();
  const services = { xpc: async () => ({ request, close }) } as unknown as DeviceServices;
  return { services, copy, request, close, items: () => items };
}

it('restores the original iPhone clipboard when the paste callback fails', async () => {
  const original = [textItem('fixture')];
  const { services, items, close } = clipboardFixture(original);
  await expect(pasteViaClipboard(services, '雾蓝测', new AbortController().signal, async () => {
    expect(items()).toEqual([textItem('雾蓝测')]);
    throw new Error('Input was interrupted');
  })).rejects.toThrow('Input was interrupted');
  expect(items()).toEqual(original);
  expect(close).toHaveBeenCalledTimes(2);
});

it('preserves a newer clipboard copy even when its text equals the staged text', async () => {
  const { services, copy, items, request } = clipboardFixture([textItem('fixture')]);
  await pasteViaClipboard(services, '雾蓝测', new AbortController().signal, async () => copy([textItem('雾蓝测')]));
  expect(items()).toEqual([textItem('雾蓝测')]);
  expect(request.mock.calls.filter(([input]) => input.command === 'SET')).toHaveLength(1);
});

it('refuses to replace an iPhone clipboard item that is only available by reference', async () => {
  const original = [{ types: [textType], data: { [textType]: { promised: {} } } }];
  const { services, items, request } = clipboardFixture(original);
  const paste = vi.fn(async () => {});
  await expect(pasteViaClipboard(services, '雾蓝测', new AbortController().signal, paste)).rejects.toThrow('cannot safely be restored');
  expect(paste).not.toHaveBeenCalled();
  expect(request).toHaveBeenCalledOnce();
  expect(items()).toEqual(original);
});

it('serializes concurrent screenshots and retries when CoreDevice reports capture in progress', async () => {
  const firstPng = Buffer.from('png-1');
  const secondPng = Buffer.from('png-2');
  let active = 0;
  let maxActive = 0;
  let calls = 0;
  const request = vi.fn(async () => {
    calls++;
    active++;
    maxActive = Math.max(maxActive, active);
    try {
      await new Promise(resolve => setTimeout(resolve, 25));
      if (calls === 2) {
        return {
          'CoreDevice.error': {
            userInfo: { NSLocalizedDescription: 'A screenshot capture is already in progress.' },
          },
        };
      }
      return { 'CoreDevice.output': { image: calls === 1 ? firstPng : secondPng } };
    } finally {
      active--;
    }
  });
  const close = vi.fn();
  const xpc = vi.fn().mockResolvedValue({ request, close });
  const apps = new NativeAppService({ xpc } as unknown as DeviceServices);
  const signal = new AbortController().signal;
  const [a, b] = await Promise.all([apps.screenshot(signal), apps.screenshot(signal)]);
  expect(maxActive).toBe(1);
  expect(a).toEqual(firstPng);
  expect(b).toEqual(secondPng);
  expect(request).toHaveBeenCalledTimes(3);
  expect(close).not.toHaveBeenCalled();
});

it('pipelines multiple TCP segments in flight and advances on cumulative ACKs', async () => {
  const input = new StreamBuffer();
  const local = 'fd00::2';
  const remote = 'fd00::1';
  const reply = Buffer.from(JSON.stringify({
    clientParameters: { address: local, mtu: 1500 },
    serverAddress: remote,
    serverRSDPort: 49152,
  }));
  const replyHeader = Buffer.alloc(10);
  replyHeader.write('CDTunnel', 0, 'ascii');
  replyHeader.writeUInt16BE(reply.length, 8);
  input.push(Buffer.concat([replyHeader, reply]));

  const receivedChunks: Buffer[] = [];
  let peerSeq = 1000;
  let expectedClientSeq = 0;
  let clientPort = 0;
  let remotePort = 0;
  let inFlightBeforeAck = 0;

  function buildPeerPacket(flags: number, ackNum: number, window = 65535) {
    const header = Buffer.alloc(40);
    header[0] = 0x60;
    header.writeUInt16BE(20, 4);
    header[6] = 6;
    header[7] = 64;
    // src = fd00::1, dst = fd00::2
    header.writeUInt16BE(0xfd00, 8);
    header.writeUInt16BE(1, 22);
    header.writeUInt16BE(0xfd00, 24);
    header.writeUInt16BE(2, 38);
    const tcp = Buffer.alloc(20);
    tcp.writeUInt16BE(remotePort, 0);
    tcp.writeUInt16BE(clientPort, 2);
    tcp.writeUInt32BE(peerSeq >>> 0, 4);
    tcp.writeUInt32BE(ackNum >>> 0, 8);
    tcp[12] = 5 << 4;
    tcp[13] = flags;
    tcp.writeUInt16BE(window, 14);
    return Buffer.concat([header, tcp]);
  }

  const write = vi.fn(async (bytes: Buffer) => {
    if (bytes.subarray(0, 8).toString('ascii') === 'CDTunnel') return;
    if (bytes.length < 60 || (bytes[0] >> 4) !== 6 || bytes[6] !== 6) return;
    const tcp = bytes.subarray(40);
    const dataOffset = (tcp[12] >> 4) * 4;
    const flags = tcp[13];
    const seq = tcp.readUInt32BE(4);
    const payload = tcp.subarray(dataOffset);
    clientPort = tcp.readUInt16BE(0);
    remotePort = tcp.readUInt16BE(2);
    if (flags & 2) {
      expectedClientSeq = (seq + 1) >>> 0;
      const synAck = buildPeerPacket(2 | 16, expectedClientSeq);
      peerSeq = (peerSeq + 1) >>> 0;
      queueMicrotask(() => input.push(synAck));
      return;
    }
    if (payload.length && seq === expectedClientSeq) {
      receivedChunks.push(Buffer.from(payload));
      expectedClientSeq = (expectedClientSeq + payload.length) >>> 0;
      inFlightBeforeAck++;
      // Only send a cumulative ACK once PSH is set (end of burst/payload).
      if (flags & 8) {
        const ackNum = expectedClientSeq;
        queueMicrotask(() => input.push(buildPeerPacket(16, ackNum)));
      }
    }
  });

  const signal = AbortSignal.timeout(5_000);
  const tunnel = await DeviceTunnel.open({ read: input.read.bind(input), write, close: () => input.end() }, signal);
  try {
    const conn = await tunnel.connect(50000, signal);
    const payload = Buffer.alloc(10_000, 0x42);
    await conn.write(payload);
    expect(Buffer.concat(receivedChunks)).toEqual(payload);
    expect(inFlightBeforeAck).toBeGreaterThan(5);
    conn.close();
  } finally {
    tunnel.close();
  }
});

it('caps outbound TCP segments at 1400 bytes even when the tunnel MTU and peer MSS are 16 KB', async () => {
  const input = new StreamBuffer();
  const local = 'fd00::2';
  const remote = 'fd00::1';
  const reply = Buffer.from(JSON.stringify({
    clientParameters: { address: local, mtu: 16000 },
    serverAddress: remote,
    serverRSDPort: 49152,
  }));
  const replyHeader = Buffer.alloc(10);
  replyHeader.write('CDTunnel', 0, 'ascii');
  replyHeader.writeUInt16BE(reply.length, 8);
  input.push(Buffer.concat([replyHeader, reply]));

  const segmentLengths: number[] = [];
  let peerSeq = 2000;
  let expectedClientSeq = 0;
  let clientPort = 0;
  let remotePort = 0;

  function buildPeerPacket(flags: number, ackNum: number, mss?: number) {
    const options = mss === undefined ? Buffer.alloc(0) : Buffer.from([2, 4, mss >> 8, mss & 0xff]);
    const tcp = Buffer.alloc(20 + options.length);
    tcp.writeUInt16BE(remotePort, 0);
    tcp.writeUInt16BE(clientPort, 2);
    tcp.writeUInt32BE(peerSeq >>> 0, 4);
    tcp.writeUInt32BE(ackNum >>> 0, 8);
    tcp[12] = ((20 + options.length) / 4) << 4;
    tcp[13] = flags;
    tcp.writeUInt16BE(65535, 14);
    options.copy(tcp, 20);
    const header = Buffer.alloc(40);
    header[0] = 0x60;
    header.writeUInt16BE(tcp.length, 4);
    header[6] = 6;
    header[7] = 64;
    header.writeUInt16BE(0xfd00, 8);
    header.writeUInt16BE(1, 22);
    header.writeUInt16BE(0xfd00, 24);
    header.writeUInt16BE(2, 38);
    return Buffer.concat([header, tcp]);
  }

  const write = vi.fn(async (bytes: Buffer) => {
    if (bytes.subarray(0, 8).toString('ascii') === 'CDTunnel') return;
    if (bytes.length < 60 || (bytes[0] >> 4) !== 6 || bytes[6] !== 6) return;
    const tcp = bytes.subarray(40);
    const dataOffset = (tcp[12] >> 4) * 4;
    const flags = tcp[13];
    const seq = tcp.readUInt32BE(4);
    const payload = tcp.subarray(dataOffset);
    clientPort = tcp.readUInt16BE(0);
    remotePort = tcp.readUInt16BE(2);
    if (flags & 2) {
      expectedClientSeq = (seq + 1) >>> 0;
      const synAck = buildPeerPacket(2 | 16, expectedClientSeq, 15940);
      peerSeq = (peerSeq + 1) >>> 0;
      queueMicrotask(() => input.push(synAck));
      return;
    }
    if (payload.length && seq === expectedClientSeq) {
      segmentLengths.push(payload.length);
      expectedClientSeq = (expectedClientSeq + payload.length) >>> 0;
      if (flags & 8) {
        const ackNum = expectedClientSeq;
        queueMicrotask(() => input.push(buildPeerPacket(16, ackNum)));
      }
    }
  });

  const signal = AbortSignal.timeout(5_000);
  const tunnel = await DeviceTunnel.open({ read: input.read.bind(input), write, close: () => input.end() }, signal);
  try {
    expect(tunnel.segmentSize).toBe(15940);
    const conn = await tunnel.connect(50000, signal);
    await conn.write(Buffer.alloc(5000, 0x7a));
    expect(segmentLengths).toEqual([1400, 1400, 1400, 800]);
    conn.close();
  } finally {
    tunnel.close();
  }
});

it('closes the tunnel before downloading uncached or corrupt developer image files', async () => {
  const cacheRoot = mkdtempSync(join(tmpdir(), 'mearl-ddi-cache-'));
  const previousEnv = process.env.MEARL_IOS_DDI_CACHE_DIR;
  process.env.MEARL_IOS_DDI_CACHE_DIR = cacheRoot;
  const order: string[] = [];
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
    order.push('fetch');
    return new Response(null, { status: 503 });
  });
  try {
    // Seed size-matching but corrupt (zeroed) cache files to ensure SHA-256 verification catches them.
    const revDir = join(cacheRoot, 'a9ae4c1c47105d195d860badf04c0e2a835b99d8');
    mkdirSync(revDir, { recursive: true });
    writeFileSync(join(revDir, 'BuildManifest.plist'), Buffer.alloc(804097));
    writeFileSync(join(revDir, 'Image.dmg'), Buffer.alloc(17239040));
    writeFileSync(join(revDir, 'Image.dmg.trustcache'), Buffer.alloc(1851));
    writeFileSync(join(revDir, 'Image.dmg.cryptex_info'), Buffer.alloc(428));
    writeFileSync(join(revDir, 'Image.dmg.root_hash'), Buffer.alloc(229));

    const request = vi.fn().mockResolvedValue({ argv: {} });
    const closeXpc = vi.fn();
    const closeServices = vi.fn(() => { order.push('close-tunnel'); });
    const reconnect = vi.fn();
    const services = {
      xpc: vi.fn().mockResolvedValue({ request, close: closeXpc }),
      close: closeServices,
    } as unknown as DeviceServices;

    await expect(mountDeveloperImage(services, AbortSignal.timeout(5_000), reconnect)).rejects.toThrow('HTTP 503');
    expect(closeServices).toHaveBeenCalledOnce();
    expect(order[0]).toBe('close-tunnel');
    expect(order.slice(1).every(step => step === 'fetch')).toBe(true);
    expect(reconnect).not.toHaveBeenCalled();
  } finally {
    fetchSpy.mockRestore();
    if (previousEnv === undefined) delete process.env.MEARL_IOS_DDI_CACHE_DIR;
    else process.env.MEARL_IOS_DDI_CACHE_DIR = previousEnv;
    rmSync(cacheRoot, { recursive: true, force: true });
  }
});
