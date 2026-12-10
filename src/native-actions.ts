import { setTimeout as delay } from 'node:timers/promises';
import { deflateSync, inflateSync } from 'node:zlib';
import { PageActionPreconditionError } from '@mearl/browser-core';

const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');
const PRESERVED_PNG_CHUNKS = new Set(['iCCP', 'cICP', 'sRGB', 'gAMA', 'pHYs']);
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

function pngCrc32(bytes: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const out = Buffer.allocUnsafe(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(pngCrc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/**
 * Downconvert 16-bit-per-channel RGB/RGBA PNGs (such as iPhone CoreDevice
 * Display P3 captures) to 8-bit PNGs while preserving color profile chunks
 * (iCCP/cICP/sRGB). Also strips an all-opaque alpha channel to RGB.
 * Returns the original buffer untouched for non-16-bit or unsupported PNGs.
 */
export function normalizePngTo8Bit(bytes: Buffer): Buffer {
  if (bytes.length < 33 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return bytes;
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  const bitDepth = bytes[24];
  const colorType = bytes[25];
  const compression = bytes[26];
  const filterMethod = bytes[27];
  const interlace = bytes[28];
  if (
    bitDepth !== 16
    || (colorType !== 2 && colorType !== 6)
    || compression !== 0
    || filterMethod !== 0
    || interlace !== 0
    || width <= 0
    || height <= 0
    || width > 16_384
    || height > 16_384
    || width * height > 32_000_000
  ) {
    return bytes;
  }

  try {
    const idatParts: Buffer[] = [];
    const preserved: Buffer[] = [];
    let offset = 8;
    while (offset + 12 <= bytes.length) {
      const len = bytes.readUInt32BE(offset);
      const next = offset + 12 + len;
      if (next > bytes.length) return bytes;
      const type = bytes.subarray(offset + 4, offset + 8).toString('ascii');
      if (type === 'IDAT') {
        idatParts.push(bytes.subarray(offset + 8, offset + 8 + len));
      } else if (PRESERVED_PNG_CHUNKS.has(type)) {
        preserved.push(bytes.subarray(offset, next));
      } else if (type === 'IEND') {
        break;
      }
      offset = next;
    }
    if (!idatParts.length) return bytes;

    const channels = colorType === 6 ? 4 : 3;
    const bpp16 = channels * 2;
    const stride16 = width * bpp16;
    const expectedRawLength = height * (1 + stride16);
    const raw = inflateSync(Buffer.concat(idatParts));
    if (raw.length < expectedRawLength) return bytes;

    const prev16 = new Uint8Array(stride16);
    const curr16 = new Uint8Array(stride16);
    const pixels8 = new Uint8Array(width * height * channels);
    let srcPos = 0;
    let allOpaque = colorType === 6;

    for (let y = 0; y < height; y++) {
      const filter = raw[srcPos++];
      if (filter > 4) return bytes;
      for (let x = 0; x < stride16; x++) {
        const v = raw[srcPos++];
        const a = x >= bpp16 ? curr16[x - bpp16] : 0;
        const b = prev16[x];
        const c = x >= bpp16 ? prev16[x - bpp16] : 0;
        let recon: number;
        if (filter === 0) recon = v;
        else if (filter === 1) recon = (v + a) & 0xff;
        else if (filter === 2) recon = (v + b) & 0xff;
        else if (filter === 3) recon = (v + ((a + b) >> 1)) & 0xff;
        else recon = (v + paethPredictor(a, b, c)) & 0xff;
        curr16[x] = recon;
      }
      const rowBase = y * width * channels;
      const samples = width * channels;
      for (let i = 0; i < samples; i++) {
        const hi = curr16[i * 2];
        const lo = curr16[i * 2 + 1];
        const v8 = (hi * 255 + lo + 128) >> 8;
        pixels8[rowBase + i] = v8;
        if (allOpaque && (i & 3) === 3 && v8 !== 255) allOpaque = false;
      }
      prev16.set(curr16);
    }

    const outChannels = allOpaque ? 3 : channels;
    const outColorType = allOpaque ? 2 : colorType;
    const stride8 = width * outChannels;
    const outRaw = Buffer.allocUnsafe(height * (1 + stride8));
    let dstPos = 0;

    for (let y = 0; y < height; y++) {
      outRaw[dstPos++] = 1; // Sub filter
      const rowBase = y * width * channels;
      if (allOpaque) {
        let pR = 0;
        let pG = 0;
        let pB = 0;
        for (let x = 0; x < width; x++) {
          const idx = rowBase + x * 4;
          const r = pixels8[idx];
          const g = pixels8[idx + 1];
          const b = pixels8[idx + 2];
          outRaw[dstPos++] = (r - pR) & 0xff;
          outRaw[dstPos++] = (g - pG) & 0xff;
          outRaw[dstPos++] = (b - pB) & 0xff;
          pR = r;
          pG = g;
          pB = b;
        }
      } else {
        for (let x = 0; x < stride8; x++) {
          const cur = pixels8[rowBase + x];
          const left = x >= outChannels ? pixels8[rowBase + x - outChannels] : 0;
          outRaw[dstPos++] = (cur - left) & 0xff;
        }
      }
    }

    const ihdr = Buffer.from(bytes.subarray(16, 29));
    ihdr[8] = 8;
    ihdr[9] = outColorType;
    const compressed = deflateSync(outRaw, { level: 6 });
    const converted = Buffer.concat([
      PNG_SIGNATURE,
      pngChunk('IHDR', ihdr),
      ...preserved,
      pngChunk('IDAT', compressed),
      pngChunk('IEND', Buffer.alloc(0)),
    ]);
    return converted.length < bytes.length ? converted : bytes;
  } catch {
    return bytes;
  }
}

export function nativeNumber(value: unknown, name: string, fallback: number, limit: number) {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > limit)
    throw new PageActionPreconditionError(`${name} must be an integer between 1 and ${limit}.`);
  return value;
}

interface WaitNode {
  text: string[];
  visible: boolean;
  referenced: boolean;
}

export async function waitForNative(
  data: Record<string, unknown>, signal: AbortSignal, read: (selector?: string) => Promise<WaitNode[]>,
) {
  if (data.time !== undefined) {
    if (data.selector !== undefined || data.text !== undefined || data.state !== undefined)
      throw new PageActionPreconditionError('A timed wait cannot include a control filter.');
    await delay(nativeNumber(data.time, 'time', 1, 60_000), undefined, { signal });
    return { waited: true };
  }
  const { selector, text, exact } = data;
  const state = data.state ?? 'visible';
  if ((selector !== undefined && (typeof selector !== 'string' || !/^@e\d+$/.test(selector))) ||
      (text !== undefined && (typeof text !== 'string' || !text)) ||
      (selector === undefined && text === undefined) || !['attached', 'detached', 'visible', 'hidden'].includes(String(state)))
    throw new PageActionPreconditionError('Use a current @eN or text with a supported wait state.');
  const started = Date.now();
  const timeout = nativeNumber(data.timeout, 'timeout', 5000, 300_000);
  const interval = nativeNumber(data.interval, 'interval', 250, 10_000);
  const match = text === undefined ? () => true :
    (value: string) => exact === true ? value === text : value.toLowerCase().includes(String(text).toLowerCase());
  while (Date.now() - started < timeout) {
    signal.throwIfAborted();
    const nodes = await read(selector);
    const found = nodes.some(node => (selector === undefined || node.referenced) && node.text.some(match) &&
      (state === 'attached' || state === 'detached' || node.visible));
    if (found !== (state === 'hidden' || state === 'detached')) return { waited: true };
    await delay(Math.max(0, Math.min(interval, timeout - (Date.now() - started))), undefined, { signal });
  }
  throw new PageActionPreconditionError('Timed out waiting for the native control.');
}

export function nativePng(bytes: Buffer, title: string) {
  if (bytes.length < 24 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE))
    throw new Error('The device did not return a valid PNG screenshot.');
  const normalized = normalizePngTo8Bit(bytes);
  return { meta: { format: 'png', width: normalized.readUInt32BE(16), height: normalized.readUInt32BE(20), size: normalized.length, title },
    data: normalized.toString('base64') };
}
