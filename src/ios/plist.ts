export class PlistUid {
  constructor(readonly index: number) {}
}

export type Plist = boolean | number | bigint | string | Buffer | Date | PlistUid | null | Plist[] | { [key: string]: Plist };
export type PlistRecord = { [key: string]: Plist };

export function record(value: unknown): PlistRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Buffer.isBuffer(value)
      || value instanceof Date || value instanceof PlistUid) throw new Error('Expected an iOS property dictionary.');
  return value as PlistRecord;
}

const xmlEntities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
function xmlText(s: string) {
  return s.replace(/[&<>"']/g, c => Object.keys(xmlEntities).find(key => xmlEntities[key] === c)!.replace(/^/, '&') + ';');
}

export function xmlPlist(value: Plist): Buffer {
  function encode(v: Plist): string {
    if (typeof v === 'string') return `<string>${xmlText(v)}</string>`;
    if (typeof v === 'boolean') return v ? '<true/>' : '<false/>';
    if (typeof v === 'bigint' || typeof v === 'number') {
      const tag = typeof v === 'bigint' || Number.isInteger(v) ? 'integer' : 'real';
      return `<${tag}>${v}</${tag}>`;
    }
    if (Buffer.isBuffer(v)) return `<data>${v.toString('base64')}</data>`;
    if (v instanceof Date) return `<date>${v.toISOString()}</date>`;
    if (Array.isArray(v)) return `<array>${v.map(encode).join('')}</array>`;
    return `<dict>${Object.entries(record(v)).map(([key, item]) => `<key>${xmlText(key)}</key>${encode(item)}`).join('')}</dict>`;
  }
  return Buffer.from(`<?xml version="1.0" encoding="UTF-8"?><plist version="1.0">${encode(value)}</plist>`);
}

function smallInteger(value: bigint): number | bigint {
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : value;
}

function readXml(bytes: Buffer): Plist {
  const xml = bytes.toString();
  const tokens = xml.match(/<!--[\s\S]*?-->|<[^>]+>|[^<]+/g) ?? [];
  let index = 0;
  const skip = () => {
    while (index < tokens.length && (!tokens[index].trim() || /^<[?!]/.test(tokens[index]))) index++;
  };
  const close = (name: string) => {
    skip();
    if (tokens[index++] !== `</${name}>`) throw new Error('Malformed XML iOS property list.');
  };
  const content = (name: string) => {
    const value = tokens[index] === `</${name}>` ? '' : tokens[index++];
    close(name);
    return value.replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, key: string) =>
      key.startsWith('#') ? String.fromCodePoint(key[1] === 'x' ? Number.parseInt(key.slice(2), 16) : Number(key.slice(1))) : xmlEntities[key]);
  };
  function read(depth: number): Plist {
    if (depth > 128) throw new Error('iOS property list is too deeply nested.');
    skip();
    const tag = tokens[index++];
    const match = /^<([a-z]+)(?:\s+[^<>]*?)?(\/?)>$/.exec(tag ?? '');
    if (!match) throw new Error('Malformed XML iOS property list.');
    const [, name] = match;
    const empty = tag.endsWith('/>');
    switch (name) {
      case 'true': return true;
      case 'false': return false;
      case 'plist': {
        const value = read(depth + 1);
        close(name);
        return value;
      }
      case 'dict': {
        const values: [string, Plist][] = [];
        while (!empty) {
          skip();
          if (tokens[index] === '</dict>') { index++; break; }
          if (tokens[index++] !== '<key>') throw new Error('Malformed iOS dictionary key.');
          const key = content('key');
          values.push([key, read(depth + 1)]);
        }
        return Object.fromEntries(values);
      }
      case 'array': {
        const values: Plist[] = [];
        while (!empty) {
          skip();
          if (tokens[index] === '</array>') { index++; break; }
          values.push(read(depth + 1));
        }
        return values;
      }
      case 'data': return Buffer.from(empty ? '' : content(name), 'base64');
      case 'string': return empty ? '' : content(name);
      case 'integer': return smallInteger(BigInt(content(name).trim()));
      case 'real': return Number(content(name));
      case 'date': return new Date(content(name));
      default: throw new Error(`Unsupported XML iOS property type ${name}.`);
    }
  }
  return read(0);
}

function unsigned(data: Buffer, start: number, length: number): bigint {
  if (length < 1 || length > 16 || start < 0 || start + length > data.length)
    throw new Error('Invalid binary iOS property integer.');
  let result = 0n;
  for (let index = start; index < start + length; index++) result = (result << 8n) | BigInt(data[index]);
  return result;
}

function numeric(value: bigint, limit = Number.MAX_SAFE_INTEGER) {
  if (value < 0 || value > limit) throw new Error('Binary iOS property length or reference exceeds its bounds.');
  return Number(value);
}

function readBinary(data: Buffer): Plist {
  if (data.length < 40) throw new Error('Truncated binary iOS property list.');
  const trailer = data.length - 32;
  const offsetsSize = data[trailer + 6];
  const refsSize = data[trailer + 7];
  const count = numeric(unsigned(data, trailer + 8, 8), 250_000);
  const top = numeric(unsigned(data, trailer + 16, 8), count - 1);
  const table = numeric(unsigned(data, trailer + 24, 8), trailer);
  if (!offsetsSize || !refsSize || table < 8 || table + count * offsetsSize > trailer)
    throw new Error('Malformed binary iOS property offsets.');
  const cache = new Map<number, Plist>();
  const visiting = new Set<number>();
  const bounded = (pos: number, length: number) => {
    if (pos < 8 || length < 0 || pos + length > table) throw new Error('Truncated binary iOS property list.');
    return data.subarray(pos, pos + length);
  };
  function object(index: number, depth: number): Plist {
    if (cache.has(index)) return cache.get(index)!;
    if (depth > 128 || visiting.has(index)) throw new Error('Invalid binary iOS property graph.');
    visiting.add(index);
    let pos = numeric(unsigned(data, table + index * offsetsSize, offsetsSize), table - 1);
    const marker = bounded(pos++, 1)[0];
    const type = marker >> 4;
    let size = marker & 15;
    if (size === 15 && [4, 5, 6, 7, 10, 13].includes(type)) {
      const lengthMarker = bounded(pos++, 1)[0];
      if ((lengthMarker >> 4) !== 1) throw new Error('Malformed binary iOS property length.');
      const width = 2 ** (lengthMarker & 15);
      bounded(pos, width);
      size = numeric(unsigned(data, pos, width), table);
      pos += width;
    }
    let value: Plist;
    const reference = (p: number) => {
      bounded(p, refsSize);
      return object(numeric(unsigned(data, p, refsSize), count - 1), depth + 1);
    };
    switch (type) {
      case 0:
        if (![0, 8, 9].includes(size)) throw new Error('Unsupported simple iOS property value.');
        value = size ? size === 9 : null;
        break;
      case 1: {
        const width = 2 ** size;
        bounded(pos, width);
        const n = unsigned(data, pos, width);
        value = smallInteger(width >= 8 ? BigInt.asIntN(width * 8, n) : n);
        break;
      }
      case 2:
        if (size !== 2 && size !== 3) throw new Error('Invalid binary iOS property float.');
        value = size === 2 ? bounded(pos, 4).readFloatBE() : bounded(pos, 8).readDoubleBE();
        break;
      case 3: value = new Date((bounded(pos, 8).readDoubleBE() + 978307200) * 1000); break;
      case 4: value = bounded(pos, size); break;
      case 5: value = bounded(pos, size).toString('ascii'); break;
      case 6: value = Buffer.from(bounded(pos, size * 2)).swap16().toString('utf16le'); break;
      case 7: value = bounded(pos, size).toString('utf8'); break;
      case 8:
        bounded(pos, size + 1);
        value = new PlistUid(numeric(unsigned(data, pos, size + 1), 250_000));
        break;
      case 10:
        bounded(pos, refsSize * size);
        value = Array.from({ length: size }, (_, i) => reference(pos + i * refsSize));
        break;
      case 13: {
        bounded(pos, refsSize * size * 2);
        const entries: [string, Plist][] = [];
        for (let i = 0; i < size; i++) {
          const key = reference(pos + i * refsSize);
          if (typeof key !== 'string') throw new Error('Invalid binary iOS property key.');
          entries.push([key, reference(pos + (i + size) * refsSize)]);
        }
        value = Object.fromEntries(entries);
        break;
      }
      default: throw new Error(`Unsupported binary iOS property type ${type}.`);
    }
    visiting.delete(index);
    cache.set(index, value);
    return value;
  }
  return object(top, 0);
}

export function parsePlist(bytes: Buffer): Plist {
  return bytes.subarray(0, 8).equals(Buffer.from('bplist00')) ? readBinary(bytes) : readXml(bytes);
}

function packed(value: number | bigint, width: number) {
  const buffer = Buffer.alloc(width);
  let n = BigInt.asUintN(width * 8, BigInt(value));
  for (let i = width - 1; i >= 0; i--) {
    buffer[i] = Number(n & 255n);
    n >>= 8n;
  }
  return buffer;
}
function widthOf(n: number | bigint) {
  if (n < 0) return 8;
  return n < 256 ? 1 : n < 65_536 ? 2 : n < 2 ** 32 ? 4 : 8;
}
function encodeInteger(n: number | bigint) {
  const width = n >= 1n << 63n ? 16 : widthOf(n);
  return Buffer.concat([Buffer.from([0x10 + Math.log2(width)]), packed(n, width)]);
}

export function binaryPlist(value: Plist) {
  const objects: ((refSize: number) => Buffer)[] = [];
  function lengthPrefix(type: number, length: number) {
    if (length < 15) return Buffer.from([type | length]);
    return Buffer.concat([Buffer.from([type | 15]), encodeInteger(length)]);
  }
  function add(item: Plist): number {
    const index = objects.length;
    objects.push(() => Buffer.alloc(0));
    if (Array.isArray(item)) {
      const refs = item.map(add);
      objects[index] = size => Buffer.concat([lengthPrefix(0xa0, refs.length), ...refs.map(r => packed(r, size))]);
    } else if (item && typeof item === 'object' && !Buffer.isBuffer(item) && !(item instanceof PlistUid) && !(item instanceof Date)) {
      const entries = Object.entries(item);
      const refs = [...entries.map(([key]) => add(key)), ...entries.map(([, val]) => add(val))];
      objects[index] = size => Buffer.concat([lengthPrefix(0xd0, entries.length), ...refs.map(r => packed(r, size))]);
    } else {
      let bytes: Buffer;
      if (item === null || typeof item === 'boolean') bytes = Buffer.from([item === null ? 0 : item ? 9 : 8]);
      else if (item instanceof PlistUid) {
        const width = widthOf(item.index);
        bytes = Buffer.concat([Buffer.from([0x80 | (width - 1)]), packed(item.index, width)]);
      } else if (Buffer.isBuffer(item)) bytes = Buffer.concat([lengthPrefix(0x40, item.length), item]);
      else if (typeof item === 'string') {
        const ascii = /^[\x00-\x7f]*$/.test(item);
        bytes = Buffer.concat([lengthPrefix(ascii ? 0x50 : 0x60, item.length),
          ascii ? Buffer.from(item) : Buffer.from(item, 'utf16le').swap16()]);
      } else if (item instanceof Date || (typeof item === 'number' && !Number.isInteger(item))) {
        bytes = Buffer.alloc(9);
        bytes[0] = item instanceof Date ? 0x33 : 0x23;
        bytes.writeDoubleBE(item instanceof Date ? item.getTime() / 1000 - 978307200 : item, 1);
      } else bytes = encodeInteger(item);
      objects[index] = () => bytes;
    }
    return index;
  }
  const top = add(value);
  const header = Buffer.from('bplist00');
  const refsSize = widthOf(objects.length - 1);
  const offsets: number[] = [];
  let offset = header.length;
  const chunks = objects.map(object => {
    const data = object(refsSize);
    offsets.push(offset);
    offset += data.length;
    return data;
  });
  const offsetSize = widthOf(offset);
  return Buffer.concat([header, ...chunks, ...offsets.map(o => packed(o, offsetSize)),
    Buffer.alloc(6), Buffer.from([offsetSize, refsSize]), packed(objects.length, 8), packed(top, 8), packed(offset, 8)]);
}
