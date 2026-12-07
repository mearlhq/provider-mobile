import { expect, it, vi } from 'vitest';
import { pasteViaClipboard } from '../ios/clipboard.js';
import { NativeTouch } from '../ios/core-device.js';
import { binaryPlist, parsePlist, PlistUid } from '../ios/plist.js';
import { StreamBuffer } from '../ios/usb.js';
import { xpcRecord, type DeviceServices, type Xpc, type XpcRecord } from '../ios/xpc.js';

it('round-trips signed and unsigned 64-bit plist values with Unicode and keyed archiver references', () => {
  const plist = { values: [-1, -(1n << 63n), (1n << 63n) - 1n, 1n << 63n, (1n << 64n) - 1n],
    title: '雾蓝测 🧪', uid: new PlistUid(1024), data: Buffer.from([0, 0x80, 0xff]) };
  expect(parsePlist(binaryPlist(plist))).toEqual(plist);
});

it('preserves fragmented iOS service bytes across an aborted read', async () => {
  const stream = new StreamBuffer();
  const abort = new AbortController();
  stream.push(Buffer.from('12'));
  const read = stream.read(7, abort.signal);
  const aborted = expect(read).rejects.toMatchObject({ name: 'AbortError' });
  abort.abort();
  await aborted;
  const retried = stream.read(4);
  stream.push(Buffer.from('345'));
  await expect(retried).resolves.toEqual(Buffer.from('1234'));
  stream.end();
  await expect(stream.read(1)).resolves.toEqual(Buffer.from('5'));
  await expect(stream.read(1)).rejects.toThrow('connection closed');
});

it('sends bitmap keyboard reports to the registered service and removes it', async () => {
  const serviceID = 4711n;
  const create = vi.fn(async (input: XpcRecord) => xpcRecord(input.payload).createService ? { serviceID } : {});
  const send = vi.fn(async (_input: XpcRecord) => {});
  const close = vi.fn();
  const media = { request: async () => ({ 'CoreDevice.output': { connection: { streamConfig: { RemoteSSRC: 1n } } } }), close: vi.fn() };
  const touchWire = { request: async () => ({}), close: vi.fn() };
  const keyboardWire = { request: create, send, close };
  const services = {
    xpc: vi.fn().mockResolvedValueOnce(media).mockResolvedValueOnce(touchWire).mockResolvedValueOnce(keyboardWire),
    tunnel: { local: 'fd00::1', remote: 'fd00::2', receiveUdp: () => ({ port: 10000, firstPacket: async () => {}, close: vi.fn() }) },
  } as unknown as DeviceServices;
  const signal = new AbortController().signal;
  const touch = await NativeTouch.open(services, signal);
  try {
    const keyboard = await touch.keyboard(signal);
    try { await keyboard.commandV(); }
    finally { await keyboard.close(); }
    expect(create).toHaveBeenNthCalledWith(2, expect.objectContaining({ payload: { createService: { _0: expect.objectContaining({
      _CoreDevice_codablePropertyStorage: expect.objectContaining({
        ReportDescriptor: { data: expect.objectContaining({ length: 56 }) },
      }),
    }) } } }), signal);
    const payloads = send.mock.calls.map(([input]) => xpcRecord(input.payload));
    const reports = payloads.slice(0, 3).map(payload => xpcRecord(payload.send));
    expect(reports.map(report => report._1)).toEqual([serviceID, serviceID, serviceID]);
    expect(reports.map(report => {
      const bytes = report._0 as Buffer;
      return [bytes.length, bytes[0], bytes[1 + (0x19 >> 3)], bytes[1 + (0xe3 >> 3)]];
    })).toEqual([[39, 1, 0, 8], [39, 1, 2, 8], [39, 1, 0, 0]]);
    expect(payloads[3]).toEqual({ removeService: { _0: serviceID } });
    expect(close).toHaveBeenCalledOnce();
  } finally { await touch.close(); }
});

const textType = 'public.utf8-plain-text';
const textItem = (text: string) => ({ types: [textType], data: { [textType]: { data: Buffer.from(text) } } });

function clipboardFixture(initial: Xpc[]) {
  let items = initial;
  let changeCount = 0n;
  const copy = (updated: Xpc[]) => { items = updated; changeCount++; };
  const request = vi.fn(async (input: XpcRecord) => {
    if (input.command === 'PULL') return { command: 'PULL_REPLY', pasteboard: { items, metadata: { changeCount } } };
    if (input.command !== 'SET' || !Array.isArray(input.items)) throw new Error('Unexpected pasteboard request');
    copy(input.items);
    return { command: 'SET_REPLY' };
  });
  const close = vi.fn();
  const services = { xpc: async () => ({ request, close }) } as unknown as DeviceServices;
  return { services, copy, request, close, items: () => items };
}

it('restores the original iPhone clipboard when the paste callback fails', async () => {
  const original = [textItem('fixture')];
  const { services, items, close } = clipboardFixture(original);
  await expect(pasteViaClipboard(services, '雾蓝测', new AbortController().signal, async () => {
    expect(items()).toEqual([textItem('雾蓝测')]);
    throw new Error('Input was interrupted');
  })).rejects.toThrow('Input was interrupted');
  expect(items()).toEqual(original);
  expect(close).toHaveBeenCalledTimes(2);
});

it('preserves a newer clipboard copy even when its text equals the staged text', async () => {
  const { services, copy, items, request } = clipboardFixture([textItem('fixture')]);
  await pasteViaClipboard(services, '雾蓝测', new AbortController().signal, async () => copy([textItem('雾蓝测')]));
  expect(items()).toEqual([textItem('雾蓝测')]);
  expect(request.mock.calls.filter(([input]) => input.command === 'SET')).toHaveLength(1);
});

it('refuses to replace an iPhone clipboard item that is only available by reference', async () => {
  const original = [{ types: [textType], data: { [textType]: { promised: {} } } }];
  const { services, items, request } = clipboardFixture(original);
  const paste = vi.fn(async () => {});
  await expect(pasteViaClipboard(services, '雾蓝测', new AbortController().signal, paste)).rejects.toThrow('cannot safely be restored');
  expect(paste).not.toHaveBeenCalled();
  expect(request).toHaveBeenCalledOnce();
  expect(items()).toEqual(original);
});
