import { randomUUID } from 'node:crypto';
import type { ByteStream } from './usb.js';
import type { DeviceTunnel } from './tunnel.js';

const wrapperMagic = 0x29b00b92;
const payloadMagic = 0x42133742;
enum XpcType { Null = 0x1000, Bool = 0x2000, Int = 0x3000, UInt = 0x4000, Float = 0x5000,
  Date = 0x7000, Data = 0x8000, String = 0x9000, Uuid = 0xa000, FileDescriptor = 0xb000,
  SharedMemory = 0xc000, Array = 0xe000, Dictionary = 0xf000, FileTransfer = 0x1a000 }

export class XpcUuid {
  constructor(readonly text: string = randomUUID()) {}
}

export class XpcInt {
  constructor(readonly value: number) {}
}

export class XpcFileTransfer {
  constructor(readonly id: number, readonly bytes: Buffer) {}
}

export type Xpc = boolean | number | bigint | string | Buffer | null | XpcUuid | XpcInt | XpcFileTransfer | Xpc[] | XpcRecord;
export type XpcRecord = { [key: string]: Xpc };
export function xpcRecord(value: unknown): XpcRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Buffer.isBuffer(value) ||
      value instanceof XpcUuid || value instanceof XpcInt || value instanceof XpcFileTransfer)
    throw new Error('Expected an iOS service dictionary.');
  return value as XpcRecord;
}

function word(value: number) {
  const data = Buffer.alloc(4);
  data.writeUInt32LE(value);
  return data;
}

function wide(value: bigint) {
  const data = Buffer.alloc(8);
  data.writeBigUInt64LE(BigInt.asUintN(64, value));
  return data;
}

function align(data: Buffer) {
  return data.length % 4 ? Buffer.concat([data, Buffer.alloc(4 - data.length % 4)]) : data;
}

function container(items: Buffer[], count: number) {
  const body = Buffer.concat([word(count), ...items]);
  return Buffer.concat([word(body.length), body]);
}

function encode(value: Xpc): Buffer {
  const pack = (type: XpcType, ...parts: Buffer[]) => Buffer.concat([word(type), ...parts]);
  if (value === null) return word(XpcType.Null);
  if (value instanceof XpcInt) return pack(XpcType.Int, wide(BigInt(value.value)));
  if (value instanceof XpcUuid) return pack(XpcType.Uuid, Buffer.from(value.text.replaceAll('-', ''), 'hex'));
  if (value instanceof XpcFileTransfer)
    return pack(XpcType.FileTransfer, wide(BigInt(value.id)), encode({ s: BigInt(value.bytes.length) }));
  if (typeof value === 'boolean') return pack(XpcType.Bool, word(Number(value)));
  if (typeof value === 'bigint') return pack(value < 0n ? XpcType.Int : XpcType.UInt, wide(value));
  if (typeof value === 'number') {
    const data = Buffer.alloc(8);
    data.writeDoubleLE(value);
    return pack(XpcType.Float, data);
  }
  if (typeof value === 'string' || Buffer.isBuffer(value)) {
    const data = typeof value === 'string' ? Buffer.from(value + '\0') : value;
    return pack(typeof value === 'string' ? XpcType.String : XpcType.Data, word(data.length), align(data));
  }
  if (Array.isArray(value)) return pack(XpcType.Array, container(value.map(encode), value.length));
  const entries = Object.entries(value);
  const items = entries.flatMap(([key, val]) => [align(Buffer.from(key + '\0')), encode(val)]);
  return pack(XpcType.Dictionary, container(items, entries.length));
}

class XpcReader {
  private position = 0;
  constructor(private readonly data: Buffer) {}

  private read(length: number) {
    if (length < 0 || this.position + length > this.data.length) throw new Error('Truncated RemoteXPC value.');
    const data = this.data.subarray(this.position, this.position + length);
    this.position += length;
    return data;
  }

  private word() { return this.read(4).readUInt32LE(); }
  private string() {
    const end = this.data.indexOf(0, this.position);
    if (end < 0) throw new Error('Invalid RemoteXPC string.');
    const start = this.position;
    this.read(Math.ceil((end - start + 1) / 4) * 4);
    return this.data.toString('utf8', start, end);
  }

  value(depth = 0): Xpc {
    if (depth > 96) throw new Error('RemoteXPC response is too deeply nested.');
    const type = this.word();
    switch (type) {
      case XpcType.Null: return null;
      case XpcType.Bool: return this.word() !== 0;
      case XpcType.Int: return this.read(8).readBigInt64LE();
      case XpcType.UInt: return this.read(8).readBigUInt64LE();
      case XpcType.Float: return this.read(8).readDoubleLE();
      case XpcType.Date: return this.read(8).readBigInt64LE();
      case XpcType.FileDescriptor: return this.word();
      case XpcType.SharedMemory: { const size = this.word(); this.read(4); return size; }
      case XpcType.Uuid: return new XpcUuid(this.read(16).toString('hex').replace(/^(........)(....)(....)(....)(............)$/, '$1-$2-$3-$4-$5'));
      case XpcType.Data:
      case XpcType.String: {
        const length = this.word();
        const data = this.read(Math.ceil(length / 4) * 4);
        return type === XpcType.String ? data.toString('utf8', 0, Math.max(0, length - 1)) : data.subarray(0, length);
      }
      case XpcType.FileTransfer: return { stream: this.read(8).readBigUInt64LE(), data: this.value(depth + 1) };
      case XpcType.Array:
      case XpcType.Dictionary: {
        const body = new XpcReader(this.read(this.word()));
        const count = body.word();
        if (count > 150_000) throw new Error('RemoteXPC collection is too large.');
        if (type === XpcType.Array) return Array.from({ length: count }, () => body.value(depth + 1));
        const items = Array.from({ length: count }, () => [body.string(), body.value(depth + 1)] as const);
        return Object.fromEntries(items);
      }
      default: throw new Error(`Unsupported RemoteXPC value (0x${type.toString(16)}).`);
    }
  }
}

function wrapper(flags: number, id = 0n, value?: Xpc) {
  const payload = value === undefined ? Buffer.alloc(0) : Buffer.concat([word(payloadMagic), word(5), encode(value)]);
  return Buffer.concat([word(wrapperMagic), word(flags), wide(BigInt(payload.length)), wide(id), payload]);
}

function frame(type: number, flags: number, stream: number, body: Buffer = Buffer.alloc(0)) {
  const header = Buffer.alloc(9);
  header.writeUIntBE(body.length, 0, 3);
  header[3] = type;
  header[4] = flags;
  header.writeUInt32BE(stream, 5);
  return Buffer.concat([header, body]);
}

function increment(bytes: number) {
  const body = Buffer.alloc(4);
  body.writeUInt32BE(bytes);
  return body;
}

const windowSize = 16 * 1024 * 1024;
const defaultPeerWindow = 65535;
const maxDataFrame = 16384;
// MAX_CONCURRENT_STREAMS=100, INITIAL_WINDOW_SIZE=16MiB, MAX_FRAME_SIZE=1MiB.
const initialSettings = Buffer.from([
  0, 3, 0, 0, 0, 100,
  0, 4, 1, 0, 0, 0,
  0, 5, 0, 16, 0, 0,
]);
const hostIdentity = new XpcUuid();

export class RemoteXpc {
  private id = 3n;
  private readonly input = new Map<number, { chunks: Buffer[]; length: number }>();
  private readonly values: XpcRecord[] = [];
  private readonly window = new Map<number, number>();
  private peerInitialWindow = defaultPeerWindow;
  private peerConnectionWindow = defaultPeerWindow;
  private readonly peerStreamWindows = new Map<number, number>();
  private readonly finishedTransfers = new Set<number>();
  private nextTransferStream = 5;

  private constructor(private readonly wire: ByteStream) {}

  static async open(wire: ByteStream, signal: AbortSignal) {
    try {
      const connection = new RemoteXpc(wire);
      const initial = wrapper(0x1, 1n, {});
      const end = wrapper(0x201);
      const reply = wrapper(0x400001);
      connection.usePeerWindow(1, initial.length + end.length);
      connection.usePeerWindow(3, reply.length);
      await wire.write(Buffer.concat([Buffer.from('PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n'),
        frame(4, 0, 0, initialSettings), frame(8, 0, 0, increment(windowSize - defaultPeerWindow)),
        frame(1, 4, 1), frame(0, 0, 1, initial), frame(1, 4, 3),
        frame(0, 0, 1, end), frame(0, 0, 3, reply)]));
      while (await connection.receiveFrame(signal) !== 4) { /* Wait for HTTP/2 settings. */ }
      return connection;
    } catch (error) { wire.close(); throw error; }
  }

  async announceRsd() {
    await this.send({ MessageType: 'Handshake', MessagingProtocolVersion: 7n, UUID: hostIdentity,
      Properties: { RemoteXPCVersionFlags: 0x0100000000000006n }, Services: {} });
  }

  async send(value: XpcRecord, wantsReply = false, signal = AbortSignal.timeout(15_000)) {
    const payload = wrapper(wantsReply ? 0x10101 : 0x101, this.id, value);
    this.id += 2n;
    if (payload.length > maxDataFrame) throw new Error('iOS request exceeds the supported RemoteXPC frame size.');
    await this.writeData(1, payload, signal);
  }

  async request(value: XpcRecord, signal: AbortSignal) {
    await this.send(value, true, signal);
    return this.receive(signal);
  }

  async sendFile(transfer: XpcFileTransfer, signal: AbortSignal) {
    signal.throwIfAborted();
    const stream = this.nextTransferStream;
    this.nextTransferStream += 2;
    await this.wire.write(frame(1, 4, stream));
    // The XPC message ID associates this stream with the file in the request.
    await this.writeData(stream, wrapper(0x100001, BigInt(transfer.id)), signal);
    await this.writeData(stream, transfer.bytes, signal);
    await this.wire.write(frame(0, 1, stream));
    this.finishedTransfers.add(stream);
  }

  private usePeerWindow(stream: number, bytes: number) {
    this.peerConnectionWindow -= bytes;
    this.peerStreamWindows.set(stream, (this.peerStreamWindows.get(stream) ?? this.peerInitialWindow) - bytes);
  }

  private async writeData(stream: number, bytes: Buffer, signal: AbortSignal) {
    for (let offset = 0; offset < bytes.length;) {
      signal.throwIfAborted();
      const budget = Math.min(this.peerConnectionWindow, this.peerStreamWindows.get(stream) ?? this.peerInitialWindow);
      if (budget <= 0) {
        await this.receiveFrame(signal);
        continue;
      }
      const size = Math.min(budget, maxDataFrame, bytes.length - offset);
      const output = frame(0, 0, stream, bytes.subarray(offset, offset + size));
      this.usePeerWindow(stream, size);
      await this.wire.write(output);
      offset += size;
    }
  }

  async receive(signal: AbortSignal): Promise<XpcRecord> {
    while (!this.values.length) await this.receiveFrame(signal);
    return this.values.shift()!;
  }

  private async receiveFrame(signal: AbortSignal) {
    const header = await this.wire.read(9, signal);
    const body = await this.wire.read(header.readUIntBE(0, 3), signal);
    const type = header[3];
    const stream = header.readUInt32BE(5) & 0x7fffffff;
    if (type === 4 && !(header[4] & 1)) {
      for (let offset = 0; offset + 6 <= body.length; offset += 6) {
        if (body.readUInt16BE(offset) !== 4) continue;
        const initial = body.readUInt32BE(offset + 2);
        const change = initial - this.peerInitialWindow;
        this.peerInitialWindow = initial;
        for (const [id, value] of this.peerStreamWindows) this.peerStreamWindows.set(id, value + change);
      }
      await this.wire.write(frame(4, 1, 0));
    }
    if (type === 8) {
      const increase = body.readUInt32BE() & 0x7fffffff;
      if (stream) this.peerStreamWindows.set(stream, (this.peerStreamWindows.get(stream) ?? this.peerInitialWindow) + increase);
      else this.peerConnectionWindow += increase;
    }
    if (type === 6 && !(header[4] & 1)) await this.wire.write(frame(6, 1, 0, body));
    if (type === 7 || (type === 3 && !this.finishedTransfers.has(stream)))
      throw new Error(`iOS closed its RemoteXPC stream (HTTP/2 frame ${type}).`);
    if (type === 0 && body.length) {
      const received = (this.window.get(stream) ?? 0) + body.length;
      if (received > 1024 * 1024) {
        this.window.delete(stream);
        await this.wire.write(Buffer.concat([frame(8, 0, 0, increment(received)), frame(8, 0, stream, increment(received))]));
      } else this.window.set(stream, received);
      this.decodeData(stream, body);
    }
    return type;
  }

  private decodeData(stream: number, body: Buffer) {
    let state = this.input.get(stream);
    if (!state) {
      state = { chunks: [body], length: body.length };
      this.input.set(stream, state);
    } else {
      state.chunks.push(body);
      state.length += body.length;
    }

    while (state.length >= 24) {
      let header = state.chunks[0];
      if (header.length < 24) {
        const merged = Buffer.concat(state.chunks, state.length);
        state.chunks = [merged];
        header = merged;
      }
      if (header.readUInt32LE(0) !== wrapperMagic) throw new Error('Invalid RemoteXPC message.');
      const size = header.readBigUInt64LE(8);
      if (size > BigInt(windowSize)) throw new Error('RemoteXPC message is too large.');
      const end = Number(size) + 24;
      if (state.length < end) break;

      const data = state.chunks.length === 1 ? state.chunks[0] : Buffer.concat(state.chunks, state.length);
      if (size) {
        if (size < 12 || data.readUInt32LE(24) !== payloadMagic || data.readUInt32LE(28) !== 5)
          throw new Error('Invalid RemoteXPC payload.');
        const value = xpcRecord(new XpcReader(data.subarray(32, end)).value());
        if (Object.keys(value).length) this.values.push(value);
      }
      const remaining = data.subarray(end);
      if (remaining.length) {
        state.chunks = [remaining];
        state.length = remaining.length;
      } else {
        this.input.delete(stream);
        return;
      }
    }
  }

  close() { this.wire.close(); }
}

export class DeviceServices {
  private constructor(readonly tunnel: DeviceTunnel, private readonly index: RemoteXpc, private readonly ports: Map<string, number>) {}

  static async discover(tunnel: DeviceTunnel, signal: AbortSignal) {
    const index = await RemoteXpc.open(await tunnel.connect(tunnel.rsdPort, signal), signal);
    try {
      await index.announceRsd();
      const catalog = xpcRecord((await index.receive(signal)).Services);
      const services = new Map<string, number>();
      for (const [name, value] of Object.entries(catalog)) {
        const port = Number(xpcRecord(value).Port);
        if (Number.isInteger(port) && port > 0 && port < 65536) services.set(name, port);
      }
      return new DeviceServices(tunnel, index, services);
    } catch (error) { index.close(); throw error; }
  }

  has(name: string) { return this.ports.has(name); }

  connect(name: string, signal: AbortSignal) {
    const port = this.ports.get(name);
    if (!port) throw new Error(`The iPhone does not expose ${name}. Check Developer Mode and the mounted developer image.`);
    return this.tunnel.connect(port, signal);
  }

  async xpc(name: string, signal: AbortSignal) { return RemoteXpc.open(await this.connect(name, signal), signal); }

  close() { this.index.close(); this.tunnel.close(); }
}
