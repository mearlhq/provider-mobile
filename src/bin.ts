#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { discoverPhones, phoneHelp } from './devices.js';

async function main() {
  const { values, positionals } = parseArgs({
    options: { platform: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
    allowPositionals: true,
  });
  if (values.help || !positionals.length) {
    console.log(
      'Usage: mearl-mobile devices [--platform android|ios]\nLists USB and Wi-Fi devices as JSON.',
    );
    return;
  }
  const platform = values.platform;
  if (
    positionals.length !== 1 ||
    positionals[0] !== 'devices' ||
    (platform !== undefined && platform !== 'android' && platform !== 'ios')
  )
    throw new Error('Usage: mearl-mobile devices [--platform android|ios]');

  const platforms = platform ? ([platform] as const) : (['android', 'ios'] as const);
  const results = await Promise.all(
    platforms.map(async target => {
      const result = await discoverPhones(target);
      return {
        ...result,
        ...(result.devices.some(device => device.status === 'ready') || result.problem
          ? {}
          : { guidance: phoneHelp[target] }),
      };
    }),
  );
  console.log(JSON.stringify({ platforms: results }, null, 2));
  if (results.every(result => result.problem)) process.exitCode = 1;
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 2;
});
