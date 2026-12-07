import { PageActionPreconditionError } from '@mearl/browser-core';
import { pasteboardService } from './core-device.js';
import { xpcRecord, type DeviceServices, type RemoteXpc, type Xpc } from './xpc.js';

const name = 'general';
const textType = 'public.utf8-plain-text';

async function clipboard(service: RemoteXpc, signal: AbortSignal) {
  const response = await service.request({ command: 'PULL', pasteboardName: name,
    dataPolicy: { matchSource: {} } }, signal);
  const snapshot = xpcRecord(response.pasteboard);
  if (response.command !== 'PULL_REPLY' || !Array.isArray(snapshot.items)) throw new Error('Invalid iPhone pasteboard snapshot.');
  const count = xpcRecord(snapshot.metadata).changeCount;
  return { items: snapshot.items, count: typeof count === 'bigint' || typeof count === 'number' ? count : undefined };
}

function restorable(items: Xpc[]) {
  let total = 0;
  for (const item of items) {
    const entry = xpcRecord(item);
    if (!Array.isArray(entry.types)) return false;
    const values = xpcRecord(entry.data);
    for (const type of entry.types) {
      if (typeof type !== 'string') return false;
      const content = values[type] && xpcRecord(values[type]).data;
      if (!Buffer.isBuffer(content)) return false;
      total += content.length;
    }
  }
  return total <= 8000;
}

async function setClipboard(service: RemoteXpc, items: Xpc[], signal: AbortSignal) {
  const reply = await service.request({ command: 'SET', pasteboardName: name, items, sourceMetadata: null }, signal);
  if (reply.command !== 'SET_REPLY') throw new Error('The iPhone did not acknowledge the pasteboard update.');
}

function matches(items: Xpc[], bytes: Buffer) {
  if (items.length !== 1) return false;
  const item = xpcRecord(items[0]);
  if (!Array.isArray(item.types) || item.types.length !== 1 || item.types[0] !== textType) return false;
  const payload = xpcRecord(item.data)[textType];
  const content = payload && xpcRecord(payload).data;
  return Buffer.isBuffer(content) && content.equals(bytes);
}

export async function pasteViaClipboard(services: DeviceServices, text: string, signal: AbortSignal, paste: () => Promise<void>) {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length > 8000) throw new PageActionPreconditionError('iPhone text input supports up to 8,000 UTF-8 bytes per action.');
  const service = await services.xpc(pasteboardService, signal);
  try {
    const original = await clipboard(service, signal);
    if (!restorable(original.items))
      throw new PageActionPreconditionError('The iPhone pasteboard contains data that cannot safely be restored. Copy plain text on the iPhone, then retry.');
    const temporary = [{ types: [textType], data: { [textType]: { data: bytes } } }];
    let staged: Awaited<ReturnType<typeof clipboard>> | undefined;
    try {
      await setClipboard(service, temporary, signal);
      staged = await clipboard(service, signal);
      if (!matches(staged.items, bytes)) throw new PageActionPreconditionError('The iPhone pasteboard changed before typing.');
      await paste();
    } finally {
      // Only restore the clipboard if it still contains the data we wrote.
      const cleanup = AbortSignal.timeout(2000);
      const restore = await services.xpc(pasteboardService, cleanup);
      try {
        const current = await clipboard(restore, cleanup);
        if ((!staged || (matches(staged.items, bytes) && current.count === staged.count)) && matches(current.items, bytes))
          await setClipboard(restore, original.items, cleanup);
      } finally { restore.close(); }
    }
  } finally { service.close(); }
}
