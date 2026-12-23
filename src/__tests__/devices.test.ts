import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatAdbPublicKey, listConfiguredAndroidWifiDevices, parseAndroidWifiSpec, signAdbToken } from '../android-tcp.js';
import { discoverPhones, parseAdbDevices } from '../devices.js';
import { discoverNativePhones } from '../ios/device.js';
import { xmlPlist } from '../ios/plist.js';
import { listConfiguredWifiDevices, listIosDevices, listLocalPairingDeviceIds, listMuxDevices, parseWifiDeviceSpec, readLocalPairingRecord } from '../ios/usb.js';
import { discoverSimulators } from '../ios/simulator.js';

vi.mock('../android-tcp.js', async importOriginal => ({
  ...await importOriginal<typeof import('../android-tcp.js')>(),
  listConfiguredAndroidWifiDevices: vi.fn(async () => []),
}));
vi.mock('../ios/usb.js', async importOriginal => ({
  ...await importOriginal<typeof import('../ios/usb.js')>(),
  listMuxDevices: vi.fn(),
  listConfiguredWifiDevices: vi.fn(async () => []),
  listIosDevices: vi.fn(async () => []),
}));
vi.mock('../ios/simulator.js', () => ({ discoverSimulators: vi.fn(async () => []) }));

describe('phone discovery', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.MEARL_IOS_PAIRING_DIR;
  });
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

  it('merges configured direct-IP iOS Wi-Fi devices and parses IP specs strictly', async () => {
    vi.mocked(listMuxDevices).mockResolvedValueOnce([
      { id: 'abcd-01', connection: 'usb', number: 3 },
    ]);
    vi.mocked(listConfiguredWifiDevices).mockResolvedValueOnce([
      { id: 'abcd-01', connection: 'wifi', host: '192.0.2.10', name: 'Phone A' },
      { id: 'abcd-02', connection: 'wifi', host: '192.0.2.20', name: 'Phone B' },
    ]);
    expect((await discoverPhones('ios')).devices).toEqual([
      { id: 'abcd-01', connection: 'usb', name: 'iPhone / iPad', status: 'ready' },
      { id: 'abcd-02', connection: 'wifi', name: 'Phone B', status: 'ready', host: '192.0.2.20' },
    ]);
    expect(parseWifiDeviceSpec('00000000-0000000000000001@192.0.2.10')).toEqual({
      id: '00000000-0000000000000001', host: '192.0.2.10',
    });
    expect(parseWifiDeviceSpec('192.0.2.10')).toEqual({ host: '192.0.2.10' });
    expect(parseWifiDeviceSpec('[fd00::1]')).toEqual({ host: 'fd00::1' });
    expect(parseWifiDeviceSpec('iphone.local')).toBeUndefined();
    expect(parseWifiDeviceSpec('not-an-ip')).toBeUndefined();
  });

  it('discovers direct-IP Android Wi-Fi devices even when adb is missing and validates ADB keys', async () => {
    vi.mocked(listConfiguredAndroidWifiDevices).mockResolvedValueOnce([
      { id: '192.0.2.30:5555', name: 'Pixel 9', host: '192.0.2.30:5555' },
    ]);
    const result = await discoverPhones('android', async () => {
      throw Object.assign(new Error('adb missing'), { code: 'ENOENT' });
    });
    expect(result).toEqual({
      platform: 'android',
      devices: [
        { id: '192.0.2.30:5555', name: 'Pixel 9', connection: 'wifi', status: 'ready', host: '192.0.2.30:5555' },
      ],
    });
    expect(parseAndroidWifiSpec('192.0.2.30:5555')).toEqual({ id: '192.0.2.30:5555', host: '192.0.2.30', port: 5555 });
    expect(parseAndroidWifiSpec('192.0.2.30')).toEqual({ id: '192.0.2.30:5555', host: '192.0.2.30', port: 5555 });
    expect(parseAndroidWifiSpec('[fd00::1]:5555')).toEqual({ id: '[fd00::1]:5555', host: 'fd00::1', port: 5555 });
    expect(parseAndroidWifiSpec('phone.local:5555')).toBeUndefined();

    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pub = formatAdbPublicKey(publicKey, 'test@host');
    expect(pub).toMatch(/^[A-Za-z0-9+/=]+ test@host\n$/);
    expect(Buffer.from(pub.split(' ')[0], 'base64')).toHaveLength(524);
    expect(signAdbToken(privateKey, Buffer.alloc(20, 7))).toHaveLength(256);
  });

  it('discovers configured Wi-Fi iPhones for native control on non-macOS without usbmuxd', async () => {
    vi.stubGlobal('process', Object.create(process, { platform: { value: 'linux' } }));
    vi.mocked(listIosDevices).mockResolvedValueOnce([
      { id: '00008110-001234567890ABCD', connection: 'wifi', host: '192.0.2.40', name: 'iPhone 16' },
    ]);
    await expect(discoverNativePhones()).resolves.toEqual({
      platform: 'ios',
      devices: [
        { id: '00008110-001234567890ABCD', name: 'iPhone 16', connection: 'wifi', status: 'ready', host: '192.0.2.40' },
      ],
    });
  });

  it('reads valid local iOS pairing plists while rejecting traversal and non-pairing files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mearl-ios-pair-'));
    try {
      process.env.MEARL_IOS_PAIRING_DIR = dir;
      const validId = '00008110-001234567890ABCD';
      const validRecord = {
        HostID: 'HOST-1',
        SystemBUID: 'BUID-1',
        HostCertificate: Buffer.from('cert'),
        HostPrivateKey: Buffer.from('key'),
      };
      await writeFile(join(dir, `${validId}.plist`), xmlPlist(validRecord));
      await writeFile(join(dir, 'SystemConfiguration.plist'), xmlPlist({ SystemBUID: 'BUID-1' }));
      await writeFile(join(dir, '00008110-INCOMPLETE.plist'), xmlPlist({ HostID: 'HOST-2' }));
      await writeFile(join(dir, '00008110-EMPTYCERT.plist'), xmlPlist({
        HostID: 'HOST-3',
        SystemBUID: 'BUID-3',
        HostCertificate: Buffer.alloc(0),
        HostPrivateKey: Buffer.from('key'),
      }));

      await expect(listLocalPairingDeviceIds()).resolves.toEqual([validId]);
      await expect(readLocalPairingRecord(validId)).resolves.toEqual(validRecord);
      await expect(readLocalPairingRecord(validId.toLowerCase())).resolves.toEqual(validRecord);
      await expect(readLocalPairingRecord('SystemConfiguration')).resolves.toBeUndefined();
      await expect(readLocalPairingRecord('../00008110-001234567890ABCD')).resolves.toBeUndefined();
      await expect(readLocalPairingRecord('00008110-INCOMPLETE')).resolves.toBeUndefined();
      await expect(readLocalPairingRecord('00008110-EMPTYCERT')).resolves.toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
