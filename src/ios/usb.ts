import { execFile } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { createConnection, isIP, type Socket } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { connect as connectTls } from 'node:tls';
import { once } from 'node:events';
import { X509Certificate } from 'node:crypto';
import { promisify } from 'node:util';
import { PageActionPreconditionError } from '@mearl/browser-core';
import { parsePlist, record, xmlPlist, type Plist, type PlistRecord } from './plist.js';

const execFileAsync = promisify(execFile);
const usbmuxPath = '/var/run/usbmuxd';
const maxMessage = 16 * 1024 * 1024;
const lockdownPort = 62078;
const wifiDevicesEnv = 'MEARL_IOS_WIFI_DEVICES';
const pairingDirEnv = 'MEARL_IOS_PAIRING_DIR';
const validPairingId = /^[0-9A-Fa-f-]+$/;

export function iosPairingDir(): string {
  const override = process.env[pairingDirEnv]?.trim();
  return override || join(homedir(), '.mearl', 'ios-lockdown');
}

function isValidPairingRecord(data: PlistRecord): boolean {
  return typeof data.HostID === 'string' && Boolean(data.HostID)
    && typeof data.SystemBUID === 'string' && Boolean(data.SystemBUID)
    && Buffer.isBuffer(data.HostCertificate) && data.HostCertificate.length > 0
    && Buffer.isBuffer(data.HostPrivateKey) && data.HostPrivateKey.length > 0;
}

export async function readLocalPairingRecord(id: string): Promise<PlistRecord | undefined> {
  if (!validPairingId.test(id)) return undefined;
  const dir = iosPairingDir();
  const tryRead = async (filename: string): Promise<PlistRecord | undefined> => {
    try {
      const raw = await readFile(join(dir, filename));
      const parsed = record(parsePlist(raw));
      return isValidPairingRecord(parsed) ? parsed : undefined;
    } catch {
      return undefined;
    }
  };
  const exact = await tryRead(`${id}.plist`);
  if (exact) return exact;
  // On case-sensitive filesystems (e.g. Linux ext4), match macOS uppercase UDID filenames case-insensitively.
  try {
    const target = `${id}.plist`.toLowerCase();
    const match = (await readdir(dir)).find(name => name.toLowerCase() === target);
    return match ? await tryRead(match) : undefined;
  } catch {
    return undefined;
  }
}

export async function listLocalPairingDeviceIds(): Promise<string[]> {
  let entries: string[];
  try {
    entries = await readdir(iosPairingDir());
  } catch {
    return [];
  }
  const ids: string[] = [];
  for (const name of entries) {
    if (!name.endsWith('.plist')) continue;
    const id = name.slice(0, -'.plist'.length);
    if (!validPairingId.test(id)) continue;
    if (await readLocalPairingRecord(id)) ids.push(id);
  }
  return ids;
}

function missingPairingHelp(): string {
  if (process.platform === 'darwin') {
    return 'Unlock the iPhone and tap Trust to pair it with this Mac, or place <UDID>.plist in ~/.mearl/ios-lockdown/ (or MEARL_IOS_PAIRING_DIR).';
  }
  return 'No iPhone pairing record found. Copy /var/db/lockdown/<UDID>.plist from a paired Mac to ~/.mearl/ios-lockdown/<UDID>.plist (or set MEARL_IOS_PAIRING_DIR), or pair via local usbmuxd.';
}

export interface ByteStream {
  read(size: number, signal?: AbortSignal): Promise<Buffer>;
  readAny?(signal?: AbortSignal): Promise<Buffer>;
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

  async readAny(signal?: AbortSignal): Promise<Buffer> {
    while (this.length === 0) {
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
    const available = this.length;
    return this.read(Math.min(available, 65_536), signal);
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
  readAny(signal?: AbortSignal) { return this.input.readAny(signal); }

  write(data: Buffer) {
    return new Promise<void>((resolve, reject) => this.socket.write(data, error => error ? reject(error) : resolve()));
  }

  close() { this.socket.destroy(); }

  async secure(pair: PlistRecord, signal: AbortSignal) {
    if (!Buffer.isBuffer(pair.HostCertificate) || !Buffer.isBuffer(pair.HostPrivateKey))
      throw new PageActionPreconditionError('The iPhone pairing record is incomplete. Reconnect the device or re-import its pairing plist.');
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

export interface UsbDevice { id: string; number?: number; host?: string; connection?: 'usb' | 'wifi' }

export interface MuxDevice { id: string; number?: number; host?: string; connection: 'usb' | 'wifi'; name?: string }

function normalizeHost(raw: string): string | undefined {
  const trimmed = raw.trim();
  const host = trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed;
  return isIP(host) !== 0 ? host : undefined;
}

export function parseWifiDeviceSpec(spec: string): { id?: string; host: string } | undefined {
  const trimmed = spec.trim();
  if (!trimmed) return undefined;
  const at = trimmed.lastIndexOf('@');
  if (at > 0) {
    const id = trimmed.slice(0, at).trim();
    const host = normalizeHost(trimmed.slice(at + 1));
    return id && host ? { id, host } : undefined;
  }
  const host = normalizeHost(trimmed);
  return host ? { host } : undefined;
}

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
  return (await listMuxDevices(signal)).flatMap(({ id, number, connection }) => connection === 'usb' ? [{ id, number, connection }] : []);
}

async function tcpConnect(host: string, port: number, signal: AbortSignal): Promise<SocketStream> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('The iPhone returned an invalid service port.');
  if (isIP(host) === 0) throw new Error('Invalid iOS Wi-Fi IP address.');
  signal.throwIfAborted();
  const socket = createConnection({ host, port });
  const stream = new SocketStream(socket);
  try {
    await once(socket, 'connect', { signal });
    return stream;
  } catch (error) {
    stream.close();
    throw error;
  }
}

async function muxConnect(device: UsbDevice, port: number, signal: AbortSignal) {
  if (device.host) return tcpConnect(device.host, port, signal);
  if (typeof device.number !== 'number') throw new Error('The iPhone connection endpoint is incomplete.');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('The iPhone returned an invalid service port.');
  const socket = await muxSocket(signal);
  try {
    const output = await muxRequest(socket, { MessageType: 'Connect', DeviceID: device.number,
      PortNumber: ((port & 255) << 8) | (port >> 8) }, signal);
    if (output.Number !== 0) throw new Error(`Unable to open iOS service (usbmux result ${output.Number}).`);
    return socket;
  } catch (error) {
    socket.close();
    throw error;
  }
}

async function knownPhysicalDevices(signal: AbortSignal): Promise<Array<{ id: string; name?: string }>> {
  if (process.platform !== 'darwin') return [];
  try {
    const { stdout } = await execFileAsync('xcrun', ['devicectl', 'list', 'devices'], { signal, timeout: 4000, maxBuffer: 512 * 1024 });
    const found: Array<{ id: string; name?: string }> = [];
    for (const line of stdout.split(/\r?\n/)) {
      if (!/\bphysical\s*$/.test(line)) continue;
      const match = /^(.+?)\s{2,}.*?([0-9A-Fa-f-]{20,})\s+\(UDID\)/.exec(line);
      if (match) found.push({ name: match[1].trim(), id: match[2].trim() });
    }
    return found;
  } catch {
    return [];
  }
}

export async function probeWifiIosDevice(spec: string, signal: AbortSignal = AbortSignal.timeout(4000)): Promise<MuxDevice | undefined> {
  const parsed = parseWifiDeviceSpec(spec);
  if (!parsed) return undefined;
  let stream: SocketStream | undefined;
  try {
    stream = await tcpConnect(parsed.host, lockdownPort, signal);
    const nameResp = await propertyRequest(stream, { Label: 'Mearl', Request: 'GetValue', Key: 'DeviceName' }, signal).catch(() => undefined);
    const name = typeof nameResp?.Value === 'string' && nameResp.Value.trim() ? nameResp.Value.trim() : undefined;
    let id = parsed.id;
    if (!id) {
      const udidResp = await propertyRequest(stream, { Label: 'Mearl', Request: 'GetValue', Key: 'UniqueDeviceID' }, signal).catch(() => undefined);
      if (typeof udidResp?.Value === 'string' && udidResp.Value.trim()) id = udidResp.Value.trim();
    }
    stream.close();
    stream = undefined;
    if (!id) {
      const [macKnown, localIds] = await Promise.all([
        knownPhysicalDevices(signal),
        listLocalPairingDeviceIds(),
      ]);
      const seen = new Set(macKnown.map(entry => entry.id));
      const candidates: Array<{ id: string; name?: string; fromLocal?: boolean }> = [
        ...macKnown,
        ...localIds.filter(localId => !seen.has(localId)).map(localId => ({ id: localId, fromLocal: true })),
      ];
      const byName = name ? candidates.find(entry => entry.name === name) : undefined;
      if (byName) {
        id = byName.id;
      } else if (candidates.length === 1 && !candidates[0].fromLocal) {
        id = candidates[0].id;
      } else {
        for (const candidate of candidates) {
          if (signal.aborted) break;
          try {
            const pair = await pairingRecord({ id: candidate.id }, signal);
            const test = await tcpConnect(parsed.host, lockdownPort, signal);
            try {
              const start = await propertyRequest(test, { Label: 'Mearl', Request: 'StartSession',
                HostID: pair.HostID, SystemBUID: pair.SystemBUID }, signal);
              if (!start.Error && start.SessionID) { id = candidate.id; break; }
            } finally { test.close(); }
          } catch { /* try next paired device */ }
        }
      }
    }
    if (!id) return undefined;
    return { id, host: parsed.host, connection: 'wifi', ...(name ? { name } : {}) };
  } catch {
    return undefined;
  } finally {
    stream?.close();
  }
}

export async function listConfiguredWifiDevices(signal: AbortSignal = AbortSignal.timeout(4000)): Promise<MuxDevice[]> {
  const raw = process.env[wifiDevicesEnv]?.trim();
  if (!raw) return [];
  const specs = raw.split(',').map(item => item.trim()).filter(Boolean);
  if (!specs.length) return [];
  const results = await Promise.all(specs.map(spec => probeWifiIosDevice(spec, signal)));
  return results.filter((device): device is MuxDevice => Boolean(device));
}

export async function listIosDevices(signal: AbortSignal = AbortSignal.timeout(4000)): Promise<MuxDevice[]> {
  const [muxResult, wifiResult] = await Promise.allSettled([
    listMuxDevices(signal),
    listConfiguredWifiDevices(signal),
  ]);
  const configured = wifiResult.status === 'fulfilled' ? wifiResult.value : [];
  if (muxResult.status === 'rejected' && !configured.length) throw muxResult.reason;
  const devices = new Map<string, MuxDevice>();
  for (const device of muxResult.status === 'fulfilled' ? muxResult.value : []) {
    const existing = devices.get(device.id);
    if (!existing || device.connection === 'usb') devices.set(device.id, device);
  }
  for (const device of configured) {
    if (!devices.has(device.id)) devices.set(device.id, device);
  }
  return [...devices.values()];
}

export async function resolveIosDevice(
  phone: { id: string; connection?: string; host?: string },
  signal: AbortSignal = AbortSignal.timeout(4000),
): Promise<MuxDevice | undefined> {
  if (phone.host) return { id: phone.id, host: phone.host, connection: 'wifi' };
  const parsed = parseWifiDeviceSpec(phone.id);
  if (parsed) return probeWifiIosDevice(phone.id, signal);
  const mux = await listMuxDevices(signal).catch(() => []);
  const matched = mux.find(device => device.id === phone.id && (!phone.connection || device.connection === phone.connection))
    ?? mux.find(device => device.id === phone.id);
  if (matched) return matched;
  const configured = await listConfiguredWifiDevices(signal);
  return configured.find(device => device.id === phone.id);
}

async function pairingRecord(device: UsbDevice, signal: AbortSignal) {
  signal.throwIfAborted();
  const local = await readLocalPairingRecord(device.id);
  if (local) return local;
  try {
    const socket = await muxSocket(signal);
    try {
      const response = await muxRequest(socket, { MessageType: 'ReadPairRecord', PairRecordID: device.id }, signal);
      if (!Buffer.isBuffer(response.PairRecordData))
        throw new PageActionPreconditionError(missingPairingHelp());
      return record(parsePlist(response.PairRecordData));
    } finally { socket.close(); }
  } catch (error) {
    if (signal.aborted || error instanceof PageActionPreconditionError) throw error;
    throw new PageActionPreconditionError(missingPairingHelp(), { cause: error });
  }
}

async function propertyRequest(socket: ByteStream, request: PlistRecord, signal: AbortSignal) {
  const bytes = xmlPlist(request);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  await socket.write(Buffer.concat([length, bytes]));
  return record(parsePlist(await socket.read((await socket.read(4, signal)).readUInt32BE(), signal)));
}

export interface WifiHeartbeat {
  close(): void;
}

function startHeartbeatLoop(stream: ByteStream): WifiHeartbeat {
  const controller = new AbortController();
  void (async () => {
    try {
      while (!controller.signal.aborted) {
        const length = (await stream.read(4, controller.signal)).readUInt32BE();
        if (!length || length > maxMessage) break;
        const message = record(parsePlist(await stream.read(length, controller.signal)));
        if (message.Command === 'Marco') {
          const reply = xmlPlist({ Command: 'Polo' });
          const header = Buffer.alloc(4);
          header.writeUInt32BE(reply.length);
          await stream.write(Buffer.concat([header, reply]));
        }
      }
    } catch { /* closed */ }
  })();
  return {
    close() {
      controller.abort();
      stream.close();
    },
  };
}

export class Lockdown {
  private heartbeat?: WifiHeartbeat;
  private constructor(private readonly device: UsbDevice, private readonly pair: PlistRecord,
    private readonly stream: SocketStream) {}

  static async open(device: UsbDevice, signal: AbortSignal) {
    const pair = await pairingRecord(device, signal);
    const socket = await muxConnect(device, lockdownPort, signal);
    let lockdown: Lockdown | undefined;
    try {
      const start = await propertyRequest(socket, { Label: 'Mearl', Request: 'StartSession',
        HostID: pair.HostID, SystemBUID: pair.SystemBUID }, signal);
      if (start.Error || !start.SessionID)
        throw new PageActionPreconditionError(
          process.platform === 'darwin'
            ? 'Unlock the iPhone and verify that it trusts this Mac.'
            : 'Unlock the iPhone and verify that its pairing record in ~/.mearl/ios-lockdown/<UDID>.plist (or MEARL_IOS_PAIRING_DIR) is still trusted.',
        );
      lockdown = new Lockdown(device, pair, start.EnableSessionSSL ? await socket.secure(pair, signal) : socket);
      if (device.connection === 'wifi' || device.host) {
        // iOS requires an active heartbeat session to keep Wi-Fi lockdown services open.
        const hbStream = await lockdown.service('com.apple.mobile.heartbeat', signal);
        lockdown.heartbeat = startHeartbeatLoop(hbStream);
      }
      return lockdown;
    } catch (error) {
      if (lockdown) lockdown.close();
      else socket.close();
      throw error;
    }
  }

  detachHeartbeat(): WifiHeartbeat | undefined {
    const current = this.heartbeat;
    this.heartbeat = undefined;
    return current;
  }

  async value(key: string, signal: AbortSignal, domain?: string) {
    const response = await propertyRequest(this.stream, { Label: 'Mearl', Request: 'GetValue', Key: key,
      ...(domain ? { Domain: domain } : {}) }, signal);
    return response.Value;
  }

  async setValue(key: string, value: Plist, signal: AbortSignal, domain?: string) {
    const response = await propertyRequest(this.stream, { Label: 'Mearl', Request: 'SetValue', Key: key, Value: value,
      ...(domain ? { Domain: domain } : {}) }, signal);
    if (response.Error) throw new Error(`The iPhone rejected setting ${key} (${response.Error}).`);
  }

  async enableWifiConnections(signal: AbortSignal): Promise<boolean> {
    const domain = 'com.apple.mobile.wireless_lockdown';
    const current = await this.value('EnableWifiConnections', signal, domain);
    if (current === true) return false;
    await this.setValue('EnableWifiConnections', true, signal, domain);
    return true;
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

  close() {
    this.heartbeat?.close();
    this.heartbeat = undefined;
    this.stream.close();
  }
}
