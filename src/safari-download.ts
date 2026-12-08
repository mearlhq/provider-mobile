/// <reference lib="dom" />

import { constants, createWriteStream } from 'node:fs';
import { lstat, mkdtemp, open, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { PageActionPreconditionError, type PageDownloadParams } from '@mearl/browser-core';
import { safariAttachmentName, safariDownloadLimit, SafariDownloadHandoff } from './ios/download-capture.js';

export function resolveSafariDownload(node: Node | null, expected: string | null) {
  const element = node?.nodeType === Node.TEXT_NODE ? node.parentElement : node as Element | null;
  const anchor = element?.closest('a[href]');
  if (!(anchor instanceof HTMLAnchorElement) || !anchor.isConnected)
    return { viaClick: true };
  const url = new URL(anchor.href);
  if (expected && url.href !== expected) return { error: 'The download link no longer matches the requested URL.' };
  if (!['https:', 'http:', 'blob:'].includes(url.protocol) || url.origin !== location.origin || url.username || url.password)
    return { viaClick: true };
  return { url: url.href, name: anchor.download, requiresAttachment: !anchor.hasAttribute('download') && url.protocol !== 'blob:' };
}

export async function readSafariDownload(link: { url: string; name: string; requiresAttachment: boolean }, limit: number, timeout: number) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(link.url, { credentials: 'same-origin', redirect: 'error', signal: controller.signal });
    const disposition = response.headers.get('content-disposition') ?? '';
    if (!response.ok || !response.body) return { error: 'Safari did not return the download content.' };
    if (link.requiresAttachment && !/^attachment(?:;|$)/i.test(disposition)) {
      await response.body.cancel();
      return { error: 'Safari did not identify the response as an attachment.' };
    }
    if (Number(response.headers.get('content-length')) > limit) {
      await response.body.cancel();
      return { error: 'The Safari download exceeds 4 MiB.' };
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        bytes += chunk.value.length;
        if (bytes > limit) {
          await reader.cancel();
          return { error: 'The Safari download exceeds 4 MiB.' };
        }
        chunks.push(chunk.value);
      }
    } finally { reader.releaseLock(); }
    const parts: string[] = [];
    for (const chunk of chunks) {
      for (let offset = 0; offset < chunk.length; offset += 16_384)
        parts.push(String.fromCharCode(...chunk.subarray(offset, offset + 16_384)));
    }
    return { base64: btoa(parts.join('')), bytes, name: link.name, disposition };
  } catch {
    return { error: 'Safari could not read the linked file within the download deadline.' };
  } finally { clearTimeout(timer); }
}

export function readSafariDownloadRequest(data: PageDownloadParams, deadline?: number) {
  const { trigger, url } = data;
  if (!trigger || ![trigger.selector, trigger.text, trigger.point].some(value => value !== undefined))
    throw new PageActionPreconditionError('page_download: Select a Safari link or download control.');
  if (url !== undefined && (typeof url !== 'string' || !URL.canParse(url) || new URL(url).username || new URL(url).password))
    throw new PageActionPreconditionError('page_download: url must be an absolute download URL without credentials.');
  const timeout = data.timeout ?? 15_000;
  if (!Number.isSafeInteger(timeout) || timeout < 1000 || timeout > 300_000)
    throw new PageActionPreconditionError('page_download: Invalid timeout.');
  const direct = typeof trigger.selector === 'string' && trigger.selector.trim() &&
    trigger.text === undefined && trigger.point === undefined && trigger.scope === undefined &&
    (trigger.clickMode === undefined || trigger.clickMode === 'auto' || trigger.clickMode === 'dom');
  return { trigger, selector: direct ? trigger.selector : undefined, expected: url ? new URL(url).href : null,
    frameId: trigger.frameId, deadline: Math.min(deadline ?? Infinity, Date.now() + timeout), limit: safariDownloadLimit };
}

export const safariSystemDownloadLimit = 256 * 1024 * 1024;

function downloadFileName(url: string) {
  const leaf = new URL(url).pathname.split('/').at(-1);
  try { return leaf && decodeURIComponent(leaf); }
  catch { return undefined; }
}

export function safariSystemFilename(handoff: SafariDownloadHandoff) {
  const name = safariAttachmentName(handoff.attachment.disposition) || downloadFileName(handoff.attachment.url);
  return name && name !== '.' && name !== '..' && name.length <= 255 && !/[\\/\u0000-\u001f\u007f]/.test(name) ? name : undefined;
}

interface SyncDirectory {
  path: string;
  existing: Set<string>;
}

export async function prepareSafariSyncDirectory(directory: string | undefined): Promise<SyncDirectory | undefined> {
  if (!directory || !isAbsolute(directory)) return undefined;
  try {
    const path = await realpath(directory);
    const contents = await readdir(path);
    return { path, existing: new Set(contents) };
  } catch { return undefined; }
}

export class SafariDownloads {
  private readonly directories = new Set<string>();
  private closed = false;

  async store(
    result: { base64?: string; bytes?: number; name?: string; disposition?: string; error?: string },
    url: string, action: unknown = { downloaded: true, dispatchMode: 'safari-link' },
  ) {
    if (result.error || typeof result.base64 !== 'string' || !Number.isSafeInteger(result.bytes) ||
        result.base64.length > Math.ceil(safariDownloadLimit / 3) * 4)
      throw new Error(result.error ?? 'Safari did not return a complete download.');
    const bytes = Buffer.from(result.base64, 'base64');
    if (bytes.length !== result.bytes || bytes.length > safariDownloadLimit || this.closed)
      throw new Error('Safari did not return a complete download.');
    const fallback = new URL(url).protocol === 'blob:' ? '' : new URL(url).pathname.split('/').at(-1);
    const name = ((result.disposition && safariAttachmentName(result.disposition)) || result.name || fallback || 'download').replace(/[\\/\u0000-\u001f\u007f]/g, '_').trim().slice(0, 255);
    const filename = !name || name === '.' || name === '..' ? 'download' : name;
    const temp = await mkdtemp(join(tmpdir(), 'mearl-safari-download-'));
    const filePath = join(temp, 'artifact');
    try {
      await writeFile(filePath, bytes, { flag: 'wx', mode: 0o600 });
      if (this.closed) throw new Error('The Safari download connection closed.');
      this.directories.add(temp);
      return { filename, filePath, owned: true, action };
    } catch (error) {
      await rm(temp, { recursive: true, force: true });
      throw error;
    }
  }

  async storeSynced(directory: SyncDirectory, handoff: SafariDownloadHandoff, deadline: number) {
    const { expectedBytes } = handoff.attachment;
    const filename = safariSystemFilename(handoff);
    if (!filename || directory.existing.has(filename) ||
        (expectedBytes !== undefined && expectedBytes > safariSystemDownloadLimit))
      throw handoff;

    const source = join(directory.path, filename);
    let previous: { dev: number; ino: number; size: number; mtimeMs: number } | undefined;
    while (!this.closed && Date.now() < deadline) {
      const stats = await lstat(source).catch(error => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw error;
      });
      if (!stats) previous = undefined;
      else {
        if (!stats.isFile() || stats.size > safariSystemDownloadLimit) throw handoff;
        const sizeMatches = expectedBytes === undefined ? stats.size > 0 : expectedBytes === stats.size;
        const matches = (value: typeof stats) => previous && value.dev === previous.dev && value.ino === previous.ino &&
          value.size === previous.size && value.mtimeMs === previous.mtimeMs;
        if (sizeMatches && matches(stats)) {
          const file = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW);
          let temp: string | undefined;
          try {
            const state = await file.stat();
            if (!state.isFile() || !matches(state)) { previous = undefined; continue; }
            temp = await mkdtemp(join(tmpdir(), 'mearl-safari-download-'));
            const filePath = join(temp, 'artifact');
            if (state.size === 0) await writeFile(filePath, Buffer.alloc(0), { flag: 'wx', mode: 0o600 });
            else await pipeline(file.createReadStream({ autoClose: false, end: state.size - 1 }),
              createWriteStream(filePath, { flags: 'wx', mode: 0o600 }), {
                signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
              });
            if (!matches(await file.stat()) || (await lstat(filePath)).size !== state.size || this.closed)
              throw handoff;
            this.directories.add(temp);
            temp = undefined;
            return { filename, filePath, owned: true, action: handoff.action };
          } finally {
            await file.close();
            if (temp) await rm(temp, { recursive: true, force: true });
          }
        }
        previous = stats;
      }
      await delay(Math.min(300, Math.max(1, deadline - Date.now())));
    }
    throw handoff;
  }

  async storeSelection(filename: string, size: number, read: (offset: number, length: number) => Promise<string | undefined>,
    handoff: SafariDownloadHandoff, deadline: number) {
    if (this.closed || !Number.isSafeInteger(size) || size < 0 || size > safariSystemDownloadLimit)
      throw handoff;
    const temp = await mkdtemp(join(tmpdir(), 'mearl-safari-download-'));
    const filePath = join(temp, 'artifact');
    try {
      const output = await open(filePath, 'wx', 0o600);
      try {
        for (let offset = 0; offset < size;) {
          if (this.closed || Date.now() >= deadline) throw handoff;
          const length = Math.min(512 * 1024, size - offset);
          const encoded = await read(offset, length);
          if (typeof encoded !== 'string' || encoded.length !== Math.ceil(length / 3) * 4)
            throw handoff;
          const chunk = Buffer.from(encoded, 'base64');
          if (chunk.length !== length) throw handoff;
          await output.writeFile(chunk);
          offset += length;
        }
      } finally { await output.close(); }
      if (this.closed || (await lstat(filePath)).size !== size) throw handoff;
      this.directories.add(temp);
      return { filename, filePath, owned: true, action: handoff.action };
    } catch (error) {
      await rm(temp, { recursive: true, force: true });
      throw error;
    }
  }

  async dispose() {
    this.closed = true;
    const paths = [...this.directories];
    this.directories.clear();
    await Promise.allSettled(paths.map(path => rm(path, { recursive: true, force: true })));
  }
}
