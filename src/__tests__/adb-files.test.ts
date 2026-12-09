import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import { afterEach, expect, it, vi } from 'vitest';
import { AdbFiles } from '../adb-files.js';
import type { BrowserConnection } from '../transport.js';

const { adb } = vi.hoisted(() => ({ adb: vi.fn() }));
vi.mock('node:child_process', () => ({ execFile: adb }));
const phone = { id: 'test-android', name: 'Android', status: 'ready', connection: 'usb' } as const;

afterEach(() => adb.mockReset());

it('stages Android uploads with their filenames and cleans up their owned directories on detach', async () => {
  adb.mockImplementation((_file, _args, _options, done) => done(null, '', ''));
  const invoke = vi.fn<BrowserConnection['invoke']>().mockResolvedValue({ uploaded: true });
  const files = new AdbFiles(phone, { invoke, isAlive: () => true, async dispose() {} }, 'ws://127.0.0.1:9');
  const folder = await mkdtemp(join(tmpdir(), 'mearl-adb-upload-test-'));
  try {
    const filePath = join(folder, 'sample file.txt');
    await writeFile(filePath, 'test');
    await expect(files.invoke({
      action: 'page_upload', data: { tabId: 5, selector: '#upload', filePaths: [filePath] },
    })).resolves.toEqual({ uploaded: true });
    const remote = '/sdcard/Download/.mearl-';
    expect(invoke).toHaveBeenCalledWith({
      action: 'page_upload',
      data: { tabId: 5, selector: '#upload', filePaths: [expect.stringMatching(/^\/sdcard\/Download\/\.mearl-.*\/0\/sample file\.txt$/)] },
    });
    expect(adb.mock.calls[1][1]).toEqual(['-s', phone.id, 'push', filePath, expect.stringContaining(remote)]);
    expect(adb.mock.calls).toHaveLength(2);
    await files.dispose();
    expect(adb.mock.calls[2][1]).toEqual(['-s', phone.id, 'shell', 'rm', '-rf', expect.stringContaining(remote)]);
  } finally {
    await files.dispose();
    await rm(folder, { recursive: true, force: true });
  }
});

it('falls back to in-page DataTransfer staging when Android Scoped Storage blocks reading the pushed file', async () => {
  adb.mockImplementation((_file, _args, _options, done) => done(null, '', ''));
  const evalCalls: string[] = [];
  const invoke = vi.fn<BrowserConnection['invoke']>().mockImplementation(async request => {
    if (request.action === 'page_upload') {
      return {
        action: {
          name: 'page_upload',
          success: false,
          error: 'The browser could not read the requested file #1. Use a path available on the browser host.',
        },
      };
    }
    if (request.action === 'page_eval') {
      const expr = String(request.data.expression ?? '');
      evalCalls.push(expr);
      if (expr.includes('assignSafariFiles')) {
        return { result: { uploaded: true, fileCount: 1, tag: 'input' } };
      }
      return { result: undefined };
    }
    throw new Error(`Unexpected action: ${request.action}`);
  });
  const files = new AdbFiles(phone, { invoke, isAlive: () => true, async dispose() {} }, 'ws://127.0.0.1:9');
  const folder = await mkdtemp(join(tmpdir(), 'mearl-adb-upload-fallback-'));
  try {
    const filePath = join(folder, 'scoped.txt');
    await writeFile(filePath, 'scoped-payload');
    await expect(files.invoke({
      action: 'page_upload', data: { tabId: 5, selector: '#upload', filePaths: [filePath] },
    })).resolves.toEqual({ uploaded: true, fileCount: 1, tag: 'input' });
    // Cleaned up the unreachable /sdcard/Download/.mearl-... directory immediately
    expect(adb.mock.calls[2][1]).toEqual(['-s', phone.id, 'shell', 'rm', '-rf', expect.stringContaining('/sdcard/Download/.mearl-')]);
    expect(evalCalls.some(expr => expr.includes('assignSafariFiles') && expr.includes('#upload'))).toBe(true);
  } finally {
    await files.dispose();
    await rm(folder, { recursive: true, force: true });
  }
});

it('returns the Android download as a local artifact and restores download events', async () => {
  const devicePath = '/storage/emulated/0/Download/receipt.txt';
  adb.mockImplementation((_file, args, _options, done) => {
    if (args[2] === 'pull') return void writeFile(args[4], 'download bytes').then(() => done(null, '', ''), done);
    done(null, '', '');
  });
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const { port } = server.address() as { port: number };
  let socket: WebSocket;
  const configuration: boolean[] = [];
  server.on('connection', client => {
    socket = client;
    socket.on('message', bytes => {
      const message = JSON.parse(bytes.toString());
      if (message.method === 'Browser.setDownloadBehavior') {
        expect(message.params.behavior).toBe('default');
        configuration.push(message.params.eventsEnabled);
      }
      socket.send(JSON.stringify({ id: message.id, result: {} }));
    });
  });
  const invoke = vi.fn<BrowserConnection['invoke']>().mockImplementation(async request => {
    if (request.action === 'page_frames') return { frames: [{ frameId: 'test' }] };
    socket.send(JSON.stringify({ method: 'Browser.downloadWillBegin',
      params: { frameId: 'test', guid: 'abc', suggestedFilename: 'receipt.txt', url: 'https://example.com/receipt' } }));
    socket.send(JSON.stringify({ method: 'Browser.downloadProgress', params: { guid: 'abc', state: 'completed', filePath: devicePath } }));
    return { clicked: true };
  });
  const files = new AdbFiles(phone, { invoke, isAlive: () => true, async dispose() {} }, `ws://127.0.0.1:${port}`);
  try {
    const result = await files.invoke({
      action: 'page_download',
      data: { tabId: 5, trigger: { selector: 'a' }, url: 'https://example.com/receipt' },
    }) as { filename: string; filePath: string; owned: boolean };
    expect(result).toMatchObject({ filename: 'receipt.txt', owned: true });
    expect(await readFile(result.filePath, 'utf8')).toBe('download bytes');
    expect(adb.mock.calls[0][1]).toEqual(['-s', phone.id, 'pull', devicePath, result.filePath]);
    expect(configuration).toEqual([true, false]);
    await files.dispose();
    await expect(readFile(result.filePath)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    await files.dispose();
    for (const client of server.clients) client.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
