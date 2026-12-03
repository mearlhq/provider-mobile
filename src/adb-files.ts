import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, posix } from 'node:path';
import { promisify } from 'node:util';
import type { PageDownloadParams } from '@mearl/browser-core';
import type { JsonObject } from '@mearl/provider';
import { WebSocket } from 'ws';
import { executable, type Phone } from './devices.js';
import type { BrowserConnection } from './transport.js';

const exec = promisify(execFile);
const sizeLimit = 256 * 1024 * 1024;
type Request = Parameters<BrowserConnection['invoke']>[0];

export class AdbFiles {
  private readonly deviceDirectories = new Set<string>();
  private readonly hostDirectories = new Set<string>();
  private readonly controllers = new Set<AbortController>();
  private readonly transfers = new Set<Promise<unknown>>();
  private closed = false;
  private downloading = false;

  constructor(
    private readonly phone: Phone,
    private readonly connection: BrowserConnection,
    private readonly endpoint: string,
  ) {}

  private invokeAdb(args: string[], deadline?: number, signal?: AbortSignal) {
    return exec(executable('android'), ['-s', this.phone.id, ...args], {
      signal, timeout: Math.max(1, Math.min(90_000, (deadline ?? Infinity) - Date.now())),
      maxBuffer: 1024 * 1024, windowsHide: true,
    });
  }

  invoke(request: Request) {
    if (this.closed) throw new Error('Android file transfer connection is closed.');
    const controller = new AbortController();
    this.controllers.add(controller);
    const transfer = request.action === 'page_upload'
      ? this.upload(request, controller.signal)
      : this.download(request, controller.signal);
    this.transfers.add(transfer);
    return transfer.finally(() => {
      this.controllers.delete(controller);
      this.transfers.delete(transfer);
    });
  }

  private async upload(request: Request, signal: AbortSignal) {
    const { filePaths, files, ...data } = request.data ?? {};
    if (files || !Array.isArray(filePaths) || !filePaths.length ||
        filePaths.length > 32 || !filePaths.every((file): file is string => typeof file === 'string' && isAbsolute(file))) {
      throw new Error('page_upload: Provide up to 32 absolute host file paths or stage files through Mearl.');
    }
    const metadata = await Promise.all(filePaths.map(file => stat(file)));
    if (metadata.some(file => !file.isFile()) || metadata.reduce((total, file) => total + file.size, 0) > sizeLimit)
      throw new Error('page_upload: Files must be regular files, at most 256 MiB total.');
    const directory = `/sdcard/Download/.mearl-${randomUUID()}`;
    this.deviceDirectories.add(directory);
    let assigned = false;
    try {
      const remotePaths: string[] = [];
      for (const [index, file] of filePaths.entries()) {
        const parent = `${directory}/${index}`;
        await this.invokeAdb(['shell', 'mkdir', '-p', parent], request.deadline, signal);
        const path = `${parent}/${basename(file).replace(/[\u0000-\u001f\u007f]/g, '_')}`;
        await this.invokeAdb(['push', file, path], request.deadline, signal);
        remotePaths.push(path);
      }
      signal.throwIfAborted();
      // Chrome can read selected files later, when the user or the page submits the form.
      assigned = true;
      return await this.connection.invoke({
        ...request, data: { ...data, filePaths: remotePaths },
      });
    } finally {
      if (!assigned) await this.removeDeviceDirectory(directory);
    }
  }

  private async removeDeviceDirectory(directory: string) {
    try {
      await this.invokeAdb(['shell', 'rm', '-rf', directory], Date.now() + 2_500);
      this.deviceDirectories.delete(directory);
    } catch {
      // Retain the path for another cleanup attempt when the connection is released.
    }
  }

  private async download(request: Request, signal: AbortSignal) {
    const input = request.data ?? {};
    const data = input as unknown as PageDownloadParams;
    const timeout = data.timeout ?? 30_000;
    if (!Number.isFinite(timeout) || timeout < 1_000 || timeout > 300_000 || !data.trigger)
      throw new Error('page_download: Invalid download timeout or click target.');
    if (this.downloading) throw new Error('DOWNLOAD_CAPTURE_BUSY');
    this.downloading = true;
    let browser: WebSocket | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let directory: string | undefined;
    let enabled = false;
    try {
      const result = await this.connection.invoke({
        ...request, action: 'page_frames', data: { tabId: data.tabId },
      }) as { frames: { frameId: string }[] };
      const frames = new Set(result.frames.map(frame => frame.frameId));
      if (!frames.size) throw new Error('page_download: No attached page frames.');
      signal.throwIfAborted();
      browser = new WebSocket(this.endpoint, { handshakeTimeout: 3_000 });
      const socket = browser;
      socket.on('error', () => socket.terminate());
      await once(socket, 'open', { signal });
      let downloadId: string | undefined;
      let filename: string | undefined;
      let finish!: (value: { filename: string; devicePath: string }) => void;
      let failed!: (error: Error) => void;
      const completed = new Promise<{ filename: string; devicePath: string }>((resolve, reject) => {
        finish = resolve;
        failed = reject;
      });
      void completed.catch(() => {});
      socket.once('close', () => failed(new Error('Android Chrome disconnected during download.')));
      socket.on('message', bytes => {
        try {
          const { method, params } = JSON.parse(bytes.toString());
          if (method === 'Browser.downloadWillBegin' && frames.has(params.frameId) &&
              (!data.url || data.url === params.url)) {
            if (downloadId && downloadId !== params.guid) {
              failed(new Error('DOWNLOAD_CAPTURE_AMBIGUOUS'));
              return;
            }
            downloadId = params.guid;
            filename = posix.basename(String(params.suggestedFilename ?? 'download')).replace(/[\\/]/g, '_');
          }
          if (method !== 'Browser.downloadProgress' || !downloadId || params.guid !== downloadId) return;
          if (params.state === 'canceled') failed(new Error('DOWNLOAD_CANCELED'));
          if (params.state === 'completed') {
            const path = params.filePath;
            if (typeof path !== 'string' || path !== posix.normalize(path) ||
                !/^\/(?:sdcard|storage\/(?:emulated\/\d+|[\da-fA-F-]+))\//.test(path)) {
              failed(new Error('DOWNLOAD_PATH_UNAVAILABLE: Chrome did not return a shared Android download path.'));
              return;
            }
            finish({ filename: filename === '.' || filename === '..' || !filename ? 'download' : filename, devicePath: path });
          }
        } catch { failed(new Error('Invalid Android Chrome download event.')); }
      });
      await configureDownloadEvents(socket, 1, true);
      enabled = true;
      const aborted = () => failed(new Error('Android download connection was released.'));
      signal.addEventListener('abort', aborted, { once: true });
      try {
        signal.throwIfAborted();
        timer = setTimeout(
          () => failed(new Error('DOWNLOAD_CAPTURE_UNCERTAIN: Inspect Chrome downloads before retrying.')),
          Math.max(1, Math.min(timeout, (request.deadline ?? Infinity) - Date.now())),
        );
        const action = await this.connection.invoke({
          ...request, action: 'page_click', data: { ...input.trigger as JsonObject, tabId: data.tabId },
        });
        if ((action as { action?: { success?: boolean } })?.action?.success === false)
          throw new Error('page_download: The download click failed.');
        const { filename: name, devicePath } = await completed;
        directory = await mkdtemp(join(tmpdir(), 'mearl-android-download-'));
        this.hostDirectories.add(directory);
        const filePath = join(directory, 'artifact');
        await this.invokeAdb(['pull', devicePath, filePath], request.deadline, signal);
        const metadata = await stat(filePath);
        if (!metadata.isFile() || metadata.size > sizeLimit) throw new Error('Downloaded file exceeds 256 MiB.');
        return { filename: name, filePath, action, owned: true };
      } finally {
        signal.removeEventListener('abort', aborted);
      }
    } catch (error) {
      if (directory) {
        this.hostDirectories.delete(directory);
        await rm(directory, { recursive: true, force: true });
      }
      throw error;
    } finally {
      clearTimeout(timer);
      if (browser && enabled) await configureDownloadEvents(browser, 2, false).catch(() => {});
      browser?.terminate();
      this.downloading = false;
    }
  }

  async dispose() {
    this.closed = true;
    for (const controller of this.controllers) controller.abort();
    await Promise.allSettled(this.transfers);
    await Promise.allSettled([
      ...[...this.deviceDirectories].map(path => this.removeDeviceDirectory(path)),
      ...[...this.hostDirectories].map(path => rm(path, { recursive: true, force: true })),
    ]);
  }
}

function configureDownloadEvents(socket: WebSocket, id: number, eventsEnabled: boolean) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => done(new Error('Chrome download event setup timed out.')), 1_500);
    const closed = () => done(new Error('Chrome disconnected during download event setup.'));
    const receive = (bytes: Buffer) => {
      try {
        const reply = JSON.parse(bytes.toString());
        if (reply.id === id) done(reply.error && new Error(reply.error.message));
      } catch { done(new Error('Invalid Chrome download event response.')); }
    };
    const done = (error?: Error) => {
      clearTimeout(timer);
      socket.off('message', receive);
      socket.off('close', closed);
      if (error) reject(error);
      else resolve();
    };
    socket.on('message', receive);
    socket.once('close', closed);
    socket.send(JSON.stringify({ id, method: 'Browser.setDownloadBehavior', params: { behavior: 'default', eventsEnabled } }),
      error => { if (error) done(error); });
  });
}
