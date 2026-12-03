/// <reference lib="dom" />
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { basename, extname, isAbsolute } from 'node:path';
import type { JsonValue } from '@mearl/provider';
import type { SafariEvaluate } from './safari-actions.js';

type PendingUpload = { parts: Uint8Array<ArrayBuffer>[]; transfer: DataTransfer };
type UploadPhase = 'begin' | 'chunk' | 'file' | 'discard';
const mimeTypes: Record<string, string> = {
  '.csv': 'text/csv', '.gif': 'image/gif', '.jpeg': 'image/jpeg', '.jpg': 'image/jpeg',
  '.json': 'application/json', '.mp4': 'video/mp4', '.pdf': 'application/pdf',
  '.png': 'image/png', '.txt': 'text/plain', '.webp': 'image/webp', '.zip': 'application/zip',
};

function stageInSafari(key: string, phase: UploadPhase, argument?: string, mime?: string): void {
  const page = globalThis as unknown as Record<symbol, PendingUpload | undefined>;
  const slot = Symbol.for(key);
  if (phase === 'discard') { delete page[slot]; return; }
  if (phase === 'begin') {
    page[slot] = { parts: [], transfer: new DataTransfer() };
    setTimeout(() => delete page[slot], 120_000);
    return;
  }
  const state = page[slot];
  if (!state) throw new Error('page_upload: The page navigated before the transfer completed.');
  if (phase === 'chunk') {
    const binary = atob(argument!);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
    state.parts.push(bytes);
  } else {
    state.transfer.items.add(new File(state.parts, argument!, { type: mime }));
    state.parts = [];
  }
}

export function assignSafariFiles(node: Node | null, key: string) {
  const page = globalThis as unknown as Record<symbol, PendingUpload | undefined>;
  const state = page[Symbol.for(key)];
  if (!state) return { error: 'page_upload: The staged files expired.' };
  if (!(node instanceof HTMLInputElement) || node.type !== 'file' || !node.isConnected || node.disabled)
    return { error: 'page_upload: Select a connected, enabled <input type="file">.' };
  const fileCount = state.transfer.files.length;
  if (!node.multiple && fileCount !== 1) return { error: 'page_upload: This input accepts only one file.' };
  node.files = state.transfer.files;
  if (node.files.length !== fileCount) return { error: 'page_upload: Safari rejected the file selection.' };
  delete page[Symbol.for(key)];
  node.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  node.dispatchEvent(new Event('change', { bubbles: true }));
  return { uploaded: true, fileCount, tag: 'input' };
}

export async function withStagedSafariFiles<T>(
  files: unknown,
  key: string,
  evaluate: SafariEvaluate,
  assign: () => Promise<T>,
) {
  if (!Array.isArray(files) || !files.length || files.length > 32 ||
      !files.every((file): file is string => typeof file === 'string' && isAbsolute(file))) {
    throw new Error('page_upload: Provide up to 32 absolute host file paths or stage files through Mearl.');
  }
  const metadata = await Promise.all(files.map(file => stat(file)));
  const limit = 32 * 1024 * 1024;
  if (metadata.some(item => !item.isFile()) || metadata.reduce((sum, item) => sum + item.size, 0) > limit)
    throw new Error('page_upload: Safari accepts regular files up to 32 MiB total per selection.');
  const stage = (phase: UploadPhase, args: JsonValue[] = []) => evaluate(stageInSafari.toString(), [key, phase, ...args]);
  try {
    await stage('begin');
    let bytes = 0;
    for (const file of files) {
      for await (const chunk of createReadStream(file, { highWaterMark: 192 * 1024 })) {
        const data = chunk as Buffer;
        bytes += data.length;
        if (bytes > limit) throw new Error('page_upload: Safari file selection exceeded 32 MiB while reading.');
        await stage('chunk', [data.toString('base64')]);
      }
      await stage('file', [basename(file), mimeTypes[extname(file).toLowerCase()] ?? '']);
    }
    return await assign();
  } finally {
    await stage('discard').catch(() => {});
  }
}
