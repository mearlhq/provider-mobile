import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { constants } from 'node:fs';
import { access, mkdir, mkdtemp, readdir, readFile, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const source = fileURLToPath(new URL('../../native/ios-simulator/', import.meta.url));
const cache = join(homedir(), 'Library', 'Caches', 'mearl', 'ios-simulator');
// A generic simulator build includes both supported architectures.
const buildOptions = ['-scheme', 'SimulatorControl', '-destination', 'generic/platform=iOS Simulator', 'ONLY_ACTIVE_ARCH=NO'];
const runnerBundle = join('Debug-iphonesimulator', 'SimulatorControl-Runner.app');

async function buildKey(signal: AbortSignal) {
  const [{ stdout: xcode }, { stdout: sdk }, files] = await Promise.all([
    exec('/usr/bin/xcrun', ['xcodebuild', '-version'], { signal }),
    exec('/usr/bin/xcrun', ['xcodebuild', '-version', '-sdk', 'iphonesimulator'], { signal }),
    readdir(source, { recursive: true, withFileTypes: true }),
  ]);
  const hash = createHash('sha256').update(JSON.stringify([xcode, sdk, buildOptions, process.env.TOOLCHAINS]));
  const paths = files.filter(file => file.isFile()).map(file => join(file.parentPath, file.name)).sort();
  for (const path of paths) {
    hash.update(path.slice(source.length)).update('\0');
    hash.update(createHash('sha256').update(await readFile(path, { signal })).digest());
  }
  return hash.digest('hex');
}

async function findTestRun(directory: string) {
  try {
    const files = await readdir(directory);
    const file = files.find(name => name.endsWith('.xctestrun'));
    if (!file) return;
    const testRun = join(directory, file);
    await Promise.all([
      access(testRun, constants.R_OK),
      access(join(directory, runnerBundle, 'SimulatorControl-Runner'), constants.X_OK),
      access(join(directory, runnerBundle, 'PlugIns', 'SimulatorControl.xctest', 'SimulatorControl'), constants.X_OK),
    ]);
    return testRun;
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return;
    throw error;
  }
}

export async function getSimulatorTestRun(signal: AbortSignal) {
  const destination = join(cache, await buildKey(signal));
  const existing = await findTestRun(destination);
  signal.throwIfAborted();
  if (existing) return existing;

  await mkdir(cache, { recursive: true, mode: 0o700 });
  // cat echoes only after lockf acquires the lock, and holds it until stdin closes.
  const lock = spawn('/usr/bin/lockf', ['-k', `${destination}.lock`, '/bin/cat'], {
    signal, stdio: ['pipe', 'pipe', 'inherit'],
  });
  const closed = once(lock, 'close');
  lock.stdin.on('error', () => {}); // The close or spawn result reports a failed lock.
  try {
    const acquired = Promise.race([once(lock.stdout, 'data').then(() => true), closed.then(() => false)]);
    lock.stdin.write('\n');
    const locked = await acquired;
    signal.throwIfAborted();
    if (!locked) throw new Error('Could not lock the Simulator XCTest build cache.');
    return (await findTestRun(destination)) ?? await buildTestRun(destination, signal);
  } finally {
    lock.stdin.end();
    await closed.catch(() => {});
  }
}

async function buildTestRun(destination: string, signal: AbortSignal) {
  const scratch = await mkdtemp(join(cache, 'build-'));
  try {
    await exec('/usr/bin/xcrun', ['xcodebuild', 'build-for-testing', '-quiet', '-project',
      join(source, 'SimulatorControl.xcodeproj'), '-derivedDataPath', scratch, ...buildOptions], {
      signal, maxBuffer: 4 * 1024 * 1024,
    });
    const products = join(scratch, 'Build', 'Products');
    const testRun = await findTestRun(products);
    if (!testRun) throw new Error('Xcode did not produce a complete Simulator XCTest Runner.');
    signal.throwIfAborted();
    // Replace any incomplete entry and publish the run file and its bundles together.
    await rm(destination, { recursive: true, force: true });
    await rename(products, destination);
    return join(destination, basename(testRun));
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
