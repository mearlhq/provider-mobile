import { describe, expect, it, vi } from 'vitest';
import { discoverPhones, parseAdbDevices } from '../devices.js';
import { listMuxDevices } from '../ios/usb.js';
import { discoverSimulators } from '../ios/simulator.js';

vi.mock('../ios/usb.js', () => ({ listMuxDevices: vi.fn() }));
vi.mock('../ios/simulator.js', () => ({ discoverSimulators: vi.fn(async () => []) }));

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
    vi.mocked(listMuxDevices).mockResolvedValueOnce([
      { id: 'abcd-01', connection: 'wifi', number: 2 },
      { id: 'abcd-01', connection: 'usb', number: 3 },
      { id: 'abcd-02', connection: 'wifi', number: 4 },
    ]);
    expect((await discoverPhones('ios')).devices).toMatchObject([
      { id: 'abcd-01', connection: 'usb' },
      { id: 'abcd-02', connection: 'wifi' },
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
    vi.mocked(listMuxDevices).mockRejectedValueOnce(new Error('usbmuxd is unavailable'));
    await expect(discoverPhones('ios')).resolves.toMatchObject({
      problem: { code: 'DISCOVERY_FAILED' },
    });
  });

  it('discovers a booted simulator when the physical-device service is unavailable', async () => {
    const simulator = { id: 'A1B2C3D4-E5F6-0000-0000-123456789ABC', name: 'iPhone Simulator',
      connection: 'simulator', status: 'ready' } as const;
    vi.mocked(listMuxDevices).mockRejectedValueOnce(new Error('usbmuxd is unavailable'));
    vi.mocked(discoverSimulators).mockResolvedValueOnce([simulator]);
    await expect(discoverPhones('ios')).resolves.toEqual({ platform: 'ios', devices: [simulator] });
  });
});
