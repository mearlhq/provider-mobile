import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const uiDir = resolve(rootDir, 'ui');
const outPath = resolve(rootDir, 'assets', 'phone-screen.html');

const bundle = await esbuild.build({
  entryPoints: [resolve(uiDir, 'src', 'app.ts')],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'browser',
  target: ['es2022', 'chrome115', 'safari16'],
  minify: true,
  charset: 'utf8',
});

const js = bundle.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
const css = readFileSync(resolve(uiDir, 'style.css'), 'utf8').replace(/<\/style/gi, '<\\/style');
const template = readFileSync(resolve(uiDir, 'index.html'), 'utf8');
const html = template
  .replace('/*__STYLE__*/', () => css)
  .replace('/*__SCRIPT__*/', () => js);

mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, html, 'utf8');
console.log(`[provider-mobile] Built ${outPath} (${Buffer.byteLength(html)} bytes)`);
