import { execFile } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { normalizePngTo8Bit } from './native-actions.js';

const execFileAsync = promisify(execFile);

export type ScreenImageMimeType = 'image/png' | 'image/jpeg';

export interface ScreenCapabilities {
  tap: boolean;
  drag: boolean;
  home: boolean;
  back: boolean;
}

export type ScreenActionRequest =
  | { action: 'refresh' }
  | { action: 'copy_screenshot' }
  | { action: 'home' }
  | { action: 'back' }
  | { action: 'tap'; x: number; y: number }
  | { action: 'drag'; fromX: number; fromY: number; toX: number; toY: number; durationMs?: number };

export interface CapturedScreenImage {
  bytes: Buffer;
  mimeType: ScreenImageMimeType;
  width: number;
  height: number;
}

export interface StreamedScreenFrame extends CapturedScreenImage {
  nativeWidth: number;
  nativeHeight: number;
}

export interface ScreenTargetController {
  readonly browserId: string;
  readonly title: string;
  readonly platform: 'android' | 'ios' | 'harmony';
  readonly connection: 'usb' | 'wifi' | 'unknown' | 'simulator';
  readonly targetKind: 'native' | 'web';
  readonly interactive: boolean;
  readonly capabilities: ScreenCapabilities;
  readonly frameIntervalMs?: number;
  capture(signal: AbortSignal): Promise<CapturedScreenImage>;
  startStream?(
    onFrame: (frame: StreamedScreenFrame) => void,
    onExit: (reason?: string) => void,
    signal: AbortSignal,
  ): () => void;
  perform?(action: ScreenActionRequest, frameSize: { width: number; height: number } | undefined, signal: AbortSignal): Promise<void>;
  isBusy?(): boolean;
  isConnected(): boolean;
}

export interface ScreenFramePayload {
  seq: number;
  mimeType: ScreenImageMimeType;
  width: number;
  height: number;
  data: string;
}

export interface ScreenPollResponse {
  browserId: string;
  title: string;
  platform: 'android' | 'ios' | 'harmony';
  connection: 'usb' | 'wifi' | 'unknown' | 'simulator';
  targetKind: 'native' | 'web';
  interactive: boolean;
  capabilities: ScreenCapabilities;
  status: 'connecting' | 'live' | 'disconnected' | 'error';
  busy: boolean;
  fps: number;
  streamActive: boolean;
  error: string | null;
  frameAvailable: boolean;
  frameAgeMs: number | null;
  frame: ScreenFramePayload | null;
}

interface StoredFrame {
  seq: number;
  rawBytes?: Buffer;
  bytes: Buffer;
  mimeType: ScreenImageMimeType;
  width: number;
  height: number;
  nativeWidth: number;
  nativeHeight: number;
  encoded?: string;
}

interface TargetSession {
  controller: ScreenTargetController;
  token: string;
  leaseUntil: number;
  frame?: StoredFrame;
  receivedAt?: number;
  lastStreamFrameAt: number;
  discardBeforeMs: number;
  burstUntil: number;
  unchangedCount: number;
  wasBusy: boolean;
  frameTimestamps: number[];
  lastError: string | null;
  loop?: Promise<void>;
  abort?: AbortController;
  captureAbort?: AbortController;
  stopStream?: () => void;
  streamEnded: boolean;
  actionInFlight: boolean;
  wakeLoop?: () => void;
  waiters: Set<() => void>;
  mjpegClients: Set<ServerResponse>;
  removed: boolean;
}

const LEASE_MS = 8_000;
const MAX_WAIT_MS = 2_500;
const BURST_WINDOW_MS = 2_500;
const IDLE_PAUSES_MS = [250, 500, 850, 1_200] as const;
const MAX_BODY_BYTES = 16 * 1024;
const PREVIEW_COMPRESS_THRESHOLD_BYTES = 350 * 1024;
const PREVIEW_MAX_DIMENSION = 1280;
const PREVIEW_JPEG_QUALITY = 82;
const MJPEG_BOUNDARY = 'mearlframe';
const SOF_MARKERS = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
const DEFAULT_HTML_PATH = fileURLToPath(new URL('../assets/phone-screen.html', import.meta.url));

async function compressPreviewImage(
  captured: CapturedScreenImage,
  signal: AbortSignal,
): Promise<CapturedScreenImage> {
  if (process.platform !== 'darwin' || captured.bytes.length <= PREVIEW_COMPRESS_THRESHOLD_BYTES) {
    return captured;
  }
  const dir = await mkdtemp(join(tmpdir(), 'mearl-screen-'));
  try {
    const ext = captured.mimeType === 'image/jpeg' ? 'jpg' : 'png';
    const src = join(dir, `in.${ext}`);
    const dst = join(dir, 'out.jpg');
    await writeFile(src, captured.bytes, { mode: 0o600 });
    await execFileAsync(
      '/usr/bin/sips',
      ['-Z', String(PREVIEW_MAX_DIMENSION), '-s', 'format', 'jpeg', '-s', 'formatOptions', String(PREVIEW_JPEG_QUALITY), src, '--out', dst],
      { signal, timeout: 4_000 },
    );
    const compressed = await readFile(dst);
    const meta = parseImageDimensions(compressed);
    if (meta && compressed.length < captured.bytes.length) {
      return { bytes: compressed, ...meta };
    }
    return captured;
  } catch {
    return captured;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

export function parseImageDimensions(bytes: Buffer): { mimeType: ScreenImageMimeType; width: number; height: number } | undefined {
  if (bytes.length >= 24 && bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') {
    const width = bytes.readUInt32BE(16);
    const height = bytes.readUInt32BE(20);
    if (width > 0 && height > 0 && width <= 16_384 && height <= 16_384) {
      return { mimeType: 'image/png', width, height };
    }
    return undefined;
  }
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined;
  let offset = 2;
  while (offset + 1 < bytes.length) {
    if (bytes[offset] !== 0xff) return undefined;
    while (offset < bytes.length && bytes[offset] === 0xff) offset++;
    if (offset >= bytes.length) return undefined;
    const marker = bytes[offset++];
    if (marker === 0xd9 || marker === 0xda) return undefined;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (offset + 2 > bytes.length) return undefined;
    const length = bytes.readUInt16BE(offset);
    if (length < 2 || offset + length > bytes.length) return undefined;
    if (SOF_MARKERS.has(marker)) {
      if (length < 8) return undefined;
      const height = bytes.readUInt16BE(offset + 3);
      const width = bytes.readUInt16BE(offset + 5);
      if (width > 0 && height > 0 && width <= 16_384 && height <= 16_384) {
        return { mimeType: 'image/jpeg', width, height };
      }
      return undefined;
    }
    offset += length;
  }
  return undefined;
}

export function loadPhoneScreenHtml(): string {
  const override = process.env.MEARL_MOBILE_SCREEN_HTML?.trim();
  const target = override && existsSync(override) ? override : DEFAULT_HTML_PATH;
  if (!existsSync(target)) {
    throw new Error('Mobile screen viewer HTML is missing. Run pnpm build first.');
  }
  return readFileSync(target, 'utf8');
}

function tokenEquals(expected: string, candidate: string | null): boolean {
  if (!candidate) return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(candidate, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

function extractToken(req: IncomingMessage, url: URL): string | null {
  const header = req.headers.authorization;
  if (typeof header === 'string' && header.startsWith('Bearer ')) {
    return header.slice('Bearer '.length).trim();
  }
  return url.searchParams.get('token');
}

function validHost(req: IncomingMessage, port: number): boolean {
  const host = req.headers.host?.trim().toLowerCase();
  return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
}

function unitCoordinate(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1 ? value : undefined;
}

export function parseScreenAction(raw: unknown): ScreenActionRequest | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const body = raw as Record<string, unknown>;
  const action = body.action;
  if (action === 'refresh' || action === 'copy_screenshot' || action === 'home' || action === 'back') return { action };
  if (action === 'tap') {
    const x = unitCoordinate(body.x);
    const y = unitCoordinate(body.y);
    return x !== undefined && y !== undefined ? { action: 'tap', x, y } : undefined;
  }
  if (action === 'drag') {
    const fromX = unitCoordinate(body.fromX);
    const fromY = unitCoordinate(body.fromY);
    const toX = unitCoordinate(body.toX);
    const toY = unitCoordinate(body.toY);
    const durationMs = body.durationMs === undefined
      ? undefined
      : typeof body.durationMs === 'number' && Number.isFinite(body.durationMs)
        ? Math.round(Math.max(80, Math.min(2000, body.durationMs)))
        : null;
    if (fromX === undefined || fromY === undefined || toX === undefined || toY === undefined || durationMs === null) {
      return undefined;
    }
    return { action: 'drag', fromX, fromY, toX, toY, ...(durationMs !== undefined ? { durationMs } : {}) };
  }
  return undefined;
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    total += buf.length;
    if (total > MAX_BODY_BYTES) throw new Error('Request body too large.');
    chunks.push(buf);
  }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function sendHtml(res: ServerResponse, html: string): void {
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'",
    'Content-Length': Buffer.byteLength(html),
  });
  res.end(html);
}

function writeMjpegFrame(res: ServerResponse, frame: StoredFrame): void {
  if (res.destroyed || res.writableEnded) return;
  // Drop frames for slow MJPEG consumers rather than queuing unbounded memory.
  if (res.writableLength > 512 * 1024) return;
  const header = `--${MJPEG_BOUNDARY}\r\nContent-Type: ${frame.mimeType}\r\nContent-Length: ${frame.bytes.length}\r\n\r\n`;
  res.write(header);
  res.write(frame.bytes);
  res.write('\r\n');
}

async function copyImageToSystemClipboard(bytes: Buffer, mimeType: ScreenImageMimeType): Promise<void> {
  if (process.platform !== 'darwin') {
    throw new Error('System image clipboard copy is only available on macOS.');
  }
  const dir = await mkdtemp(join(tmpdir(), 'mearl-clip-'));
  try {
    const src = join(dir, mimeType === 'image/jpeg' ? 'shot.jpg' : 'shot.png');
    const pngPath = join(dir, 'shot.png');
    await writeFile(src, bytes, { mode: 0o600 });
    if (mimeType !== 'image/png') {
      await execFileAsync('/usr/bin/sips', ['-s', 'format', 'png', src, '--out', pngPath], { timeout: 4_000 });
    }
    await execFileAsync(
      '/usr/bin/osascript',
      ['-e', 'on run argv', '-e', 'set the clipboard to (read (POSIX file (item 1 of argv)) as «class PNGf»)', '-e', 'end run', pngPath],
      { timeout: 4_000 },
    );
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

export interface MobileScreenServerOptions {
  leaseMs?: number;
  htmlLoader?: () => string;
}

export class MobileScreenServer {
  private readonly sessions = new Map<string, TargetSession>();
  private readonly leaseMs: number;
  private readonly htmlLoader: () => string;
  private server?: Server;
  private starting?: Promise<number>;
  private port?: number;
  private disposed = false;

  constructor(options: MobileScreenServerOptions = {}) {
    this.leaseMs = options.leaseMs ?? LEASE_MS;
    this.htmlLoader = options.htmlLoader ?? loadPhoneScreenHtml;
  }

  async getAccessUrl(controller: ScreenTargetController): Promise<string> {
    if (this.disposed) throw new Error('Mobile screen server has been stopped.');
    let session = this.sessions.get(controller.browserId);
    if (!session) {
      session = {
        controller,
        token: randomBytes(32).toString('hex'),
        leaseUntil: 0,
        lastStreamFrameAt: 0,
        discardBeforeMs: 0,
        burstUntil: 0,
        unchangedCount: 0,
        wasBusy: false,
        frameTimestamps: [],
        lastError: null,
        streamEnded: false,
        actionInFlight: false,
        waiters: new Set(),
        mjpegClients: new Set(),
        removed: false,
      };
      this.sessions.set(controller.browserId, session);
    } else {
      session.controller = controller;
    }
    const port = await this.ensureServer();
    const url = new URL(`http://127.0.0.1:${port}/view`);
    url.searchParams.set('browser', controller.browserId);
    url.searchParams.set('token', session.token);
    return url.toString();
  }

  notifyActivity(browserId: string, burstMs = BURST_WINDOW_MS): void {
    const session = this.sessions.get(browserId);
    if (!session || session.removed) return;
    this.markActive(session, burstMs);
  }

  remove(browserId: string): void {
    const session = this.sessions.get(browserId);
    if (!session) return;
    session.removed = true;
    session.leaseUntil = 0;
    session.frame = undefined;
    session.stopStream?.();
    session.stopStream = undefined;
    session.wakeLoop?.();
    session.wakeLoop = undefined;
    session.captureAbort?.abort();
    session.captureAbort = undefined;
    session.abort?.abort();
    this.notifyWaiters(session);
    for (const client of session.mjpegClients) {
      try { client.end(); } catch { /* ignore */ }
    }
    session.mjpegClients.clear();
    this.sessions.delete(browserId);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    for (const browserId of [...this.sessions.keys()]) this.remove(browserId);
    const server = this.server;
    this.server = undefined;
    this.port = undefined;
    this.starting = undefined;
    if (!server) return;
    await new Promise<void>(resolve => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  }

  private async ensureServer(): Promise<number> {
    if (this.port !== undefined) return this.port;
    if (this.starting) return this.starting;
    this.starting = new Promise<number>((resolve, reject) => {
      const server = createServer((req, res) => {
        void this.handleRequest(req, res).catch(error => {
          if (!res.headersSent) {
            sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
          } else {
            res.end();
          }
        });
      });
      server.once('error', error => {
        this.starting = undefined;
        reject(error);
      });
      server.listen(0, '127.0.0.1', () => {
        server.unref();
        const address = server.address() as AddressInfo;
        this.server = server;
        this.port = address.port;
        this.starting = undefined;
        resolve(address.port);
      });
    });
    return this.starting;
  }

  private notifyWaiters(session: TargetSession): void {
    for (const wake of session.waiters) wake();
    session.waiters.clear();
  }

  private computeFps(session: TargetSession): number {
    const cutoff = Date.now() - 2_000;
    while (session.frameTimestamps.length && session.frameTimestamps[0] < cutoff) {
      session.frameTimestamps.shift();
    }
    if (session.frameTimestamps.length < 2) return session.frameTimestamps.length ? 1 : 0;
    const spanMs = Math.max(500, Date.now() - session.frameTimestamps[0]);
    return Math.round((session.frameTimestamps.length / spanMs) * 1000);
  }

  private publishFrame(
    session: TargetSession,
    preview: CapturedScreenImage,
    nativeWidth: number,
    nativeHeight: number,
    rawBytes?: Buffer,
    fromStream = false,
  ): void {
    if (session.removed) return;
    const now = Date.now();
    session.receivedAt = now;
    if (fromStream) session.lastStreamFrameAt = now;
    session.lastError = null;
    session.frameTimestamps.push(now);
    if (session.frameTimestamps.length > 60) session.frameTimestamps.shift();

    const stored: StoredFrame = {
      seq: (session.frame?.seq ?? 0) + 1,
      rawBytes,
      bytes: preview.bytes,
      mimeType: preview.mimeType,
      width: preview.width,
      height: preview.height,
      nativeWidth,
      nativeHeight,
    };
    session.frame = stored;
    this.notifyWaiters(session);
    for (const client of session.mjpegClients) {
      writeMjpegFrame(client, stored);
    }
  }

  private hasActiveConsumers(session: TargetSession): boolean {
    return Date.now() < session.leaseUntil || session.mjpegClients.size > 0;
  }

  private markActive(session: TargetSession, burstMs = BURST_WINDOW_MS): void {
    session.unchangedCount = 0;
    session.burstUntil = Math.max(session.burstUntil, Date.now() + burstMs);
    session.wakeLoop?.();
  }

  private renewLease(session: TargetSession): void {
    if (session.removed || this.disposed) return;
    session.leaseUntil = Date.now() + this.leaseMs;
    if (!session.loop) {
      const abort = new AbortController();
      session.abort = abort;
      session.streamEnded = false;
      session.unchangedCount = 0;
      session.burstUntil = Date.now() + BURST_WINDOW_MS;
      session.loop = this.runCaptureLoop(session, abort.signal).finally(() => {
        if (session.abort === abort) {
          session.stopStream?.();
          session.stopStream = undefined;
          session.captureAbort = undefined;
          session.abort = undefined;
          session.loop = undefined;
          // Release multi-megabyte lossless buffer when no viewer is active.
          if (session.frame) session.frame.rawBytes = undefined;
        }
      });
    }
  }

  private async captureOnce(
    session: TargetSession,
    signal: AbortSignal,
    captureAbort = new AbortController(),
  ): Promise<boolean> {
    if (session.removed || !session.controller.isConnected()) return false;
    session.captureAbort = captureAbort;
    const combined = AbortSignal.any([signal, captureAbort.signal]);
    const startedAt = Date.now();
    try {
      const captured = await session.controller.capture(combined);
      if (session.removed || combined.aborted) return false;
      // Drop frames captured before a newer interaction finished so the viewer never rolls back to stale pixels.
      if (startedAt < session.discardBeforeMs) return false;
      session.receivedAt = Date.now();
      session.lastError = null;
      if (!session.frame || !session.frame.rawBytes || !session.frame.rawBytes.equals(captured.bytes)) {
        const preview = await compressPreviewImage(captured, combined);
        if (session.removed || combined.aborted || startedAt < session.discardBeforeMs) return false;
        this.publishFrame(session, preview, captured.width, captured.height, captured.bytes, false);
        return true;
      }
      return false;
    } finally {
      if (session.captureAbort === captureAbort) session.captureAbort = undefined;
    }
  }

  private startPushStream(session: TargetSession, signal: AbortSignal): void {
    if (!session.controller.startStream || session.stopStream || session.streamEnded) return;
    session.stopStream = session.controller.startStream(
      frame => {
        if (session.removed || signal.aborted) return;
        this.publishFrame(
          session,
          { bytes: frame.bytes, mimeType: frame.mimeType, width: frame.width, height: frame.height },
          frame.nativeWidth,
          frame.nativeHeight,
          undefined,
          true,
        );
      },
      () => {
        session.stopStream = undefined;
        session.streamEnded = true;
      },
      signal,
    );
  }

  private async runCaptureLoop(session: TargetSession, signal: AbortSignal): Promise<void> {
    const interval = session.controller.frameIntervalMs ?? 200;
    let backoff = 400;
    const startedAt = Date.now();
    this.startPushStream(session, signal);

    while (!signal.aborted && !session.removed && this.hasActiveConsumers(session)) {
      if (!session.controller.isConnected()) {
        session.lastError = 'Mobile target disconnected.';
        this.notifyWaiters(session);
        break;
      }

      // If a native push stream (e.g. AVFoundation USB video) is actively delivering frames,
      // stay idle and let the push stream drive updates without touching CoreDevice/ADB.
      const streamFresh = session.lastStreamFrameAt > 0 && Date.now() - session.lastStreamFrameAt < 2_500;
      if (streamFresh) {
        await delay(300, undefined, { signal }).catch(() => {});
        continue;
      }

      // Give a newly started push stream a short grace window to deliver the first frame
      // before falling back to single-frame capture (e.g. when the phone is locked).
      if (session.stopStream && !session.frame && Date.now() - startedAt < 1_800) {
        await delay(200, undefined, { signal }).catch(() => {});
        continue;
      }

      const busy = Boolean(session.actionInFlight || session.controller.isBusy?.());
      if (busy) {
        session.wasBusy = true;
        await this.sleepInterruptible(session, 80, signal);
        continue;
      }
      if (session.wasBusy) {
        session.wasBusy = false;
        session.unchangedCount = 0;
        session.burstUntil = Math.max(session.burstUntil, Date.now() + BURST_WINDOW_MS);
      }

      const captureStart = Date.now();
      const captureAbort = new AbortController();
      try {
        const changed = await this.captureOnce(session, signal, captureAbort);
        backoff = 400;
        if (changed) {
          session.unchangedCount = 0;
          session.burstUntil = Math.max(session.burstUntil, Date.now() + BURST_WINDOW_MS);
        }
        // If a newer action already arrived mid-capture, immediately loop to grab the fresh post-action frame.
        if (session.discardBeforeMs > captureStart || captureAbort.signal.aborted) continue;
        let wait: number;
        if (session.stopStream) {
          wait = Math.max(0, 1_200 - (Date.now() - captureStart));
        } else if (changed || Date.now() < session.burstUntil) {
          wait = Math.max(0, interval - (Date.now() - captureStart));
        } else {
          session.unchangedCount = Math.min(IDLE_PAUSES_MS.length, session.unchangedCount + 1);
          wait = IDLE_PAUSES_MS[session.unchangedCount - 1];
        }
        if (wait > 0) await this.sleepInterruptible(session, wait, signal);
      } catch (error) {
        if (signal.aborted || session.removed) break;
        // Cleanly ignore captures intentionally preempted by a user interaction.
        if (captureAbort.signal.aborted || session.actionInFlight || session.discardBeforeMs > captureStart) {
          continue;
        }
        session.lastError = error instanceof Error ? error.message : String(error);
        this.notifyWaiters(session);
        await this.sleepInterruptible(session, backoff, signal);
        backoff = Math.min(2_000, backoff * 2);
      }
    }

    session.wakeLoop = undefined;
    session.stopStream?.();
    session.stopStream = undefined;
  }

  private sleepInterruptible(session: TargetSession, ms: number, signal: AbortSignal): Promise<void> {
    if (ms <= 0 || signal.aborted) return Promise.resolve();
    return new Promise<void>(resolve => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        if (session.wakeLoop === done) session.wakeLoop = undefined;
        resolve();
      };
      const timer = setTimeout(done, ms);
      session.wakeLoop = done;
      signal.addEventListener('abort', done, { once: true });
    });
  }

  private serializePoll(session: TargetSession, afterSeq: number, metaOnly = false): ScreenPollResponse {
    const connected = !session.removed && session.controller.isConnected();
    const current = session.frame;
    let frame: ScreenFramePayload | null = null;
    if (!metaOnly && current && current.seq > afterSeq) {
      if (current.encoded === undefined) current.encoded = current.bytes.toString('base64');
      frame = {
        seq: current.seq,
        mimeType: current.mimeType,
        width: current.width,
        height: current.height,
        data: current.encoded,
      };
    }
    const status: ScreenPollResponse['status'] = !connected
      ? 'disconnected'
      : current
        ? 'live'
        : session.lastError
          ? 'error'
          : 'connecting';
    return {
      browserId: session.controller.browserId,
      title: session.controller.title,
      platform: session.controller.platform,
      connection: session.controller.connection,
      targetKind: session.controller.targetKind,
      interactive: session.controller.interactive,
      capabilities: session.controller.capabilities,
      status,
      busy: Boolean(session.actionInFlight || session.controller.isBusy?.()),
      fps: this.computeFps(session),
      streamActive: Boolean(session.stopStream && session.lastStreamFrameAt > 0 && Date.now() - session.lastStreamFrameAt < 2_500),
      error: session.lastError,
      frameAvailable: Boolean(current),
      frameAgeMs: session.receivedAt !== undefined ? Math.max(0, Date.now() - session.receivedAt) : null,
      frame,
    };
  }

  private waitForUpdate(session: TargetSession, waitMs: number, req: IncomingMessage): Promise<void> {
    if (waitMs <= 0) return Promise.resolve();
    return new Promise<void>(resolve => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        session.waiters.delete(done);
        req.off('close', done);
        resolve();
      };
      const timer = setTimeout(done, waitMs);
      session.waiters.add(done);
      req.once('close', done);
    });
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (this.port === undefined || !validHost(req, this.port)) {
      sendJson(res, 403, { error: 'Forbidden host header.' });
      return;
    }
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${this.port}`);
    const browserId = url.searchParams.get('browser') ?? '';
    const session = this.sessions.get(browserId);
    if (!session || !tokenEquals(session.token, extractToken(req, url))) {
      sendJson(res, 401, { error: 'Invalid or expired screen session token.' });
      return;
    }

    if (url.pathname === '/view') {
      if (req.method !== 'GET') {
        sendJson(res, 405, { error: 'Method not allowed.' });
        return;
      }
      sendHtml(res, this.htmlLoader());
      return;
    }

    if (url.pathname === '/stream') {
      if (req.method !== 'GET') {
        sendJson(res, 405, { error: 'Method not allowed.' });
        return;
      }
      res.writeHead(200, {
        'Content-Type': `multipart/x-mixed-replace; boundary=${MJPEG_BOUNDARY}`,
        'Cache-Control': 'no-store, no-cache, must-revalidate',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        Connection: 'keep-alive',
      });
      session.mjpegClients.add(res);
      this.renewLease(session);
      if (session.frame) writeMjpegFrame(res, session.frame);
      req.once('close', () => {
        session.mjpegClients.delete(res);
      });
      return;
    }

    if (url.pathname === '/frame') {
      if (req.method !== 'GET') {
        sendJson(res, 405, { error: 'Method not allowed.' });
        return;
      }
      const afterSeq = Math.max(0, Number.parseInt(url.searchParams.get('afterSeq') ?? '0', 10) || 0);
      const waitMs = Math.max(0, Math.min(MAX_WAIT_MS, Number.parseInt(url.searchParams.get('waitMs') ?? '0', 10) || 0));
      const metaOnly = url.searchParams.get('metaOnly') === '1';
      this.renewLease(session);
      if (waitMs > 0 && (!session.frame || session.frame.seq <= afterSeq) && session.controller.isConnected()) {
        await this.waitForUpdate(session, waitMs, req);
        if (!session.removed && !this.disposed) {
          session.leaseUntil = Math.max(session.leaseUntil, Date.now() + this.leaseMs);
        }
      }
      sendJson(res, 200, this.serializePoll(session, afterSeq, metaOnly));
      return;
    }

    if (url.pathname === '/action') {
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: 'Method not allowed.' });
        return;
      }
      let raw: unknown;
      try {
        raw = await readJsonBody(req);
      } catch (error) {
        sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : 'Invalid JSON body.' });
        return;
      }
      const parsed = parseScreenAction(raw);
      if (!parsed) {
        sendJson(res, 400, { ok: false, error: 'Unsupported or malformed screen action.' });
        return;
      }
      if (!session.controller.isConnected()) {
        sendJson(res, 409, { ok: false, code: 'disconnected', error: 'Mobile target is disconnected.' });
        return;
      }
      this.renewLease(session);
      if (parsed.action === 'refresh') {
        session.lastError = null;
        session.discardBeforeMs = Date.now();
        session.captureAbort?.abort();
        this.markActive(session);
        if (session.streamEnded && session.abort) {
          session.streamEnded = false;
          this.startPushStream(session, session.abort.signal);
        }
        if (!(session.stopStream && session.lastStreamFrameAt > 0 && Date.now() - session.lastStreamFrameAt < 1_500)) {
          try {
            await this.captureOnce(session, AbortSignal.timeout(8_000));
          } catch (error) {
            session.lastError = error instanceof Error ? error.message : String(error);
          }
        }
        sendJson(res, 200, { ok: true, ...this.serializePoll(session, 0) });
        return;
      }
      if (parsed.action === 'copy_screenshot') {
        const current = session.frame;
        const sourceBytes = current?.rawBytes ?? current?.bytes;
        const sourceMime: ScreenImageMimeType = current?.rawBytes ? 'image/png' : (current?.mimeType ?? 'image/png');
        if (!sourceBytes) {
          sendJson(res, 409, { ok: false, error: 'No screen frame is available to copy yet.' });
          return;
        }
        try {
          const clipBytes = sourceMime === 'image/png' ? normalizePngTo8Bit(sourceBytes) : sourceBytes;
          await copyImageToSystemClipboard(clipBytes, sourceMime);
          sendJson(res, 200, { ok: true, copied: true });
        } catch (error) {
          sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
        }
        return;
      }
      if (!session.controller.interactive || !session.controller.perform || !session.controller.capabilities[parsed.action]) {
        sendJson(res, 400, { ok: false, code: 'unsupported', error: `Action ${parsed.action} is not available for this target.` });
        return;
      }
      if (session.actionInFlight) {
        sendJson(res, 409, { ok: false, code: 'device_busy', error: 'Another screen action is already in progress.' });
        return;
      }
      session.actionInFlight = true;
      // Preempt any in-flight stale capture so USB/device bandwidth is free for input and post-action capture starts immediately.
      session.captureAbort?.abort();
      try {
        const frameSize = session.frame
          ? { width: session.frame.nativeWidth, height: session.frame.nativeHeight }
          : undefined;
        await session.controller.perform(parsed, frameSize, AbortSignal.timeout(12_000));
        // Clear actionInFlight before waking the loop so the fresh post-action capture starts with zero delay.
        session.actionInFlight = false;
        session.discardBeforeMs = Date.now();
        this.markActive(session);
        sendJson(res, 200, { ok: true, ...this.serializePoll(session, session.frame?.seq ?? 0, true) });
      } catch (error) {
        session.actionInFlight = false;
        session.wakeLoop?.();
        sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
      }
      return;
    }

    sendJson(res, 404, { error: 'Not found.' });
  }
}
