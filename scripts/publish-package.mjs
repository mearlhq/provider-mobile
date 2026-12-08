import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const registry = '--registry=https://registry.npmjs.org/';
const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-beta\.(0|[1-9]\d*))?$/;

export async function publishPackage(file, { name, version }, run = spawnSync, wait = delay) {
  const archive = resolve(file);
  const integrity = 'sha512-' + createHash('sha512').update(readFileSync(archive)).digest('base64');
  const spec = name + '@' + version;
  const tag = version.includes('-beta.') ? 'beta' : 'latest';

  function lookup() {
    const result = run('npm', [
      'view', spec, 'dist.integrity', '--json', '--prefer-online',
      '--fetch-retries=0', '--fetch-timeout=10000', registry,
    ], { encoding: 'utf8' });
    if (result.error) throw result.error;
    let response;
    try {
      response = JSON.parse(result.stdout);
    } catch {
      throw new Error(result.stderr?.trim() || 'npm registry returned an invalid response.');
    }
    if (result.status === 0 && typeof response === 'string') return response;
    if (result.status !== 0 && response?.error?.code === 'E404') return null;
    throw new Error(result.stderr?.trim() || 'npm registry lookup failed.');
  }

  function verifyIntegrity(published) {
    if (published !== integrity) throw new Error(spec + ' has different published contents.');
  }

  const existing = lookup();
  if (existing !== null) {
    verifyIntegrity(existing);
    return 'already-published';
  }

  const published = run('npm', ['publish', archive, '--access', 'public', '--tag', tag, registry], { stdio: 'inherit' });
  if (published.error) throw published.error;
  if (published.status !== 0) throw new Error('npm publication failed.');
  console.log('npm accepted ' + spec + '. Waiting for the registry to make it available.');

  const deadline = Date.now() + 20 * 60_000;
  let current = lookup();
  while (current === null && Date.now() < deadline) {
    await wait(15_000);
    current = lookup();
  }
  if (current === null) throw new Error(spec + ' is still unavailable after 20 minutes. Check npm before retrying.');
  verifyIntegrity(current);
  return 'published';
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [file, version] = process.argv.slice(2);
  if (!file || !versionPattern.test(version ?? '')) {
    throw new Error('Usage: node scripts/publish-package.mjs <release.tgz> <version>');
  }
  const { name } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const manifest = JSON.parse(
    execFileSync('tar', ['-xOzf', resolve(file), 'package/package.json'], { encoding: 'utf8' }),
  );
  if (manifest.name !== name || manifest.version !== version) {
    throw new Error('Expected ' + name + '@' + version + ' in the release archive.');
  }
  const result = await publishPackage(file, { name, version });
  console.log(name + '@' + version + ': ' + result + ' with matching npm integrity.');
}
