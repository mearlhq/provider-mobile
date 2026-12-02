import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { requestMobileHost } from '../host-socket.js';

it.skipIf(process.platform === 'win32')(
  'forwards a literal @ path and decodes a fragmented response',
  async () => {
    const directory = await mkdtemp('/tmp/mearl-mobile-test.');
    const path = join(directory, 'host.sock');
    const file = join(directory, 'literal.txt');
    await writeFile(file, 'host files stay local');
    const server = createServer(socket => {
      socket.setEncoding('utf8');
      let input = '';
      socket.on('data', (chunk: string) => {
        input += chunk;
        if (!input.endsWith('\n')) return;
        const { id, data, controlSource } = JSON.parse(input);
        const result = Buffer.from(
          JSON.stringify({
            id,
            success: true,
            data: { expression: data.expression, controlSource, title: '测试' },
          }) + '\n',
        );
        const split = result.indexOf(Buffer.from('测')) + 1;
        socket.write(result.subarray(0, split), () => socket.end(result.subarray(split)));
      });
    });
    server.listen(path);
    try {
      await once(server, 'listening');
      await expect(
        requestMobileHost(path, {
          action: 'page_eval',
          data: { expression: `@${file}` },
          controlSource: 'remote',
        }),
      ).resolves.toEqual({ expression: `@${file}`, controlSource: 'remote', title: '测试' });
    } finally {
      server.close();
      await rm(directory, { force: true, recursive: true });
    }
  },
);
