import { createConnection, type Socket } from 'node:net';
import { connect as connectTls } from 'node:tls';
import { once } from 'node:events';
import { X509Certificate } from 'node:crypto';
import { PageActionPreconditionError } from '@mearl/browser-core';
import { parsePlist, record, xmlPlist, type PlistRecord } from './plist.js';

const usbmuxPath = '/var/run/usbmuxd';
const maxMessage = 16 * 1024 * 1024;
const lockdownPort = 62078;

export interface ByteStream {
  read(size: number, signal?: AbortSignal): Promise<Buffer>;
  write(data: Buffer): Promise<void>;
  close(): void;
}

export class StreamBuffer {
  private chunks: Buffer[] = [];
  private offset = 0;
  private length = 0;
  private failure?: Error;
  private waiter?: () => void;

  push(bytes: Buffer) {
    if (!bytes.length || this.failure) return;
    this.chunks.push(bytes);
    this.length += bytes.length;
    if (this.length > maxMessage) this.end(new Error('iOS connection exceeded its receive buffer.'));
    this.waiter?.();
  }

  end(error = new Error('The iOS connection closed.')) {
    this.failure ??= error;
    this.waiter?.();
  }

  async read(size: number, signal?: AbortSignal): Promise<Buffer> {
    if (!Number.isSafeInteger(size) || size < 0 || size > maxMessage) throw new Error('Invalid iOS message length.');
    while (this.length < size) {
      signal?.throwIfAborted();
      if (this.failure) throw this.failure;
      if (this.waiter) throw new Error('Concurrent reads on an iOS byte stream.');
      await new Promise<void>((resolve, reject) => {
        const finish = () => {
          this.waiter = undefined;
          signal?.removeEventListener('abort', abort);
        };
        const abort = () => { finish(); reject(signal?.reason); };
        this.waiter = () => { finish(); resolve(); };
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) abort();
      });
    }
    signal?.throwIfAborted();
    if (!size) return Buffer.alloc(0);
    const first = this.chunks[0];
    if (size <= first.length - this.offset) {
      const data = first.subarray(this.offset, this.offset + size);
      this.consume(size);
      return data;
    }
    const data = Buffer.allocUnsafe(size);
    for (let position = 0; position < size;) {
      const chunk = this.chunks[0];
      const copied = chunk.copy(data, position, this.offset, this.offset + size - position);
      this.consume(copied);
      position += copied;
    }
    return data;
  }

  private consume(size: number) {
    this.length -= size;
    this.offset += size;
    if (this.offset === this.chunks[0].length) {
      this.chunks.shift();
      this.offset = 0;
    }
  }

  release() {
    const data = Buffer.concat([this.chunks[0]?.subarray(this.offset) ?? Buffer.alloc(0), ...this.chunks.slice(1)]);
    this.chunks = [];
    this.length = this.offset = 0;
    return data;
  }
}

export class SocketStream implements ByteStream {
  private readonly input = new StreamBuffer();
  private readonly data = (bytes: Buffer) => this.input.push(bytes);
  private readonly error = (error: Error) => this.input.end(error);
  private readonly ended = () => this.input.end();

  constructor(private readonly socket: Socket) {
    socket.on('data', this.data);
    socket.on('error', this.error);
    socket.once('close', this.ended);
    socket.resume();
  }

  read(size: number, signal?: AbortSignal) { return this.input.read(size, signal); }

  write(data: Buffer) {
    return new Promise<void>((resolve, reject) => this.socket.write(data, error => error ? reject(error) : resolve()));
  }

  close() { this.socket.destroy(); }

  async secure(pair: PlistRecord, signal: AbortSignal) {
    if (!Buffer.isBuffer(pair.HostCertificate) || !Buffer.isBuffer(pair.HostPrivateKey))
      throw new PageActionPreconditionError('The iPhone pairing record is incomplete. Reconnect the device and verify that it trusts this Mac.');
    this.socket.pause();
    this.socket.off('data', this.data);
    this.socket.off('error', this.error);
    this.socket.off('close', this.ended);
    const pending = this.input.release();
    if (pending.length) this.socket.unshift(pending);
    let client;
    try {
      // The endpoint is the selected device on the local usbmux socket. Trust is
      // established with lockdownd's pair record, and iOS uses a pairing certificate.
      client = connectTls({ socket: this.socket, cert: pair.HostCertificate, key: pair.HostPrivateKey,
        minVersion: 'TLSv1.2', rejectUnauthorized: false });
      const secured = new SocketStream(client);
      await once(client, 'secureConnect', { signal });
      if (Buffer.isBuffer(pair.DeviceCertificate)) {
        const certificate = new X509Certificate(pair.DeviceCertificate);
        if (client.getPeerX509Certificate()?.fingerprint256 !== certificate.fingerprint256)
          throw new PageActionPreconditionError('The iPhone certificate changed. Reconnect the device and check the Trust prompt.');
      }
      return secured;
    } catch (error) {
      client?.destroy();
      this.socket.destroy();
      throw error;
    }
  }
}

async function muxSocket(signal: AbortSignal) {
  signal.throwIfAborted();
  const socket = createConnection(usbmuxPath);
  const stream = new SocketStream(socket);
  try {
    await once(socket, 'connect', { signal });
    return stream;
  } catch (error) {
    stream.close();
    throw error;
  }
}

async function muxRequest(stream: ByteStream, message: PlistRecord, signal: AbortSignal) {
  const body = xmlPlist({ ClientVersionString: 'Mearl', ProgName: 'Mearl', kLibUSBMuxVersion: 3, ...message });
  const header = Buffer.alloc(16);
  header.writeUInt32LE(body.length + header.length);
  header.writeUInt32LE(1, 4);
  header.writeUInt32LE(8, 8);
  header.writeUInt32LE(1, 12);
  await stream.write(Buffer.concat([header, body]));
  const response = await stream.read(16, signal);
  const length = response.readUInt32LE() - 16;
  if (response.readUInt32LE(8) !== 8 || response.readUInt32LE(12) !== 1 || length < 1)
    throw new Error('Unexpected usbmux response.');
  return record(parsePlist(await stream.read(length, signal)));
}

export interface UsbDevice { id: string; number: number }

export interface MuxDevice extends UsbDevice { connection: 'usb' | 'wifi' }

export async function listMuxDevices(signal: AbortSignal = AbortSignal.timeout(4000)): Promise<MuxDevice[]> {
  const socket = await muxSocket(signal);
  try {
    const output = await muxRequest(socket, { MessageType: 'ListDevices' }, signal);
    if (!Array.isArray(output.DeviceList)) throw new Error('usbmux did not return a device list.');
    return output.DeviceList.flatMap(entry => {
      const device = record(entry);
      const properties = record(device.Properties);
      const id = properties.SerialNumber;
      const connection = properties.ConnectionType === 'USB' ? 'usb' : properties.ConnectionType === 'Network' ? 'wifi' : undefined;
      return connection && typeof id === 'string' && typeof device.DeviceID === 'number'
        ? [{ id, number: device.DeviceID, connection }] : [];
    });
  } finally { socket.close(); }
}

export async function listUsbDevices(signal?: AbortSignal): Promise<UsbDevice[]> {
  return (await listMuxDevices(signal)).flatMap(({ id, number, connection }) => connection === 'usb' ? [{ id, number }] : []);
}

async function muxConnect(device: UsbDevice, port: number, signal: AbortSignal) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('The iPhone returned an invalid service port.');
  const socket = await muxSocket(signal);
  try {
    const output = await muxRequest(socket, { MessageType: 'Connect', DeviceID: device.number,
      PortNumber: ((port & 255) << 8) | (port >> 8) }, signal);
    if (output.Number !== 0) throw new Error(`Unable to open iOS USB service (usbmux result ${output.Number}).`);
    return socket;
  } catch (error) {
    socket.close();
    throw error;
  }
}

async function pairingRecord(device: UsbDevice, signal: AbortSignal) {
  const socket = await muxSocket(signal);
  try {
    const response = await muxRequest(socket, { MessageType: 'ReadPairRecord', PairRecordID: device.id }, signal);
    if (!Buffer.isBuffer(response.PairRecordData))
      throw new PageActionPreconditionError('Unlock the iPhone and tap Trust to pair it with this Mac.');
    return record(parsePlist(response.PairRecordData));
  } finally { socket.close(); }
}

async function propertyRequest(socket: ByteStream, request: PlistRecord, signal: AbortSignal) {
  const bytes = xmlPlist(request);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  await socket.write(Buffer.concat([length, bytes]));
  return record(parsePlist(await socket.read((await socket.read(4, signal)).readUInt32BE(), signal)));
}

export class Lockdown {
  private constructor(private readonly device: UsbDevice, private readonly pair: PlistRecord,
    private readonly stream: SocketStream) {}

  static async open(device: UsbDevice, signal: AbortSignal) {
    const pair = await pairingRecord(device, signal);
    const socket = await muxConnect(device, lockdownPort, signal);
    try {
      const start = await propertyRequest(socket, { Label: 'Mearl', Request: 'StartSession',
        HostID: pair.HostID, SystemBUID: pair.SystemBUID }, signal);
      if (start.Error || !start.SessionID)
        throw new PageActionPreconditionError('Unlock the iPhone and verify that it trusts this Mac.');
      return new Lockdown(device, pair, start.EnableSessionSSL ? await socket.secure(pair, signal) : socket);
    } catch (error) {
      socket.close();
      throw error;
    }
  }

  async value(key: string, signal: AbortSignal, domain?: string) {
    const response = await propertyRequest(this.stream, { Label: 'Mearl', Request: 'GetValue', Key: key,
      ...(domain ? { Domain: domain } : {}) }, signal);
    return response.Value;
  }

  async service(name: string, signal: AbortSignal): Promise<ByteStream> {
    const response = await propertyRequest(this.stream, { Label: 'Mearl', Request: 'StartService', Service: name }, signal);
    if (typeof response.Port !== 'number' || response.Error)
      throw new Error(`The iPhone could not start ${name} (${response.Error ?? 'missing port'}).`);
    const socket = await muxConnect(this.device, response.Port, signal);
    return response.EnableServiceSSL ? await socket.secure(this.pair, signal) : socket;
  }

  async appPath(bundleId: string, signal: AbortSignal) {
    const stream = await this.service('com.apple.mobile.installation_proxy', signal);
    try {
      const response = await propertyRequest(stream, { Command: 'Lookup', ClientOptions: {
        BundleIDs: [bundleId], ReturnAttributes: ['CFBundleIdentifier', 'Path'],
      } }, signal);
      const apps = record(response.LookupResult ?? {});
      const app = record(apps[bundleId] ?? {});
      return typeof app.Path === 'string' ? app.Path : undefined;
    } finally { stream.close(); }
  }

  async revealDeveloperMode(signal: AbortSignal) {
    const stream = await this.service('com.apple.amfi.lockdown', signal);
    try { return (await propertyRequest(stream, { action: 0 }, signal)).success === true; }
    finally { stream.close(); }
  }

  close() { this.stream.close(); }
}
