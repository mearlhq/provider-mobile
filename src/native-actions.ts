import { setTimeout as delay } from 'node:timers/promises';
import { PageActionPreconditionError } from '@mearl/browser-core';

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
  if (bytes.length < 24 || bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a')
    throw new Error('The device did not return a valid PNG screenshot.');
  return { meta: { format: 'png', width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20), size: bytes.length, title },
    data: bytes.toString('base64') };
}
