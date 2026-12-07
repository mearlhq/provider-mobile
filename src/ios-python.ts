import { constants } from 'node:fs';
import { access, open, realpath } from 'node:fs/promises';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { executable, iosToolEnvironment } from './devices.js';

async function executablePath(command: string): Promise<string | undefined> {
  const extensions = process.platform === 'win32' ? ['', '.exe'] : [''];
  const roots = isAbsolute(command) || command.includes('/') || command.includes('\\')
    ? [resolve(command)]
    : (iosToolEnvironment().PATH ?? process.env.PATH ?? '').split(delimiter).filter(Boolean).map(dir => join(dir, command));
  for (const root of roots) {
    for (const extension of extensions) {
      const file = root + extension;
      try {
        await access(file, constants.X_OK);
        return file;
      } catch {
        // Keep searching executable paths.
      }
    }
  }
}

export async function iosPython(): Promise<string> {
  const configured = process.env.MEARL_IOS_PYTHON?.trim();
  if (configured) return configured;
  const tool = await executablePath(executable('ios'));
  if (tool) {
    const launcher = await realpath(tool);
    if (process.platform === 'win32') {
      for (const dir of [dirname(launcher), dirname(dirname(launcher))]) {
        const python = await executablePath(join(dir, 'python.exe'));
        if (python) return python;
      }
    } else {
      const file = await open(launcher, 'r');
      try {
        const buffer = Buffer.alloc(1024);
        const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
        const shebang = buffer.toString('utf8', 0, bytesRead).split('\n', 1)[0].trim();
        const interpreter = /^#!\s*(\/.*\/python[\d.]*)$/.exec(shebang)?.[1];
        const onPath = /^#!\s*\/usr\/bin\/env\s+(python[\d.]*)$/.exec(shebang)?.[1];
        if (interpreter) return interpreter;
        if (onPath) return onPath;
      } finally {
        await file.close();
      }
      const adjacent = await executablePath(join(dirname(launcher), 'python'));
      if (adjacent) return adjacent;
    }
  }
  throw new Error('Set MEARL_IOS_PYTHON to the Python interpreter that has pymobiledevice3 installed.');
}
