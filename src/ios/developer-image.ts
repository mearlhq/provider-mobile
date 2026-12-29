import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { sendSigningRequest } from './apple-tss.js';
import { parsePlist, record, xmlPlist, type PlistRecord } from './plist.js';
import { XpcFileTransfer, XpcInt, xpcRecord, type DeviceServices, type XpcRecord } from './xpc.js';

const cryptexService = 'com.apple.security.cryptexd.remote';
const developerImageId = 'com.apple.MobileAsset.DDI';
const imageRevision = 'a9ae4c1c47105d195d860badf04c0e2a835b99d8';
const imageSource = `https://raw.githubusercontent.com/doronz88/DeveloperDiskImage/${imageRevision}/PersonalizedImages/Xcode_iOS_DDI_Cryptex/`;
// Xcode 27.1 Cryptex1 DDI. Keep the revision, sizes, and digests together when updating.
const imageAssets = {
  manifest: ['BuildManifest.plist', 804097, '537391eb2f37e604fc693f422c1568af97220067853e663391ba3e8258569d6e'],
  image: ['Image.dmg', 17239040, '500d4139f7963650e6c796d950267ed38909e7d183ad26bba073257529bfe173'],
  trustcache: ['Image.dmg.trustcache', 1851, '2719aa3f1c99245432512116fb8a56d55ec224c706e545772d4c17c1233ac475'],
  info: ['Image.dmg.cryptex_info', 428, '0180ee20ce5daa7978fe38f24c742361726789ea6af82c3c1d2afc480734a531'],
  volumehash: ['Image.dmg.root_hash', 229, '5f3281961396be5fe008e11641ffc25c7db24c11d3789ff0c4ff0fa6d47b94ca'],
} as const;

function cacheDirectory(): string {
  const override = process.env.MEARL_IOS_DDI_CACHE_DIR?.trim();
  if (override) return join(override, imageRevision);
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Caches', 'mearl', 'ios-ddi', imageRevision);
  }
  return join(homedir(), '.mearl', 'cache', 'ios-ddi', imageRevision);
}

function readCachedAsset(dir: string, [name, size, digest]: readonly [string, number, string]): Buffer | undefined {
  try {
    const bytes = readFileSync(join(dir, name));
    if (bytes.length === size && createHash('sha256').update(bytes).digest('hex') === digest) {
      return bytes;
    }
  } catch { /* Cache miss or unreadable file; fall back to download. */ }
  return undefined;
}

function writeCachedAsset(dir: string, name: string, bytes: Buffer): void {
  const target = join(dir, name);
  const temp = `${target}.tmp.${randomUUID()}`;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(temp, bytes, { mode: 0o600 });
    renameSync(temp, target);
  } catch {
    try { rmSync(temp, { force: true }); } catch { /* Best-effort cleanup. */ }
  }
}

async function downloadAsset(dir: string, [name, size, digest]: readonly [string, number, string], signal: AbortSignal): Promise<Buffer> {
  const response = await fetch(imageSource + name, { signal, redirect: 'error' });
  if (!response.ok || !response.body) throw new Error(`Could not download ${name} (HTTP ${response.status}).`);
  const reader = response.body.getReader();
  const bytes = Buffer.alloc(size);
  let offset = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (offset + value.length > size) throw new Error(`Unexpected size for ${name}.`);
      bytes.set(value, offset);
      offset += value.length;
    }
  } finally { await reader.cancel().catch(() => {}); }
  if (offset !== size || createHash('sha256').update(bytes).digest('hex') !== digest)
    throw new Error(`Developer image verification failed for ${name}.`);
  writeCachedAsset(dir, name, bytes);
  return bytes;
}

function unwrap(routine: string, response: XpcRecord) {
  if (response.cferr != null) {
    const error = xpcRecord(response.cferr);
    const description = xpcRecord(error.cferr_userinfo ?? {}).NSLocalizedDescription;
    throw new Error(`iPhone ${routine} failed (${error.cferr_domain ?? 'cryptexd'} ${error.cferr_code ?? ''})${typeof description === 'string' ? `: ${description}` : '.'}`);
  }
  if (Number(response.error ?? 0) !== 0) throw new Error(`iPhone ${routine} failed (error ${response.error}).`);
  return xpcRecord(response.argv ?? {});
}

async function invoke(services: DeviceServices, routine: string, argv: XpcRecord, signal: AbortSignal) {
  const connection = await services.xpc(cryptexService, signal);
  try { return unwrap(routine, await connection.request({ routine, argv }, signal)); }
  finally { connection.close(); }
}

async function isInstalled(services: DeviceServices, signal: AbortSignal) {
  const state = await invoke(services, 'copy-installed', {}, signal);
  const images = state['remote-cryptex-array'];
  if (images === undefined) return false;
  if (!Array.isArray(images)) throw new Error('The iPhone returned an invalid list of developer images.');
  return images.some(image => xpcRecord(image)['remote-cryptex-identifier'] === developerImageId);
}

function buildIdentity(manifest: Buffer) {
  const identities = record(parsePlist(manifest)).BuildIdentities;
  const identity = Array.isArray(identities) && identities.map(record).find(item => {
    const variant = record(item.Info).Variant;
    return typeof variant === 'string' && variant.endsWith('Developer Disk Image Cryptex');
  });
  if (!identity) throw new Error('The developer image has no Cryptex1 build identity.');
  return identity;
}

async function requestTicket(identity: PlistRecord, chip: XpcRecord, nonceBlob: unknown, signal: AbortSignal) {
  if (!Buffer.isBuffer(nonceBlob) || nonceBlob.length < 7) throw new Error('The iPhone did not return a developer image nonce.');
  const nonceLength = nonceBlob.readUInt32LE(nonceBlob.length - 4);
  if (nonceLength < 1 || nonceLength > nonceBlob.length - 6) throw new Error('Invalid developer image nonce length.');
  const chipId = chip.img4_chip_chip;
  const ecid = chip.img4_chip_ecid;
  if (typeof chipId !== 'bigint' || typeof ecid !== 'bigint' || chip.img4_chip_cpro === undefined)
    throw new Error('The iPhone did not return its developer image signing identifiers.');
  const device = Buffer.alloc(16);
  device.writeBigUInt64BE(chipId);
  device.writeBigUInt64BE(ecid, 8);
  const request: PlistRecord = {
    '@HostPlatformInfo': 'mac',
    '@VersionInfo': 'libauthinstall-1104.0.9',
    '@UUID': randomUUID().toUpperCase(),
    '@Cryptex1,Ticket': true,
    'Cryptex1,ChipID': Number(identity['Cryptex1,ChipID']),
    'Cryptex1,Type': identity['Cryptex1,Type'],
    'Cryptex1,SubType': identity['Cryptex1,SubType'],
    'Cryptex1,ProductClass': Number(identity['Cryptex1,ProductClass']),
    'Cryptex1,UseProductClass': identity['Cryptex1,UseProductClass'],
    'Cryptex1,NonceDomain': identity['Cryptex1,NonceDomain'],
    'Cryptex1,Version': identity['Cryptex1,Version'],
    'Cryptex1,PreauthorizationVersion': identity['Cryptex1,PreauthorizationVersion'],
    'Cryptex1,Nonce': nonceBlob.subarray(2, 2 + nonceLength),
    'Cryptex1,ProductionMode': Boolean(chip.img4_chip_cpro),
    'Cryptex1,UDID': device,
    'Cryptex1,UniqueTagList': Buffer.alloc(0),
  };
  for (const [name, value] of Object.entries(record(identity.Manifest))) {
    if (!name.startsWith('Cryptex1,')) continue;
    const component = record(value);
    if (record(component.Info).Personalize === true) request[name] = { Digest: component.Digest };
  }
  const reply = await sendSigningRequest(xmlPlist(request), signal);
  const marker = 'REQUEST_STRING=';
  const start = reply.indexOf(marker);
  if (start < 0 || !/(?:^|&)MESSAGE=SUCCESS(?:&|$)/.test(reply.toString('ascii', 0, start)))
    throw new Error('Apple refused to sign the developer image for this iPhone.');
  const result = record(parsePlist(reply.subarray(start + marker.length)));
  const ticket = result['Cryptex1,Ticket'] ?? result.ApImg4Ticket;
  if (!Buffer.isBuffer(ticket) || !ticket.length) throw new Error('Apple did not return a developer image signature.');
  return ticket;
}

export async function mountDeveloperImage(
  services: DeviceServices,
  signal: AbortSignal,
  reconnect?: () => Promise<DeviceServices>,
): Promise<DeviceServices> {
  if (await isInstalled(services, signal)) return services;

  const dir = cacheDirectory();
  const assetList = Object.values(imageAssets);
  const cached = assetList.map(asset => readCachedAsset(dir, asset));
  let activeServices = services;
  let resolved: Buffer[];
  if (cached.every((bytes): bytes is Buffer => bytes !== undefined)) {
    resolved = cached;
  } else {
    // Close the tunnel before downloading uncached DDI assets so a slow
    // download does not leave the CoreDevice tunnel idle until it drops.
    if (reconnect) activeServices.close();
    resolved = await Promise.all(
      assetList.map((asset, index) => cached[index] ?? downloadAsset(dir, asset, signal)),
    );
    if (reconnect) activeServices = await reconnect();
  }
  const [manifest, image, trustcache, info, volumehash] = resolved;
  const identity = buildIdentity(manifest);
  const domain = BigInt(Number(identity['Cryptex1,NonceDomain']));
  const chip = await invoke(activeServices, 'read-personalization-id', {}, signal);
  const nonce = await invoke(activeServices, 'get-nonce', { 'nonce-domain-handle': domain }, signal);
  const im4m = await requestTicket(identity, chip, nonce.nonce, signal);
  const files = Object.fromEntries(Object.entries({ image, trustcache, im4m, info, volumehash })
    .map(([key, bytes], index) => [key, new XpcFileTransfer(index + 1, bytes)]));
  const argv: XpcRecord = {
    auth: 0n,
    'client-version': 3n,
    'image-type-index': new XpcInt(10),
    persistence: 2n,
    'nonce-persistence': 1n,
    'cryptex1-properties': {
      'Cryptex1,UseProductClass': identity['Cryptex1,UseProductClass'] === true,
      MountedCryptex: false,
      'Cryptex1,SubType': BigInt(Number(identity['Cryptex1,SubType'])),
      'Cryptex1,NonceDomain': domain,
      'Cryptex1,Version': String(identity['Cryptex1,Version']),
      'Cryptex1,PreauthVersion': String(identity['Cryptex1,PreauthorizationVersion']),
    },
    ...files,
  };
  const connection = await activeServices.xpc(cryptexService, signal);
  try {
    await connection.send({ routine: 'install', argv }, true, signal);
    for (const file of Object.values(files)) await connection.sendFile(file, signal);
    unwrap('install', await connection.receive(signal));
  } finally { connection.close(); }
  return activeServices;
}
