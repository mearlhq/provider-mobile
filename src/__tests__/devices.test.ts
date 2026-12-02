import { describe, expect, it, vi } from 'vitest';
import { discoverPhones, parseAdbDevices } from '../devices.js';

describe('phone discovery', () => {
  it('distinguishes USB, ADB mDNS, TCP and blocked devices', () => {
    expect(
      parseAdbDevices(
        [
          'List of devices attached',
          'a1 device usb:321 model:Pixel_8 transport_id:2',
          '192.0.2.1:5555 device model:Pixel_9 transport_id:3',
          'adb-a2-ZYW._adb-tls-connect._tcp. device model:Pixel_7',
          'a3 unauthorized usb:322',
          'a4 offline usb:323',
        ].join('\n'),
      ),
    ).toEqual([
      { id: 'a1', name: 'Pixel 8', connection: 'usb', status: 'ready' },
      { id: '192.0.2.1:5555', name: 'Pixel 9', connection: 'wifi', status: 'ready' },
      {
        id: 'adb-a2-ZYW._adb-tls-connect._tcp.',
        name: 'Pixel 7',
        connection: 'wifi',
        status: 'ready',
      },
      { id: 'a3', name: 'Android', connection: 'usb', status: 'unauthorized' },
      { id: 'a4', name: 'Android', connection: 'usb', status: 'offline' },
    ]);
  });

  it('lists iPhones without attempting pairing and prefers USB for the same phone', async () => {
    const run = vi.fn(async (_tool: string, args: string[]) =>
      args.includes('--usb') ? '["abcd-01"]' : '["abcd-01","abcd-02"]',
    );
    const result = await discoverPhones('ios', run);
    expect(result.devices).toMatchObject([
      { id: 'abcd-01', connection: 'usb' },
      { id: 'abcd-02', connection: 'wifi' },
    ]);
    expect(run.mock.calls.map(call => call[1])).toEqual([
      ['usbmux', 'list', '--usb', '--simple'],
      ['usbmux', 'list', '--network', '--simple'],
    ]);
  });

  it('separates an empty device list from a missing tool or malformed output', async () => {
    await expect(
      discoverPhones('android', async () => 'List of devices attached\n'),
    ).resolves.toEqual({
      platform: 'android',
      devices: [],
    });
    await expect(
      discoverPhones('android', async () => {
        throw Object.assign(new Error('adb missing'), { code: 'ENOENT' });
      }),
    ).resolves.toMatchObject({
      problem: { code: 'TOOL_MISSING', message: { en: expect.stringContaining('Platform-Tools') } },
    });
    await expect(discoverPhones('ios', async () => 'invalid JSON')).resolves.toMatchObject({
      problem: { code: 'DISCOVERY_FAILED' },
    });
  });
});
