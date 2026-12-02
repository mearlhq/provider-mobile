import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const name = '@mearl/provider-mobile';
const registry = '--registry=https://registry.npmjs.org';
const [file, version] = process.argv.slice(2);
const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-beta\.(0|[1-9]\d*))?$/;
if (!file || !versionPattern.test(version ?? '')) {
  throw new Error('Usage: node scripts/publish-package.mjs <release.tgz> <version>');
}
const archive = resolve(file);
const manifest = JSON.parse(
  execFileSync('tar', ['-xOzf', archive, 'package/package.json'], { encoding: 'utf8' }),
);
if (manifest.name !== name || manifest.version !== version) {
  throw new Error(`Expected ${name}@${version} in the release archive.`);
}
const integrity = 'sha512-' + createHash('sha512').update(readFileSync(archive)).digest('base64');
const spec = `${name}@${version}`;
const tag = version.includes('-beta.') ? 'beta' : 'latest';

function lookup() {
  const result = spawnSync('npm', ['view', spec, 'dist.integrity', '--json', registry], {
    encoding: 'utf8',
  });
  if (result.error) throw result.error;
  let response;
  try {
    response = JSON.parse(result.stdout);
  } catch {
    throw new Error(result.stderr.trim() || 'npm registry returned an invalid response.');
  }
  if (result.status === 0 && typeof response === 'string') return response;
  if (result.status !== 0 && response?.error?.code === 'E404') return null;
  throw new Error(result.stderr.trim() || 'npm registry lookup failed.');
}

const existing = lookup();
if (existing !== null) {
  if (existing !== integrity) throw new Error(`${spec} has different published contents.`);
  console.log(`${spec} is already published with this integrity.`);
} else {
  execFileSync('npm', ['publish', archive, '--access', 'public', '--tag', tag, registry], {
    stdio: 'inherit',
  });
  let verified = false;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    if (attempt > 0) await delay(2_000);
    const current = lookup();
    if (current === null) continue;
    if (current !== integrity) throw new Error(`${spec} has different published contents.`);
    verified = true;
    break;
  }
  if (!verified) throw new Error(`${spec} has not reached the registry yet.`);
  console.log(`Published and verified ${spec} with tag ${tag}.`);
}
