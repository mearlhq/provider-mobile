#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MobileScreenMcpServer, SCREEN_MCP_VERSION } from './screen-mcp.js';

const ANTIGRAVITY_PLUGIN_NAME = 'mearl-mobile';
const LEGACY_ANTIGRAVITY_PLUGIN_NAMES = ['mearl-mobile-screen'];
const CODEX_SERVER_NAME = 'mearl_mobile_screen';

function binPath(): string {
  return resolve(fileURLToPath(import.meta.url));
}

function antigravityPluginDir(name: string = ANTIGRAVITY_PLUGIN_NAME): string {
  return join(homedir(), '.gemini', 'config', 'plugins', name);
}

function codexConfigPath(): string {
  return join(process.env.CODEX_HOME?.trim() || join(homedir(), '.codex'), 'config.toml');
}

const MEARL_LOGO_SVG = `<svg width="128" height="128" viewBox="0 0 128 128" xmlns="http://www.w3.org/2000/svg">
  <rect x="8" y="8" width="112" height="112" rx="26" fill="#3273E8"/>
  <path d="M38 88 V42 L64 68 L90 42 V88" stroke="#FFFFFF" stroke-width="13" stroke-linecap="round" stroke-linejoin="round" fill="none"/>
</svg>
`;

function installAntigravity(): string {
  for (const legacyName of LEGACY_ANTIGRAVITY_PLUGIN_NAMES) {
    const legacyDir = antigravityPluginDir(legacyName);
    if (existsSync(legacyDir)) {
      rmSync(legacyDir, { recursive: true, force: true });
    }
  }
  const dir = antigravityPluginDir();
  mkdirSync(join(dir, 'assets'), { recursive: true });
  writeFileSync(join(dir, 'assets', 'logo.svg'), MEARL_LOGO_SVG, 'utf8');
  writeFileSync(
    join(dir, 'plugin.json'),
    `${JSON.stringify({
      name: ANTIGRAVITY_PLUGIN_NAME,
      displayName: 'Mearl Mobile',
      version: SCREEN_MCP_VERSION,
      description: 'Live Mobile Screen MCP App for Mearl Android and iOS devices.',
      logo: 'assets/logo.svg',
    }, null, 2)}\n`,
    'utf8',
  );
  writeFileSync(
    join(dir, 'mcp_config.json'),
    `${JSON.stringify({
      mcpServers: {
        screen: {
          command: process.execPath,
          args: [binPath()],
        },
      },
    }, null, 2)}\n`,
    'utf8',
  );
  return dir;
}

function uninstallAntigravity(): boolean {
  let removed = false;
  for (const name of [ANTIGRAVITY_PLUGIN_NAME, ...LEGACY_ANTIGRAVITY_PLUGIN_NAMES]) {
    const dir = antigravityPluginDir(name);
    if (!existsSync(dir)) continue;
    rmSync(dir, { recursive: true, force: true });
    removed = true;
  }
  return removed;
}

function tomlString(value: string): string {
  return JSON.stringify(value);
}

function stripTomlSection(content: string, header: string): { text: string; removed: boolean } {
  const lines = content.split(/\r?\n/);
  const output: string[] = [];
  let skipping = false;
  let removed = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      if (trimmed === `[${header}]`) {
        skipping = true;
        removed = true;
        continue;
      }
      if (skipping) skipping = false;
    }
    if (!skipping) output.push(line);
  }
  return { text: output.join('\n').replace(/\n{3,}/g, '\n\n').trim(), removed };
}

function upsertCodexToml(configPath: string, command: string, args: string[]): void {
  mkdirSync(dirname(configPath), { recursive: true });
  const existing = existsSync(configPath) ? readFileSync(configPath, 'utf8') : '';
  const { text } = stripTomlSection(existing, `mcp_servers.${CODEX_SERVER_NAME}`);
  const block = [
    `[mcp_servers.${CODEX_SERVER_NAME}]`,
    `command = ${tomlString(command)}`,
    `args = [${args.map(tomlString).join(', ')}]`,
  ].join('\n');
  const next = text ? `${text}\n\n${block}\n` : `${block}\n`;
  writeFileSync(configPath, next, 'utf8');
}

function removeCodexToml(configPath: string): boolean {
  if (!existsSync(configPath)) return false;
  const existing = readFileSync(configPath, 'utf8');
  const { text, removed } = stripTomlSection(existing, `mcp_servers.${CODEX_SERVER_NAME}`);
  if (!removed) return false;
  writeFileSync(configPath, text ? `${text}\n` : '', 'utf8');
  return true;
}

function installCodex(): string {
  const entry = binPath();
  try {
    execFileSync('codex', ['mcp', 'add', CODEX_SERVER_NAME, '--', process.execPath, entry], {
      stdio: 'ignore',
    });
    return `codex mcp (${CODEX_SERVER_NAME})`;
  } catch {
    const path = codexConfigPath();
    upsertCodexToml(path, process.execPath, [entry]);
    return path;
  }
}

function uninstallCodex(): boolean {
  try {
    execFileSync('codex', ['mcp', 'remove', CODEX_SERVER_NAME], { stdio: 'ignore' });
    return true;
  } catch {
    return removeCodexToml(codexConfigPath());
  }
}

function printHelp(): void {
  console.error([
    `mearl-mobile-screen-mcp v${SCREEN_MCP_VERSION}`,
    '',
    'Usage:',
    '  mearl-mobile-screen-mcp                          Run the stdio MCP App server',
    '  mearl-mobile-screen-mcp install [all|codex|antigravity]',
    '  mearl-mobile-screen-mcp uninstall [all|codex|antigravity]',
  ].join('\n'));
}

const [command, rawTarget = 'all'] = process.argv.slice(2);

if (!command) {
  new MobileScreenMcpServer().runStdio();
} else if (command === '--help' || command === '-h' || command === 'help') {
  printHelp();
} else if (command === 'install' || command === 'uninstall') {
  const target = rawTarget.toLowerCase();
  if (!['all', 'codex', 'antigravity'].includes(target)) {
    console.error(`Unknown target "${rawTarget}". Expected all, codex, or antigravity.`);
    process.exit(1);
  }
  const results: string[] = [];
  if (target === 'all' || target === 'antigravity') {
    if (command === 'install') {
      results.push(`Antigravity: installed plugin at ${installAntigravity()}`);
    } else {
      results.push(`Antigravity: ${uninstallAntigravity() ? 'removed' : 'not installed'}`);
    }
  }
  if (target === 'all' || target === 'codex') {
    if (command === 'install') {
      results.push(`Codex: registered ${installCodex()}`);
    } else {
      results.push(`Codex: ${uninstallCodex() ? 'removed' : 'not registered'}`);
    }
  }
  console.log(results.join('\n'));
} else {
  console.error(`Unknown command "${command}".`);
  printHelp();
  process.exit(1);
}
