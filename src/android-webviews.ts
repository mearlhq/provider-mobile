import { runAndroidTcpCommand } from './android-tcp.js';
import { executable, runCommand, type Phone, type RunCommand } from './devices.js';

export interface AndroidWebView {
  socket: string;
  process: string;
  packageId?: string;
}

export async function discoverAndroidWebViews(
  phone: Phone,
  run?: RunCommand,
): Promise<AndroidWebView[]> {
  const execCmd = run
    ? (args: string[]) => run(executable('android'), ['-s', phone.id, ...args])
    : phone.host
      ? async (args: string[]) => (await runAndroidTcpCommand(phone.host!, args, AbortSignal.timeout(5_000))).toString('utf8')
      : (args: string[]) => runCommand(executable('android'), ['-s', phone.id, ...args]);
  const [sockets, processes] = await Promise.all([
    execCmd(['shell', 'cat', '/proc/net/unix']),
    execCmd(['shell', 'ps', '-A', '-o', 'PID,NAME']).catch(() => ''),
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
