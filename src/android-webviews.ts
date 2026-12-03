import { executable, runCommand, type Phone, type RunCommand } from './devices.js';

export interface AndroidWebView {
  socket: string;
  process: string;
  packageId?: string;
}

export async function discoverAndroidWebViews(
  phone: Phone,
  run: RunCommand = runCommand,
): Promise<AndroidWebView[]> {
  const adb = executable('android');
  const [sockets, processes] = await Promise.all([
    run(adb, ['-s', phone.id, 'shell', 'cat', '/proc/net/unix']),
    run(adb, ['-s', phone.id, 'shell', 'ps', '-A', '-o', 'PID,NAME']).catch(() => ''),
  ]);
  const names = new Map([...processes.matchAll(/^\s*(\d+)\s+(\S+)\s*$/gm)].map(([, pid, name]) => [pid, name]));
  const views = new Map<string, AndroidWebView>();
  for (const [, socket, pid] of sockets.matchAll(/(?:^|[ \t])@(webview_devtools_remote_(\d+))\s*$/gm)) {
    const process = names.get(pid) ?? `PID ${pid}`;
    const packageId = /^[a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)+(?=:|$)/.exec(process)?.[0];
    views.set(socket, { socket, process, ...(packageId ? { packageId } : {}) });
  }
  return [...views.values()];
}
