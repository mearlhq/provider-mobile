import { constants, createPrivateKey, createPublicKey, generateKeyPairSync, privateEncrypt, type KeyObject } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { createConnection, createServer, isIP, type Server, type Socket } from 'node:net';
import { homedir, hostname, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { once } from 'node:events';
import { StreamBuffer } from './ios/usb.js';

const A_CNXN = 0x4e584e43;
const A_AUTH = 0x48545541;
const A_OPEN = 0x4e45504f;
const A_OKAY = 0x59414b4f;
const A_CLSE = 0x45534c43;
const A_WRTE = 0x45545257;

const AUTH_TOKEN = 1;
const AUTH_SIGNATURE = 2;
const AUTH_RSAPUBLICKEY = 3;

const ADB_VERSION = 0x01000000;
const DEFAULT_MAXDATA = 256 * 1024;
const SYNC_CHUNK = 64 * 1024;
const SHA1_DIGEST_INFO = Buffer.from('3021300906052b0e03021a05000414', 'hex');
const androidWifiEnv = 'MEARL_ANDROID_WIFI_DEVICES';

export interface AndroidTcpSpec {
  id: string;
  host: string;
  port: number;
}

export function parseAndroidWifiSpec(spec: string): AndroidTcpSpec | undefined {
  const trimmed = spec.trim();
  if (!trimmed) return undefined;
  let host: string;
  let port = 5555;
  if (trimmed.startsWith('[')) {
    const close = trimmed.indexOf(']');
    if (close < 2) return undefined;
    host = trimmed.slice(1, close);
    const rest = trimmed.slice(close + 1);
    if (rest) {
      if (!rest.startsWith(':')) return undefined;
      port = Number(rest.slice(1));
    }
  } else {
    const colon = trimmed.lastIndexOf(':');
    if (colon > 0 && trimmed.indexOf(':') === colon) {
      host = trimmed.slice(0, colon);
      port = Number(trimmed.slice(colon + 1));
    } else {
      host = trimmed;
    }
  }
  if (isIP(host) === 0 || !Number.isInteger(port) || port < 1 || port > 65535) return undefined;
  const id = isIP(host) === 6 ? `[${host}]:${port}` : `${host}:${port}`;
  return { id, host, port };
}

function packetChecksum(data: Buffer): number {
  let sum = 0;
  for (let i = 0; i < data.length; i++) sum = (sum + data[i]) >>> 0;
  return sum;
}

function encodePacket(command: number, arg0: number, arg1: number, data: Buffer = Buffer.alloc(0)): Buffer {
  const header = Buffer.alloc(24);
  header.writeUInt32LE(command >>> 0, 0);
  header.writeUInt32LE(arg0 >>> 0, 4);
  header.writeUInt32LE(arg1 >>> 0, 8);
  header.writeUInt32LE(data.length >>> 0, 12);
  header.writeUInt32LE(packetChecksum(data), 16);
  header.writeUInt32LE((command ^ 0xffffffff) >>> 0, 20);
  return data.length ? Buffer.concat([header, data]) : header;
}

function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
  let result = 1n;
  let b = base % mod;
  let e = exp;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % mod;
    e >>= 1n;
    b = (b * b) % mod;
  }
  return result;
}

function modInverse32(a: bigint): bigint {
  // Extended Euclidean algorithm modulo 2^32
  const m = 1n << 32n;
  let t = 0n, newT = 1n;
  let r = m, newR = a % m;
  while (newR !== 0n) {
    const q = r / newR;
    [t, newT] = [newT, t - q * newT];
    [r, newR] = [newR, r - q * newR];
  }
  return ((t % m) + m) % m;
}

export function formatAdbPublicKey(publicKey: KeyObject, comment = `${userInfo().username}@${hostname()}`): string {
  const jwk = publicKey.export({ format: 'jwk' });
  if (!jwk.n || !jwk.e) throw new Error('Invalid RSA public key for ADB.');
  const nBytes = Buffer.from(jwk.n, 'base64url');
  const eBytes = Buffer.from(jwk.e, 'base64url');
  const keyWords = 64; // 2048-bit RSA = 64 uint32 words
  const n = BigInt('0x' + nBytes.toString('hex'));
  const e = BigInt('0x' + eBytes.toString('hex'));
  const r32 = 1n << 32n;
  const n0inv = (r32 - modInverse32(n & (r32 - 1n))) & (r32 - 1n);
  const r = 1n << BigInt(keyWords * 32);
  const rr = modPow(r, 2n, n);

  const struct = Buffer.alloc(4 + 4 + keyWords * 4 + keyWords * 4 + 4);
  struct.writeUInt32LE(keyWords, 0);
  struct.writeUInt32LE(Number(n0inv), 4);
  let tmpN = n;
  let tmpRR = rr;
  for (let i = 0; i < keyWords; i++) {
    struct.writeUInt32LE(Number(tmpN & 0xffffffffn), 8 + i * 4);
    struct.writeUInt32LE(Number(tmpRR & 0xffffffffn), 8 + keyWords * 4 + i * 4);
    tmpN >>= 32n;
    tmpRR >>= 32n;
  }
  struct.writeUInt32LE(Number(e), 8 + keyWords * 8);
  return `${struct.toString('base64')} ${comment}\n`;
}

async function loadOrCreateAdbKey(): Promise<{ privateKey: KeyObject; publicKeyData: Buffer }> {
  const adbDir = join(homedir(), '.android');
  const keyPath = join(adbDir, 'adbkey');
  const pubPath = join(adbDir, 'adbkey.pub');
  try {
    const pem = await readFile(keyPath, 'utf8');
    const privateKey = createPrivateKey(pem);
    let pubText: string;
    try {
      pubText = (await readFile(pubPath, 'utf8')).trim();
    } catch {
      pubText = formatAdbPublicKey(createPublicKey(privateKey)).trim();
    }
    return { privateKey, publicKeyData: Buffer.from(`${pubText}\0`, 'utf8') };
  } catch {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const pubText = formatAdbPublicKey(publicKey);
    await mkdir(adbDir, { recursive: true, mode: 0o700 }).catch(() => {});
    await writeFile(keyPath, pem, { mode: 0o600 }).catch(() => {});
    await writeFile(pubPath, pubText, { mode: 0o644 }).catch(() => {});
    return { privateKey, publicKeyData: Buffer.from(`${pubText.trim()}\0`, 'utf8') };
  }
}

export function signAdbToken(privateKey: KeyObject, token: Buffer): Buffer {
  return privateEncrypt(
    { key: privateKey, padding: constants.RSA_PKCS1_PADDING },
    Buffer.concat([SHA1_DIGEST_INFO, token]),
  );
}

interface AdbMessage {
  command: number;
  arg0: number;
  arg1: number;
  data: Buffer;
}

export interface AdbStream {
  read(size: number, signal?: AbortSignal): Promise<Buffer>;
  readAll(signal?: AbortSignal): Promise<Buffer>;
  write(data: Buffer, signal?: AbortSignal): Promise<void>;
  close(): void;
  onData(listener: (chunk: Buffer) => void): void;
  onClose(listener: (error?: Error) => void): void;
}

class AdbTcpStream implements AdbStream {
  private readonly buffer = new StreamBuffer();
  private readonly dataListeners = new Set<(chunk: Buffer) => void>();
  private readonly closeListeners = new Set<(error?: Error) => void>();
  private writeReady?: () => void;
  private writeRejected?: (error: Error) => void;
  private outgoing = Promise.resolve();
  private closed = false;
  remoteId = 0;
  readyResolve?: () => void;
  readyReject?: (error: Error) => void;

  constructor(private readonly client: AdbTcpClient, readonly localId: number) {}

  handleOpen(remoteId: number) {
    this.remoteId = remoteId;
    this.readyResolve?.();
    this.readyResolve = this.readyReject = undefined;
  }

  handleOkay() {
    const wake = this.writeReady;
    this.writeReady = this.writeRejected = undefined;
    wake?.();
  }

  handleData(chunk: Buffer) {
    if (this.closed) return;
    if (this.dataListeners.size > 0) {
      for (const listener of this.dataListeners) listener(chunk);
    } else {
      this.buffer.push(chunk);
    }
  }

  handleClose(error?: Error) {
    if (this.closed) return;
    this.closed = true;
    const err = error ?? new Error('ADB stream closed.');
    this.readyReject?.(err);
    this.readyResolve = this.readyReject = undefined;
    const rejectWrite = this.writeRejected;
    this.writeReady = this.writeRejected = undefined;
    rejectWrite?.(err);
    this.buffer.end(error);
    for (const listener of this.closeListeners) listener(error);
    this.dataListeners.clear();
    this.closeListeners.clear();
  }

  onData(listener: (chunk: Buffer) => void) {
    const pending = this.buffer.release();
    if (pending.length) listener(pending);
    this.dataListeners.add(listener);
  }

  onClose(listener: (error?: Error) => void) {
    if (this.closed) {
      listener();
      return;
    }
    this.closeListeners.add(listener);
  }

  read(size: number, signal?: AbortSignal): Promise<Buffer> {
    return this.buffer.read(size, signal);
  }

  readAll(signal?: AbortSignal): Promise<Buffer> {
    const chunks: Buffer[] = [];
    const pending = this.buffer.release();
    if (pending.length) chunks.push(pending);
    if (this.closed) return Promise.resolve(Buffer.concat(chunks));
    return new Promise<Buffer>((resolve, reject) => {
      const onAbort = () => {
        this.close();
        reject(signal?.reason);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) {
        onAbort();
        return;
      }
      this.dataListeners.add(chunk => chunks.push(chunk));
      this.closeListeners.add(error => {
        signal?.removeEventListener('abort', onAbort);
        if (error) reject(error);
        else resolve(Buffer.concat(chunks));
      });
    });
  }

  write(data: Buffer, signal?: AbortSignal): Promise<void> {
    const next = this.outgoing.then(() => this.writeSerialized(data, signal));
    this.outgoing = next.catch(() => {});
    return next;
  }

  private async writeSerialized(data: Buffer, signal?: AbortSignal): Promise<void> {
    if (this.closed) throw new Error('ADB stream closed.');
    const chunkSize = Math.max(1024, Math.min(this.client.maxData, 64 * 1024));
    for (let offset = 0; offset < data.length; offset += chunkSize) {
      signal?.throwIfAborted();
      if (this.closed) throw new Error('ADB stream closed.');
      const slice = data.subarray(offset, offset + chunkSize);
      const acked = new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          this.writeReady = this.writeRejected = undefined;
          reject(signal?.reason);
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        this.writeReady = () => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        };
        this.writeRejected = error => {
          signal?.removeEventListener('abort', onAbort);
          reject(error);
        };
      });
      await this.client.sendPacket(A_WRTE, this.localId, this.remoteId, slice);
      await acked;
    }
  }

  close() {
    if (this.closed) return;
    const remote = this.remoteId;
    this.handleClose();
    this.client.forgetStream(this.localId);
    if (remote) void this.client.sendPacket(A_CLSE, this.localId, remote).catch(() => {});
  }
}

export class AdbTcpClient {
  private readonly input = new StreamBuffer();
  private readonly streams = new Map<number, AdbTcpStream>();
  private readonly closed = new AbortController();
  private nextLocalId = 1;
  maxData = DEFAULT_MAXDATA;
  banner = '';
  model?: string;

  private constructor(private readonly socket: Socket) {
    socket.on('data', chunk => this.input.push(chunk));
    socket.on('error', err => this.fail(err));
    socket.once('close', () => this.fail(new Error('ADB TCP connection closed.')));
  }

  static async connect(host: string, port: number, signal: AbortSignal): Promise<AdbTcpClient> {
    if (isIP(host) === 0 || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error('Invalid Android Wi-Fi ADB address.');
    }
    signal.throwIfAborted();
    const socket = createConnection({ host, port });
    const client = new AdbTcpClient(socket);
    try {
      await once(socket, 'connect', { signal });
      await client.handshake(signal);
      socket.unref();
      void client.readLoop();
      return client;
    } catch (error) {
      client.close();
      throw error;
    }
  }

  get active() { return !this.closed.signal.aborted; }

  private async readMessage(signal: AbortSignal): Promise<AdbMessage> {
    const header = await this.input.read(24, signal);
    const command = header.readUInt32LE(0);
    const arg0 = header.readUInt32LE(4);
    const arg1 = header.readUInt32LE(8);
    const length = header.readUInt32LE(12);
    const magic = header.readUInt32LE(20);
    if (((command ^ 0xffffffff) >>> 0) !== magic) {
      throw new Error('Malformed ADB packet magic.');
    }
    const data = length ? await this.input.read(length, signal) : Buffer.alloc(0);
    return { command, arg0, arg1, data };
  }

  sendPacket(command: number, arg0: number, arg1: number, data?: Buffer): Promise<void> {
    if (this.closed.signal.aborted) return Promise.reject(new Error('ADB TCP connection closed.'));
    const bytes = encodePacket(command, arg0, arg1, data);
    return new Promise<void>((resolve, reject) =>
      this.socket.write(bytes, err => (err ? reject(err) : resolve())));
  }

  private async handshake(signal: AbortSignal) {
    const key = await loadOrCreateAdbKey();
    await this.sendPacket(A_CNXN, ADB_VERSION, DEFAULT_MAXDATA, Buffer.from('host::features=shell_v2,cmd\0'));
    let sentSignature = false;
    let sentPublicKey = false;
    while (true) {
      const msg = await this.readMessage(signal);
      if (msg.command === A_CNXN) {
        this.maxData = Math.max(4096, Math.min(msg.arg1 || DEFAULT_MAXDATA, 1024 * 1024));
        this.banner = msg.data.toString('utf8').replace(/\0+$/, '');
        const modelMatch = /(?:^|;)ro\.product\.model=([^;]+)/.exec(this.banner);
        if (modelMatch?.[1]) this.model = modelMatch[1].replaceAll('_', ' ');
        return;
      }
      if (msg.command === A_AUTH && msg.arg0 === AUTH_TOKEN) {
        if (!sentSignature) {
          sentSignature = true;
          const sig = signAdbToken(key.privateKey, msg.data);
          await this.sendPacket(A_AUTH, AUTH_SIGNATURE, 0, sig);
        } else if (!sentPublicKey) {
          sentPublicKey = true;
          await this.sendPacket(A_AUTH, AUTH_RSAPUBLICKEY, 0, key.publicKeyData);
        } else {
          throw new Error('Android device rejected ADB authentication. Accept the debugging prompt on the phone.');
        }
      }
    }
  }

  private async readLoop() {
    try {
      while (this.active) {
        const msg = await this.readMessage(this.closed.signal);
        const stream = this.streams.get(msg.arg1);
        if (!stream) continue;
        if (msg.command === A_OKAY) {
          if (stream.remoteId === 0) stream.handleOpen(msg.arg0);
          else stream.handleOkay();
        } else if (msg.command === A_WRTE) {
          stream.handleData(msg.data);
          await this.sendPacket(A_OKAY, stream.localId, msg.arg0);
        } else if (msg.command === A_CLSE) {
          this.forgetStream(msg.arg1);
          stream.handleClose();
        }
      }
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error(String(error)));
    }
  }

  async open(destination: string, signal: AbortSignal): Promise<AdbStream> {
    if (!this.active) throw new Error('ADB TCP connection closed.');
    const localId = this.nextLocalId++;
    const stream = new AdbTcpStream(this, localId);
    this.streams.set(localId, stream);
    this.socket.ref();
    const opened = new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        this.forgetStream(localId);
        reject(signal.reason);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) { onAbort(); return; }
      stream.readyResolve = () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      };
      stream.readyReject = error => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      };
    });
    await this.sendPacket(A_OPEN, localId, 0, Buffer.from(`${destination}\0`));
    await opened;
    return stream;
  }

  forgetStream(localId: number) {
    this.streams.delete(localId);
    if (this.streams.size === 0) this.socket.unref();
  }

  private fail(error: Error) {
    if (this.closed.signal.aborted) return;
    this.closed.abort(error);
    this.input.end(error);
    for (const stream of this.streams.values()) stream.handleClose(error);
    this.streams.clear();
    this.socket.destroy();
  }

  close() {
    this.fail(new Error('ADB TCP connection closed.'));
  }
}

const pool = new Map<string, Promise<AdbTcpClient>>();

async function getClient(spec: AndroidTcpSpec, signal: AbortSignal): Promise<AdbTcpClient> {
  const existing = pool.get(spec.id);
  if (existing) {
    try {
      const client = await existing;
      if (client.active) return client;
    } catch { /* reconnect */ }
    pool.delete(spec.id);
  }
  const connecting = AdbTcpClient.connect(spec.host, spec.port, signal);
  pool.set(spec.id, connecting);
  try {
    return await connecting;
  } catch (error) {
    if (pool.get(spec.id) === connecting) pool.delete(spec.id);
    throw error;
  }
}

export async function probeAndroidWifiDevice(
  specText: string,
  signal: AbortSignal = AbortSignal.timeout(4000),
): Promise<{ id: string; name: string; host: string } | undefined> {
  const spec = parseAndroidWifiSpec(specText);
  if (!spec) return undefined;
  try {
    const client = await getClient(spec, signal);
    return { id: spec.id, name: client.model || 'Android', host: spec.id };
  } catch {
    return undefined;
  }
}

export async function listConfiguredAndroidWifiDevices(
  signal: AbortSignal = AbortSignal.timeout(4000),
): Promise<Array<{ id: string; name: string; host: string }>> {
  const raw = process.env[androidWifiEnv]?.trim();
  if (!raw) return [];
  const specs = raw.split(',').map(item => item.trim()).filter(Boolean);
  if (!specs.length) return [];
  const results = await Promise.all(specs.map(spec => probeAndroidWifiDevice(spec, signal)));
  return results.filter((entry): entry is { id: string; name: string; host: string } => Boolean(entry));
}

function parseShellV2(raw: Buffer): { stdout: Buffer; stderr: Buffer; exitCode: number } {
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  let exitCode = 0;
  let offset = 0;
  while (offset + 5 <= raw.length) {
    const id = raw[offset];
    const len = raw.readUInt32LE(offset + 1);
    offset += 5;
    if (offset + len > raw.length) break;
    const payload = raw.subarray(offset, offset + len);
    offset += len;
    if (id === 1) stdout.push(payload);
    else if (id === 2) stderr.push(payload);
    else if (id === 3 && len >= 1) exitCode = payload[0];
  }
  return { stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr), exitCode };
}

export async function runAndroidTcpCommand(
  specText: string,
  args: string[],
  signal: AbortSignal = AbortSignal.timeout(15_000),
): Promise<Buffer> {
  const spec = parseAndroidWifiSpec(specText);
  if (!spec) throw new Error('Invalid Android Wi-Fi device address.');
  const client = await getClient(spec, signal);
  const [subcommand, ...rest] = args;
  if (subcommand === 'shell' || subcommand === 'exec-out') {
    const cmd = rest.join(' ');
    if (subcommand === 'shell') {
      try {
        const stream = await client.open(`shell,v2,raw:${cmd}`, signal);
        const { stdout, stderr, exitCode } = parseShellV2(await stream.readAll(signal));
        if (exitCode !== 0) {
          const detail = stderr.toString('utf8').trim() || stdout.toString('utf8').trim();
          throw Object.assign(new Error(detail || `Android shell exited with code ${exitCode}.`), {
            stdout, stderr, code: exitCode,
          });
        }
        return stdout;
      } catch (error) {
        if (error && typeof error === 'object' && 'code' in error) throw error;
        // Fall back to exec:/shell: on older Android devices without shell_v2.
      }
    }
    let stream: AdbStream;
    try {
      stream = await client.open(`exec:${cmd}`, signal);
    } catch {
      stream = await client.open(`shell:${cmd}`, signal);
    }
    return stream.readAll(signal);
  }
  if (subcommand === 'push' && rest.length === 2) {
    await syncPush(client, rest[0], rest[1], signal);
    return Buffer.alloc(0);
  }
  if (subcommand === 'pull' && rest.length === 2) {
    await syncPull(client, rest[0], rest[1], signal);
    return Buffer.alloc(0);
  }
  throw new Error(`Unsupported Android Wi-Fi ADB subcommand: ${subcommand ?? ''}`);
}

function syncHeader(id: string, value: number): Buffer {
  const header = Buffer.alloc(8);
  header.write(id, 0, 4, 'ascii');
  header.writeUInt32LE(value >>> 0, 4);
  return header;
}

async function syncPush(client: AdbTcpClient, localPath: string, remotePath: string, signal: AbortSignal): Promise<void> {
  const [bytes, info] = await Promise.all([readFile(localPath), stat(localPath)]);
  const stream = await client.open('sync:', signal);
  try {
    const target = Buffer.from(`${remotePath},33188`, 'utf8'); // 0100644
    await stream.write(Buffer.concat([syncHeader('SEND', target.length), target]), signal);
    for (let offset = 0; offset < bytes.length; offset += SYNC_CHUNK) {
      const chunk = bytes.subarray(offset, offset + SYNC_CHUNK);
      await stream.write(Buffer.concat([syncHeader('DATA', chunk.length), chunk]), signal);
    }
    await stream.write(syncHeader('DONE', Math.floor(info.mtimeMs / 1000)), signal);
    const reply = await stream.read(8, signal);
    const status = reply.toString('ascii', 0, 4);
    if (status !== 'OKAY') {
      const msgLen = reply.readUInt32LE(4);
      const message = msgLen ? (await stream.read(msgLen, signal)).toString('utf8') : status;
      throw new Error(`ADB sync push failed: ${message}`);
    }
  } finally {
    stream.close();
  }
}

async function syncPull(client: AdbTcpClient, remotePath: string, localPath: string, signal: AbortSignal): Promise<void> {
  const stream = await client.open('sync:', signal);
  const chunks: Buffer[] = [];
  try {
    const target = Buffer.from(remotePath, 'utf8');
    await stream.write(Buffer.concat([syncHeader('RECV', target.length), target]), signal);
    while (true) {
      const header = await stream.read(8, signal);
      const tag = header.toString('ascii', 0, 4);
      const length = header.readUInt32LE(4);
      if (tag === 'DATA') {
        if (length) chunks.push(await stream.read(length, signal));
      } else if (tag === 'DONE') {
        break;
      } else if (tag === 'FAIL') {
        const message = length ? (await stream.read(length, signal)).toString('utf8') : 'FAIL';
        throw new Error(`ADB sync pull failed: ${message}`);
      } else {
        throw new Error(`Unexpected ADB sync tag: ${tag}`);
      }
    }
    await mkdir(dirname(localPath), { recursive: true }).catch(() => {});
    await writeFile(localPath, Buffer.concat(chunks));
  } finally {
    stream.close();
  }
}

export async function forwardAndroidTcpSocket(
  specText: string,
  abstractSocket: string,
  signal: AbortSignal,
): Promise<{ port: number; dispose(): Promise<void> }> {
  const spec = parseAndroidWifiSpec(specText);
  if (!spec) throw new Error('Invalid Android Wi-Fi device address.');
  // Verify the ADB connection before opening the local proxy server.
  const client = await getClient(spec, signal);
  const activeSockets = new Set<Socket>();
  const server: Server = createServer(localSocket => {
    activeSockets.add(localSocket);
    let adbStream: AdbStream | undefined;
    const cleanup = () => {
      activeSockets.delete(localSocket);
      adbStream?.close();
      localSocket.destroy();
    };
    localSocket.once('close', cleanup);
    localSocket.once('error', cleanup);
    void (async () => {
      try {
        const activeClient = client.active ? client : await getClient(spec, AbortSignal.timeout(5000));
        adbStream = await activeClient.open(`localabstract:${abstractSocket}`, AbortSignal.timeout(5000));
        adbStream.onData(chunk => {
          if (!localSocket.destroyed) localSocket.write(chunk);
        });
        adbStream.onClose(() => localSocket.destroy());
        localSocket.on('data', chunk => {
          void adbStream?.write(chunk).catch(cleanup);
        });
        localSocket.resume();
      } catch {
        cleanup();
      }
    })();
    localSocket.pause();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('Could not bind local Android WebView/Chrome forwarding port.');
  }
  return {
    port: address.port,
    dispose: () => new Promise<void>(resolve => {
      for (const socket of activeSockets) socket.destroy();
      activeSockets.clear();
      server.close(() => resolve());
    }),
  };
}
