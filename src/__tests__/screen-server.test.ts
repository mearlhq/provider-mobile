import { deflateSync, inflateSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { normalizePngTo8Bit } from '../native-actions.js';
import {
  MobileScreenServer,
  parseImageDimensions,
  parseScreenAction,
  type ScreenTargetController,
} from '../screen-server.js';

function fakePng(width: number, height: number, fill = 0): Buffer {
  const buf = Buffer.alloc(32, fill);
  Buffer.from('89504e470d0a1a0a', 'hex').copy(buf, 0);
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

function fakeJpeg(width: number, height: number): Buffer {
  const buf = Buffer.alloc(20, 0);
  buf[0] = 0xff;
  buf[1] = 0xd8;
  buf[2] = 0xff;
  buf[3] = 0xc0; // SOF0
  buf.writeUInt16BE(11, 4);
  buf[6] = 8;
  buf.writeUInt16BE(height, 7);
  buf.writeUInt16BE(width, 9);
  buf[17] = 0xff;
  buf[18] = 0xd9;
  return buf;
}

const servers: MobileScreenServer[] = [];

afterEach(async () => {
  while (servers.length) {
    await servers.pop()!.dispose();
  }
});

describe('parseImageDimensions & parseScreenAction', () => {
  it('parses PNG and JPEG dimensions and rejects invalid buffers', () => {
    expect(parseImageDimensions(fakePng(1080, 2400))).toEqual({ mimeType: 'image/png', width: 1080, height: 2400 });
    expect(parseImageDimensions(fakeJpeg(1179, 2556))).toEqual({ mimeType: 'image/jpeg', width: 1179, height: 2556 });
    expect(parseImageDimensions(Buffer.from('not-an-image'))).toBeUndefined();
  });

  it('validates screen action payloads', () => {
    expect(parseScreenAction({ action: 'refresh' })).toEqual({ action: 'refresh' });
    expect(parseScreenAction({ action: 'tap', x: 0.5, y: 0.25 })).toEqual({ action: 'tap', x: 0.5, y: 0.25 });
    expect(parseScreenAction({ action: 'tap', x: 1.5, y: 0.5 })).toBeUndefined();
    expect(parseScreenAction({ action: 'drag', fromX: 0.2, fromY: 0.8, toX: 0.2, toY: 0.2, durationMs: 300 }))
      .toEqual({ action: 'drag', fromX: 0.2, fromY: 0.8, toX: 0.2, toY: 0.2, durationMs: 300 });
    expect(parseScreenAction({ action: 'unknown' })).toBeUndefined();
  });

  it('downconverts 16-bit PNGs to 8-bit, strips opaque alpha, preserves color chunks, and falls back safely', () => {
    function buildChunk(type: string, data: Buffer): Buffer {
      const out = Buffer.alloc(12 + data.length);
      out.writeUInt32BE(data.length, 0);
      out.write(type, 4, 4, 'ascii');
      data.copy(out, 8);
      return out;
    }
    function build16BitPng(width: number, height: number, colorType: 2 | 6, alpha16 = 0xffff): Buffer {
      const channels = colorType === 6 ? 4 : 3;
      const ihdr = Buffer.alloc(13);
      ihdr.writeUInt32BE(width, 0);
      ihdr.writeUInt32BE(height, 4);
      ihdr[8] = 16;
      ihdr[9] = colorType;
      const raw = Buffer.alloc(height * (1 + width * channels * 2));
      let pos = 0;
      for (let y = 0; y < height; y++) {
        raw[pos++] = 0; // None filter
        for (let x = 0; x < width; x++) {
          const r = ((x * 7 + y * 13) & 0xff) * 257;
          const g = ((x * 19 + y * 5) & 0xff) * 257;
          const b = ((x * 3 + y * 29) & 0xff) * 257;
          raw.writeUInt16BE(r, pos); pos += 2;
          raw.writeUInt16BE(g, pos); pos += 2;
          raw.writeUInt16BE(b, pos); pos += 2;
          if (colorType === 6) {
            raw.writeUInt16BE(alpha16, pos); pos += 2;
          }
        }
      }
      const cicp = Buffer.from([12, 13, 0, 1]);
      return Buffer.concat([
        Buffer.from('89504e470d0a1a0a', 'hex'),
        buildChunk('IHDR', ihdr),
        buildChunk('cICP', cicp),
        buildChunk('IDAT', deflateSync(raw)),
        buildChunk('IEND', Buffer.alloc(0)),
      ]);
    }

    // 1. Opaque 16-bit RGBA shrinks to 8-bit RGB and preserves cICP.
    const opaque16 = build16BitPng(64, 64, 6, 0xffff);
    const opaque8 = normalizePngTo8Bit(opaque16);
    expect(opaque8.length).toBeLessThan(opaque16.length);
    expect(opaque8[24]).toBe(8);
    expect(opaque8[25]).toBe(2);
    expect(opaque8.includes(Buffer.from('cICP'))).toBe(true);
    expect(parseImageDimensions(opaque8)).toEqual({ mimeType: 'image/png', width: 64, height: 64 });

    // 2. Translucent 16-bit RGBA shrinks to 8-bit RGBA (keeps alpha channel).
    const semi16 = build16BitPng(64, 64, 6, 0x8080);
    const semi8 = normalizePngTo8Bit(semi16);
    expect(semi8.length).toBeLessThan(semi16.length);
    expect(semi8[24]).toBe(8);
    expect(semi8[25]).toBe(6);

    // 3. 8-bit PNG passes through unchanged.
    expect(normalizePngTo8Bit(opaque8)).toBe(opaque8);

    // 4. Corrupted IDAT falls back to the original buffer without throwing.
    const corrupt = Buffer.concat([
      Buffer.from('89504e470d0a1a0a', 'hex'),
      buildChunk('IHDR', Buffer.from([0, 0, 0, 4, 0, 0, 0, 4, 16, 2, 0, 0, 0])),
      buildChunk('IDAT', Buffer.from('not-valid-zlib')),
      buildChunk('IEND', Buffer.alloc(0)),
    ]);
    expect(normalizePngTo8Bit(corrupt)).toBe(corrupt);
    // Sanity check zlib roundtrip produces valid decodable IDAT.
    const idatStart = opaque8.indexOf('IDAT') + 4;
    const idatLen = opaque8.readUInt32BE(idatStart - 8);
    expect(inflateSync(opaque8.subarray(idatStart, idatStart + idatLen)).length).toBe(64 * (1 + 64 * 3));
  });
});

describe('MobileScreenServer', () => {
  it('serves authenticated HTML view, streams frames on demand, and executes native actions', async () => {
    const server = new MobileScreenServer({
      leaseMs: 1_500,
      htmlLoader: () => '<!doctype html><title>test-viewer</title>',
    });
    servers.push(server);

    let frameCounter = 0;
    const perform = vi.fn(async () => {});
    const controller: ScreenTargetController = {
      browserId: 'android-native:abc123',
      title: 'Android screen',
      platform: 'android',
      connection: 'usb',
      targetKind: 'native',
      interactive: true,
      capabilities: { tap: true, drag: true, home: true, back: true },
      frameIntervalMs: 40,
      isConnected: () => true,
      capture: vi.fn(async () => {
        frameCounter++;
        const bytes = fakePng(1080, 2400, frameCounter % 250);
        return { bytes, mimeType: 'image/png' as const, width: 1080, height: 2400 };
      }),
      perform,
    };

    const accessUrl = new URL(await server.getAccessUrl(controller));
    expect(accessUrl.protocol).toBe('http:');
    expect(accessUrl.hostname).toBe('127.0.0.1');
    expect(accessUrl.pathname).toBe('/view');

    // Invalid token is rejected.
    const badUrl = new URL(accessUrl.toString());
    badUrl.searchParams.set('token', 'wrong');
    expect((await fetch(badUrl)).status).toBe(401);

    // Valid /view returns HTML with strict headers.
    const viewRes = await fetch(accessUrl);
    expect(viewRes.status).toBe(200);
    expect(viewRes.headers.get('cache-control')).toBe('no-store');
    expect(await viewRes.text()).toContain('test-viewer');

    // Long-poll /frame starts capture and returns the first frame.
    const frameUrl = new URL('/frame', accessUrl.origin);
    frameUrl.searchParams.set('browser', controller.browserId);
    frameUrl.searchParams.set('token', accessUrl.searchParams.get('token')!);
    frameUrl.searchParams.set('afterSeq', '0');
    frameUrl.searchParams.set('waitMs', '1000');
    const frameRes = await fetch(frameUrl);
    expect(frameRes.status).toBe(200);
    const frameJson = await frameRes.json() as Record<string, any>;
    expect(frameJson).toMatchObject({
      browserId: controller.browserId,
      status: 'live',
      interactive: true,
      frame: { seq: expect.any(Number), mimeType: 'image/png', width: 1080, height: 2400 },
    });

    // POST /action forwards native tap with latest frame dimensions.
    const actionUrl = new URL('/action', accessUrl.origin);
    actionUrl.searchParams.set('browser', controller.browserId);
    const actionRes = await fetch(actionUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${accessUrl.searchParams.get('token')}`,
      },
      body: JSON.stringify({ action: 'tap', x: 0.5, y: 0.5 }),
    });
    expect(actionRes.status).toBe(200);
    expect(perform).toHaveBeenCalledOnce();
    expect(perform).toHaveBeenCalledWith(
      { action: 'tap', x: 0.5, y: 0.5 },
      { width: 1080, height: 2400 },
      expect.any(AbortSignal),
    );

    // Removing the target revokes its token immediately.
    server.remove(controller.browserId);
    expect((await fetch(frameUrl)).status).toBe(401);
  });

  it('rejects touch actions on read-only web targets', async () => {
    const server = new MobileScreenServer({
      htmlLoader: () => '<!doctype html>',
    });
    servers.push(server);

    const controller: ScreenTargetController = {
      browserId: 'ios:web123',
      title: 'iOS Web Inspector',
      platform: 'ios',
      connection: 'usb',
      targetKind: 'web',
      interactive: false,
      capabilities: { tap: false, drag: false, home: false, back: false },
      isConnected: () => true,
      capture: async () => ({ bytes: fakePng(390, 844), mimeType: 'image/png', width: 390, height: 844 }),
    };

    const accessUrl = new URL(await server.getAccessUrl(controller));
    const actionUrl = new URL('/action', accessUrl.origin);
    actionUrl.searchParams.set('browser', controller.browserId);
    actionUrl.searchParams.set('token', accessUrl.searchParams.get('token')!);

    const tapRes = await fetch(actionUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'tap', x: 0.5, y: 0.5 }),
    });
    expect(tapRes.status).toBe(400);

    const refreshRes = await fetch(actionUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'refresh' }),
    });
    expect(refreshRes.status).toBe(200);
  });

  it('prefers push video stream frames and serves MJPEG on /stream', async () => {
    const server = new MobileScreenServer({
      leaseMs: 2_000,
      htmlLoader: () => '<!doctype html>',
    });
    servers.push(server);

    const capture = vi.fn(async () => ({ bytes: fakePng(1206, 2622), mimeType: 'image/png' as const, width: 1206, height: 2622 }));
    let emitFrame: ((frame: { bytes: Buffer; mimeType: 'image/jpeg'; width: number; height: number; nativeWidth: number; nativeHeight: number }) => void) | undefined;
    const stopStream = vi.fn();

    const controller: ScreenTargetController = {
      browserId: 'ios-native:stream1',
      title: 'iPhone screen',
      platform: 'ios',
      connection: 'usb',
      targetKind: 'native',
      interactive: true,
      capabilities: { tap: true, drag: true, home: true, back: false },
      isConnected: () => true,
      capture,
      startStream: (onFrame) => {
        emitFrame = onFrame;
        queueMicrotask(() => {
          onFrame({ bytes: fakeJpeg(441, 960), mimeType: 'image/jpeg', width: 441, height: 960, nativeWidth: 1206, nativeHeight: 2622 });
        });
        return stopStream;
      },
    };

    const accessUrl = new URL(await server.getAccessUrl(controller));
    const token = accessUrl.searchParams.get('token')!;

    // Verify /frame gets the pushed JPEG frame without falling back to capture().
    const frameUrl = new URL('/frame', accessUrl.origin);
    frameUrl.searchParams.set('browser', controller.browserId);
    frameUrl.searchParams.set('token', token);
    frameUrl.searchParams.set('waitMs', '1000');
    const frameRes = await fetch(frameUrl);
    expect(frameRes.status).toBe(200);
    expect(await frameRes.json()).toMatchObject({
      status: 'live',
      streamActive: true,
      frame: { mimeType: 'image/jpeg', width: 441, height: 960 },
    });
    expect(capture).not.toHaveBeenCalled();

    // Verify /stream serves multipart MJPEG bytes.
    const streamAbort = new AbortController();
    const streamUrl = new URL('/stream', accessUrl.origin);
    streamUrl.searchParams.set('browser', controller.browserId);
    streamUrl.searchParams.set('token', token);
    const streamRes = await fetch(streamUrl, { signal: streamAbort.signal });
    expect(streamRes.status).toBe(200);
    expect(streamRes.headers.get('content-type')).toContain('multipart/x-mixed-replace');
    const reader = streamRes.body!.getReader();
    const firstChunk = await reader.read();
    expect(Buffer.from(firstChunk.value!).toString('latin1')).toContain('--mearlframe');
    emitFrame?.({ bytes: fakeJpeg(441, 960), mimeType: 'image/jpeg', width: 441, height: 960, nativeWidth: 1206, nativeHeight: 2622 });
    streamAbort.abort();
    await reader.cancel().catch(() => {});

    server.remove(controller.browserId);
    expect(stopStream).toHaveBeenCalled();
  });

  it('discards stale frames captured before an interactive action finishes', async () => {
    const server = new MobileScreenServer({
      leaseMs: 2_000,
      htmlLoader: () => '<!doctype html>',
    });
    servers.push(server);

    let releaseFirstCapture!: () => void;
    let captureCount = 0;
    const controller: ScreenTargetController = {
      browserId: 'ios-native:fresh1',
      title: 'iPhone screen',
      platform: 'ios',
      connection: 'usb',
      targetKind: 'native',
      interactive: true,
      capabilities: { tap: true, drag: true, home: true, back: false },
      frameIntervalMs: 20,
      isConnected: () => true,
      capture: async () => {
        captureCount++;
        if (captureCount === 1) {
          await new Promise<void>(resolve => { releaseFirstCapture = resolve; });
          return { bytes: fakePng(300, 600, 1), mimeType: 'image/png', width: 300, height: 600 };
        }
        return { bytes: fakePng(300, 600, 2), mimeType: 'image/png', width: 300, height: 600 };
      },
      perform: async () => {},
    };

    const accessUrl = new URL(await server.getAccessUrl(controller));
    const token = accessUrl.searchParams.get('token')!;
    const frameUrl = new URL('/frame', accessUrl.origin);
    frameUrl.searchParams.set('browser', controller.browserId);
    frameUrl.searchParams.set('token', token);
    frameUrl.searchParams.set('waitMs', '1000');

    // Start polling so capture #1 begins and blocks.
    const pendingFrame = fetch(frameUrl);
    await vi.waitFor(() => expect(captureCount).toBe(1));

    // Perform an action while capture #1 is still in flight.
    const actionUrl = new URL('/action', accessUrl.origin);
    actionUrl.searchParams.set('browser', controller.browserId);
    const actionRes = await fetch(actionUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ action: 'tap', x: 0.5, y: 0.5 }),
    });
    expect(actionRes.status).toBe(200);

    // Release capture #1 (stale pre-tap frame); server must discard it and deliver capture #2 instead.
    releaseFirstCapture();
    const frameJson = await (await pendingFrame).json() as { frame: { data: string } | null };
    expect(frameJson.frame?.data).toBe(fakePng(300, 600, 2).toString('base64'));
  });

  it('aborts an abortable in-flight capture immediately when an interactive action arrives', async () => {
    const server = new MobileScreenServer({
      leaseMs: 2_000,
      htmlLoader: () => '<!doctype html>',
    });
    servers.push(server);

    let captureCount = 0;
    let firstAborted = false;
    const controller: ScreenTargetController = {
      browserId: 'ios-native:preempt1',
      title: 'iPhone screen',
      platform: 'ios',
      connection: 'usb',
      targetKind: 'native',
      interactive: true,
      capabilities: { tap: true, drag: true, home: true, back: false },
      frameIntervalMs: 20,
      isConnected: () => true,
      capture: async signal => {
        captureCount++;
        if (captureCount === 1) {
          return await new Promise((_, reject) => {
            signal.addEventListener('abort', () => {
              firstAborted = true;
              reject(new DOMException('Aborted', 'AbortError'));
            }, { once: true });
          });
        }
        return { bytes: fakePng(300, 600, 9), mimeType: 'image/png', width: 300, height: 600 };
      },
      perform: async () => {},
    };

    const accessUrl = new URL(await server.getAccessUrl(controller));
    const token = accessUrl.searchParams.get('token')!;
    const frameUrl = new URL('/frame', accessUrl.origin);
    frameUrl.searchParams.set('browser', controller.browserId);
    frameUrl.searchParams.set('token', token);
    frameUrl.searchParams.set('waitMs', '1000');

    const pendingFrame = fetch(frameUrl);
    await vi.waitFor(() => expect(captureCount).toBe(1));

    const actionUrl = new URL('/action', accessUrl.origin);
    actionUrl.searchParams.set('browser', controller.browserId);
    const actionRes = await fetch(actionUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ action: 'tap', x: 0.5, y: 0.5 }),
    });
    expect(actionRes.status).toBe(200);
    expect(firstAborted).toBe(true);

    const frameJson = await (await pendingFrame).json() as { status: string; error: string | null; frame: { data: string } | null };
    expect(frameJson.status).toBe('live');
    expect(frameJson.error).toBeNull();
    expect(frameJson.frame?.data).toBe(fakePng(300, 600, 9).toString('base64'));
  });

  it('wakes an idle capture loop immediately when external device activity finishes', async () => {
    const server = new MobileScreenServer({
      leaseMs: 3_000,
      htmlLoader: () => '<!doctype html>',
    });
    servers.push(server);

    let version = 1;
    let captures = 0;
    const controller: ScreenTargetController = {
      browserId: 'ios-native:wake-test',
      title: 'iPhone screen',
      platform: 'ios',
      connection: 'usb',
      targetKind: 'native',
      interactive: true,
      capabilities: { tap: true, drag: true, home: true, back: false },
      frameIntervalMs: 1_500,
      isConnected: () => true,
      capture: async () => {
        captures++;
        return { bytes: fakePng(300, 600, version), mimeType: 'image/png', width: 300, height: 600 };
      },
    };

    const accessUrl = new URL(await server.getAccessUrl(controller));
    const token = accessUrl.searchParams.get('token')!;
    const frameUrl = new URL('/frame', accessUrl.origin);
    frameUrl.searchParams.set('browser', controller.browserId);
    frameUrl.searchParams.set('token', token);
    frameUrl.searchParams.set('waitMs', '1000');

    const first = await (await fetch(frameUrl)).json() as { frame: { seq: number } | null };
    expect(first.frame?.seq).toBe(1);
    const beforeWake = captures;

    // Loop is now sleeping for 1.5s; notifyActivity should wake it immediately.
    version = 2;
    const nextUrl = new URL(frameUrl.toString());
    nextUrl.searchParams.set('afterSeq', String(first.frame!.seq));
    nextUrl.searchParams.set('waitMs', '800');
    const startedAt = Date.now();
    const pending = fetch(nextUrl);
    server.notifyActivity(controller.browserId);
    const second = await (await pending).json() as { frame: { seq: number } | null };
    expect(second.frame?.seq).toBe(2);
    expect(captures).toBeGreaterThan(beforeWake);
    expect(Date.now() - startedAt).toBeLessThan(400);
  });
});
