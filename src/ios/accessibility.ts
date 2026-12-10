import { binaryPlist, parsePlist, PlistUid, record, type Plist } from './plist.js';
import type { DeviceServices } from './xpc.js';
import type { ByteStream } from './usb.js';

const serviceName = 'com.apple.accessibility.axAuditDaemon.remoteAXService';
const dtxMagic = 0x1f3d5b79;
const maxMessage = 16 * 1024 * 1024;

function archive(value: Plist) {
  return binaryPlist({ $archiver: 'NSKeyedArchiver', $version: 100000,
    $top: { root: new PlistUid(1) }, $objects: ['$null', value] });
}

function unarchive(bytes: Buffer): Plist {
  const root = record(parsePlist(bytes));
  const objects = root.$objects;
  if (root.$archiver !== 'NSKeyedArchiver' || !Array.isArray(objects)) throw new Error('Invalid iOS accessibility archive.');
  const table: Plist[] = objects;
  const cache = new Map<number, Plist>();
  const resolving = new Set<number>();
  let budget = 600_000;
  function resolve(value: Plist, depth: number): Plist {
    if (--budget < 0 || depth > 128) throw new Error('iOS accessibility archive exceeds its bounds.');
    if (value instanceof PlistUid) {
      const index = value.index;
      if (!index || resolving.has(index)) return null;
      if (cache.has(index)) return cache.get(index)!;
      if (index >= table.length) throw new Error('Invalid iOS accessibility object reference.');
      resolving.add(index);
      const item = resolve(table[index], depth + 1);
      resolving.delete(index);
      cache.set(index, item);
      return item;
    }
    if (Array.isArray(value)) return value.map(item => resolve(item, depth + 1));
    if (!value || typeof value !== 'object' || Buffer.isBuffer(value) || value instanceof Date) return value;
    const cls = value.$class instanceof PlistUid ? dictionary(table[value.$class.index])?.$classname : undefined;
    const child = (value: Plist | undefined) => resolve(value ?? null, depth + 1);
    switch (cls) {
      case 'NSArray': case 'NSMutableArray': case 'NSSet': case 'NSMutableSet':
      case 'NSOrderedSet': case 'NSMutableOrderedSet': return child(value['NS.objects']);
      case 'NSDictionary': case 'NSMutableDictionary': {
        const keys = child(value['NS.keys']);
        const values = child(value['NS.objects']);
        if (!Array.isArray(keys) || !Array.isArray(values)) return {};
        return Object.fromEntries(keys.flatMap((key, index) =>
          typeof key === 'string' || typeof key === 'number' || typeof key === 'bigint' ? [[String(key), values[index] ?? null]] : []));
      }
      case 'NSData': case 'NSMutableData': return child(value['NS.data']);
      case 'NSString': case 'NSMutableString': {
        const string = child(value['NS.string']);
        const bytes = child(value['NS.bytes']);
        return typeof string === 'string' ? string : Buffer.isBuffer(bytes) ? bytes.toString() : '';
      }
      default: return Object.fromEntries(Object.entries(value).filter(([key]) => key !== '$class')
        .map(([key, childValue]) => [key, child(childValue)]));
    }
  }
  return resolve(record(root.$top).root, 0);
}

function dictionary(value: Plist | undefined) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Buffer.isBuffer(value)
      || value instanceof Date || value instanceof PlistUid) return undefined;
  return value;
}

function dtxMessage(id: number, selector?: string, argument?: Plist, conversation = 0, channel = 0) {
  const auxiliary = argument === undefined ? undefined : archive(argument);
  const selectorBytes = selector === undefined ? Buffer.alloc(0) : archive(selector);
  const auxSize = auxiliary ? 28 + auxiliary.length : 0;
  const header = Buffer.alloc(48 + (auxiliary ? 28 : 0));
  header.writeUInt32LE(dtxMagic);
  header.writeUInt32LE(32, 4);
  header.writeUInt16LE(1, 10);
  header.writeUInt32LE(16 + auxSize + selectorBytes.length, 12);
  header.writeUInt32LE(id, 16);
  header.writeUInt32LE(conversation, 20);
  header.writeInt32LE(channel, 24);
  header[32] = selector === undefined ? 0 : 2;
  header.writeUInt32LE(auxSize, 36);
  header.writeUInt32LE(auxSize + selectorBytes.length, 40);
  if (auxiliary) {
    header.writeUInt32LE(0x1f0, 48);
    header.writeUInt32LE(12 + auxiliary.length, 56);
    header.writeUInt32LE(10, 64);
    header.writeUInt32LE(2, 68);
    header.writeUInt32LE(auxiliary.length, 72);
  }
  return Buffer.concat([header, ...(auxiliary ? [auxiliary] : []), selectorBytes]);
}

export class IosAccessibilityUnavailableError extends Error {
  constructor(message = 'The foreground iOS view returned an empty accessibility tree. Use page_screenshot and point coordinates to interact with custom overlays or popups.') {
    super(message);
    this.name = 'IosAccessibilityUnavailableError';
  }
}

type Fragments = { count: number; length: number; bytes: number; next: number; parts: Buffer[] };

class AccessibilityConnection {
  private messageId = 1;
  private readonly messages = new Map<number, Fragments>();
  sawEmptyDump = false;

  constructor(private readonly stream: ByteStream) {}

  async read(signal: AbortSignal): Promise<AxScreen> {
    await this.stream.write(dtxMessage(this.messageId++, 'clientNeedsAccessibility:', true));
    let emptyDumps = 0;
    while (true) {
      const header = await this.stream.read(32, signal);
      const size = header.readUInt32LE(4);
      const part = header.readUInt16LE(8);
      const count = header.readUInt16LE(10);
      const length = header.readUInt32LE(12);
      const id = header.readUInt32LE(16);
      if (header.readUInt32LE() !== dtxMagic || size < 32 || size > 256 || !count || part >= count || length > maxMessage)
        throw new Error('Invalid iOS accessibility message header.');
      if (size > 32) await this.stream.read(size - 32, signal);
      if (!part && count > 1) {
        if (this.messages.size >= 8 || this.messages.has(id)) throw new Error('Too many iOS accessibility fragments.');
        this.messages.set(id, { count, length, bytes: 0, next: 1, parts: [] });
        continue;
      }
      let body = await this.stream.read(length, signal);
      if (count > 1) {
        const transfer = this.messages.get(id);
        if (!transfer || transfer.next !== part || transfer.count !== count || transfer.bytes + body.length > transfer.length)
          throw new Error('Invalid iOS accessibility fragment.');
        transfer.parts.push(body);
        transfer.bytes += body.length;
        transfer.next++;
        if (part + 1 < count) continue;
        this.messages.delete(id);
        if (transfer.bytes !== transfer.length) throw new Error('Incomplete iOS accessibility message.');
        body = Buffer.concat(transfer.parts);
      }
      if (header.readUInt32LE(28) & 1)
        await this.stream.write(dtxMessage(id, undefined, undefined, header.readUInt32LE(20) + 1, header.readInt32LE(24)));
      if (body.length < 16 || body[0] !== 2) continue;
      const auxSize = body.readUInt32LE(4);
      if (auxSize < 28 || 16 + auxSize >= body.length) continue;
      const selector = unarchive(body.subarray(16 + auxSize));
      if (selector !== 'processDataFromRemoteDevice:') continue;
      const payloadSize = body.readUInt32LE(40);
      if (payloadSize > auxSize - 28) throw new Error('Invalid iOS accessibility payload.');
      const parsed = parseScreen(body.subarray(44, 44 + payloadSize));
      if (parsed === 'empty') {
        this.sawEmptyDump = true;
        if (++emptyDumps >= 3) throw new IosAccessibilityUnavailableError();
        continue;
      }
      if (parsed) return parsed;
    }
  }

  close() { this.stream.close(); }
}

export interface Rect { x: number; y: number; width: number; height: number }

export interface AxNode {
  id: string;
  identifier?: string;
  pid: number;
  label: string;
  role: string;
  value?: string;
  rect?: Rect;
  disabled: boolean;
  focused?: boolean;
  parent?: string;
}

export interface AxScreen {
  width: number;
  height: number;
  apps: AxNode[];
  nodes: AxNode[];
}

function geometry(value: Plist | undefined): Rect | undefined {
  const coordinates = dictionary(value)?.['NS.rectval'];
  if (typeof coordinates !== 'string') return undefined;
  const parts = coordinates.match(/[-+]?(?:\d*\.\d+|\d+)(?:e[-+]?\d+)?/gi)?.map(Number);
  if (!parts || parts.length !== 4 || parts.some(n => !Number.isFinite(n))) return undefined;
  const [x, y, width, height] = parts;
  return width > 0 && height > 0 ? { x, y, width, height } : undefined;
}

function objectId(value: Plist | undefined) {
  const subject = dictionary(value);
  const pid = subject?.pid;
  const id = subject?.objectID;
  return typeof pid === 'number' && (typeof id === 'number' || typeof id === 'bigint') ? `${pid}:${id}` : undefined;
}

function text(value: Plist | undefined) {
  if (typeof value === 'string') return value;
  const attributed = dictionary(value)?.NSString;
  return typeof attributed === 'string' ? attributed : undefined;
}

function roleName(role: Plist, traits: bigint, app: boolean, label: string) {
  const has = (bit: number) => Boolean(traits & (1n << BigInt(bit)));
  if (app || role === 1) return 'application';
  if (has(24)) return 'textbox';
  if (has(10)) return 'searchbox';
  if (has(18)) return 'textbox';
  if (role === 3 || has(53)) return 'switch';
  if (has(28)) return 'tab';
  if (has(1)) return 'link';
  if (role === 2 || has(0) || has(5)) return 'button';
  if (has(16)) return 'heading';
  if (has(2)) return 'img';
  return label ? 'text' : 'generic';
}

function parseScreen(bytes: Buffer): AxScreen | 'empty' | undefined {
  let root: Plist = unarchive(bytes);
  for (let depth = 0; depth < 4 && Buffer.isBuffer(root); depth++) root = unarchive(root);
  const data = dictionary(dictionary(root)?.resultData);
  const list = data?.treeDump;
  if (Array.isArray(list) && list.length === 0 && data?.treeDumpType === undefined) return 'empty';
  if (!Array.isArray(list) || data?.treeDumpType !== 'AXPTreeDumpTypeInitialDump') return undefined;
  const roots = new Set<string>();
  const raw = new Map<string, Record<string, Plist>>();
  for (const item of list) {
    const entry = dictionary(item);
    const value = entry?.resultData;
    if (entry?.associatedRequestType === 4) {
      const id = objectId(value);
      if (id) roots.add(id);
    } else if (entry?.associatedRequestType === 5) {
      const id = objectId(entry.associatedTranslationObject);
      const attributes = dictionary(value);
      if (id && attributes) raw.set(id, attributes);
    }
  }
  if (!roots.size || !raw.size) return undefined;
  const nodes: AxNode[] = [];
  const apps: AxNode[] = [];
  const seen = new Set<string>();
  function build(id: string, parent: string | undefined, depth: number) {
    const meta = raw.get(id);
    if (!meta || seen.has(id) || depth > 96) return;
    seen.add(id);
    const label = text(meta[3]) ?? text(meta[33]) ?? '';
    const traits = typeof meta[77] === 'number' || typeof meta[77] === 'bigint' ? BigInt(meta[77]) : 0n;
    const app = roots.has(id);
    const node: AxNode = { id, pid: Number(id.split(':', 1)[0]), label, role: roleName(meta[45], traits, app, label),
      rect: geometry(meta[21]), value: traits & (1n << 24n) ? undefined : text(meta[53]),
      disabled: Boolean(traits & (1n << 8n)), focused: Boolean(traits & (1n << 21n)), parent };
    if (app) apps.push(node);
    nodes.push(node);
    const children = Array.isArray(meta[9]) && meta[9].length ? meta[9] : Array.isArray(meta[8]) ? meta[8] : [];
    for (const child of children) {
      const key = objectId(child);
      if (key) build(key, id, depth + 1);
    }
  }
  for (const id of roots) build(id, undefined, 0);
  for (const id of raw.keys()) build(id, undefined, 0);
  const width = Math.max(0, ...apps.map(app => app.rect ? app.rect.x + app.rect.width : 0));
  const height = Math.max(0, ...apps.map(app => app.rect ? app.rect.y + app.rect.height : 0));
  if (!width || !height) return undefined;
  return { width, height, apps, nodes };
}

export class IosAccessibility {
  private connection?: AccessibilityConnection;

  constructor(private readonly services: DeviceServices) {}

  async snapshot(signal: AbortSignal) {
    let sawEmptyDump = false;
    for (let attempt = 0; ; attempt++) {
      const request = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
      let connection: AccessibilityConnection | undefined;
      try {
        this.connection ??= new AccessibilityConnection(await this.services.connect(serviceName, request));
        connection = this.connection;
        return await connection.read(request);
      } catch (error) {
        if (connection?.sawEmptyDump || error instanceof IosAccessibilityUnavailableError) sawEmptyDump = true;
        this.close();
        const retryable = error instanceof Error && (
          error.name === 'TimeoutError'
          || error.message === 'The iPhone reset its TCP service.'
          || error instanceof IosAccessibilityUnavailableError
        );
        if (attempt || signal.aborted || !retryable) {
          if (sawEmptyDump && !signal.aborted) throw new IosAccessibilityUnavailableError();
          throw error;
        }
      }
    }
  }

  close() { this.connection?.close(); this.connection = undefined; }
}
