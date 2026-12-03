import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { executable, iosToolEnvironment, runCommand, type Phone, type Platform } from './devices.js';
import type { ProviderActionContext } from '@mearl/provider';
import { requestMobileHost } from './host-socket.js';
import { startIosIdleSleepAssertion } from './ios-idle-sleep.js';
import { openSafariBridge, type SafariBridge } from './safari-bridge.js';
import { openAndroidWebViewBridge, readAndroidWebViewPages } from './android-webview-bridge.js';

interface Tunnel {
  port: number;
  dispose(): Promise<void>;
}

export interface DebugLink extends Tunnel {
  endpoint: string;
  upstreamEndpoint?: string;
  safari?: SafariBridge;
  webviewPages?: boolean;
}

export interface BrowserConnection {
  invoke(
    request: Pick<ProviderActionContext, 'action' | 'data' | 'controlSource' | 'deadline'>,
  ): Promise<unknown>;
  isAlive(): boolean;
  dispose(): Promise<void>;
}

const bridgeHelp =
  'Unlock the device, open Safari, enable Web Inspector, and confirm the computer is trusted.';
const androidHelp =
  'Open Chrome on the selected device and check its USB or wireless debugging connection.';

async function stopChild(child: ChildProcess, shutdown: () => void = () => child.kill('SIGTERM')): Promise<void> {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  let exited = false;
  const stopped = new Promise<void>(resolve =>
    child.once('exit', () => {
      exited = true;
      resolve();
    }),
  );
  shutdown();
  await Promise.race([stopped, delay(2_500, undefined, { ref: false })]);
  if (!exited) {
    child.kill('SIGKILL');
    await stopped;
  }
}

async function connectAndroid(phone: Phone, webview?: string): Promise<Tunnel> {
  const adb = executable('android');
  if (webview !== undefined && !/^webview_devtools_remote_\d+$/.test(webview))
    throw new Error('Invalid Android WebView debugging socket.');
  const socket = `localabstract:${webview ?? 'chrome_devtools_remote'}`;
  const result = await runCommand(adb, ['-s', phone.id, 'forward', 'tcp:0', socket]);
  const port = Number(result.trim());
  if (!Number.isInteger(port) || port < 1 || port > 65_535)
    throw new Error('adb did not report a valid Chrome forwarding port.');

  return {
    port,
    async dispose() {
      const forwards = await runCommand(adb, ['forward', '--list']);
      const owned = forwards.split(/\r?\n/).some(line => {
        const [serial, local, remote] = line.trim().split(/\s+/);
        return serial === phone.id && local === `tcp:${port}` && remote === socket;
      });
      if (owned) await runCommand(adb, ['-s', phone.id, 'forward', '--remove', `tcp:${port}`]);
    },
  };
}

async function connectIos(phone: Phone, signal: AbortSignal): Promise<Tunnel> {
  // The bridge CLI can select a different device through its environment defaults.
  const env = iosToolEnvironment();
  const child = spawn(
    executable('ios'),
    [
      'webinspector',
      'cdp',
      '--udid',
      phone.id,
      ...(phone.connection === 'wifi' ? ['--mobdev2'] : []),
      '--host',
      '127.0.0.1',
      '--port',
      '0',
    ],
    { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  );
  child.stdout.resume();
  let stderr = '';
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  try {
    return await new Promise<Tunnel>((resolve, reject) => {
      const wait = setTimeout(
        () => controller.abort(new Error(`iOS CDP bridge timed out. ${bridgeHelp}`)),
        12_000,
      );
      const cleanup = () => {
        clearTimeout(wait);
        child.stderr.off('data', onOutput);
        child.stderr.resume();
        child.off('exit', onExit);
        controller.signal.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        cleanup();
        reject(controller.signal.reason);
      };
      const onError = (error: Error) => {
        cleanup();
        reject(new Error(`Could not run pymobiledevice3. ${bridgeHelp}`, { cause: error }));
      };
      const onExit = () => {
        cleanup();
        const outdated = /No such command ['"]cdp|No such option/i.test(stderr);
        reject(
          new Error(
            outdated
              ? 'Update pymobiledevice3 to a version with webinspector cdp and Wi-Fi support.'
              : `The iOS CDP bridge exited. ${bridgeHelp}`,
          ),
        );
      };
      const onOutput = (chunk: Buffer) => {
        stderr = (stderr + chunk.toString()).slice(-4_096);
        // Uvicorn reports the actual bound port after startup when given port 0.
        const match = /Uvicorn running on http:\/\/127\.0\.0\.1:(\d+)\b/.exec(stderr);
        if (!match) return;
        cleanup();
        resolve({ port: Number(match[1]), dispose: () => stopChild(child) });
      };
      child.once('error', onError);
      child.once('exit', onExit);
      child.stderr.on('data', onOutput);
      controller.signal.addEventListener('abort', onAbort, { once: true });
      if (controller.signal.aborted) onAbort();
    });
  } catch (error) {
    await stopChild(child);
    throw error;
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

export async function readDebugEndpoint(port: number): Promise<string | undefined> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/version`, {
      redirect: 'error',
      signal: AbortSignal.timeout(1_500),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return;
    }
    const version = (await response.json()) as { webSocketDebuggerUrl?: string };
    const url = new URL(version.webSocketDebuggerUrl ?? '');
    if (
      url.protocol === 'ws:' &&
      ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) &&
      url.port === String(port) &&
      !url.username &&
      !url.password
    ) {
      // Reuse the exact endpoint reached over IPv4, even if localhost also has an IPv6 listener.
      url.hostname = '127.0.0.1';
      return url.toString();
    }
  } catch {
    return;
  }
}

export async function probeLink(link: DebugLink): Promise<boolean> {
  if (link.webviewPages) return readAndroidWebViewPages(link.port).then(() => true, () => false);
  return (await readDebugEndpoint(link.port)) === (link.upstreamEndpoint ?? link.endpoint);
}

export async function openDebugLink(
  platform: Platform,
  phone: Phone,
  signal: AbortSignal,
  webview?: string,
): Promise<DebugLink> {
  signal.throwIfAborted();
  const link = await (platform === 'android' ? connectAndroid(phone, webview) : connectIos(phone, signal));
  try {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      signal.throwIfAborted();
      const endpoint = await readDebugEndpoint(link.port);
      if (!endpoint && webview && platform === 'android') {
        const bridge = await openAndroidWebViewBridge(link.port).catch(() => undefined);
        if (bridge) {
          return {
            ...link, endpoint: bridge.endpoint, webviewPages: true,
            async dispose() { await Promise.all([bridge.dispose(), link.dispose()]); },
          };
        }
      }
      if (endpoint) {
        if (platform === 'android') return { ...link, endpoint };
        const safari = await openSafariBridge(endpoint, link.port);
        if (signal.aborted) {
          await safari.dispose();
          signal.throwIfAborted();
        }
        const assertionLifetime = new AbortController();
        const idleSleepAssertion = startIosIdleSleepAssertion(
          phone, AbortSignal.any([signal, assertionLifetime.signal]),
        ).catch(() => undefined);
        return {
          ...link,
          endpoint: safari.endpoint,
          upstreamEndpoint: endpoint,
          safari,
          async dispose() {
            assertionLifetime.abort();
            await Promise.all([
              link.dispose(),
              safari.dispose(),
              idleSleepAssertion.then(worker => worker && stopChild(worker, () => worker.stdin.end())),
            ]);
          },
        };
      }
      await delay(200, undefined, { signal });
    }
    throw new Error(webview ? 'Android WebView is no longer available. Reopen the page in its app.' : platform === 'android' ? androidHelp : bridgeHelp);
  } catch (error) {
    await link.dispose().catch(() => {});
    throw error;
  }
}

function canConnect(socketPath: string): Promise<boolean> {
  return new Promise(resolve => {
    const socket = connect(socketPath);
    const finish = (connected: boolean) => {
      socket.destroy();
      resolve(connected);
    };
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.setTimeout(200, () => finish(false));
  });
}

export async function openBrowserConnection(
  endpoint: string,
  browserId: string,
  signal: AbortSignal,
): Promise<BrowserConnection> {
  const installedHost = process.env.MEARL_NATIVE_HOST_ENTRY?.trim();
  const host =
    installedHost && isAbsolute(installedHost) && existsSync(installedHost)
      ? installedHost
      : fileURLToPath(import.meta.resolve('@mearl/native-host/runtime'));
  signal.throwIfAborted();
  const directory = await mkdtemp(join(tmpdir(), 'mearl-mobile-cdp-'));
  let child: ChildProcess | undefined;
  const dispose = async () => {
    if (child) await stopChild(child);
    await rm(directory, { force: true, recursive: true });
  };
  try {
    const endpointFile = join(directory, 'endpoint');
    await writeFile(endpointFile, endpoint, { mode: 0o600 });
    const hostProcess = spawn(
      process.execPath,
      [
        host,
        '--daemon',
        '--skip-browser-registration',
        '--cdp-endpoint-file',
        endpointFile,
        '--browser-id',
        browserId,
      ],
      { stdio: 'ignore', windowsHide: true },
    );
    child = hostProcess;
    let spawnError: Error | undefined;
    hostProcess.on('error', error => {
      spawnError = error;
    });
    const isAlive = () =>
      !spawnError && hostProcess.exitCode === null && hostProcess.signalCode === null;
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      signal.throwIfAborted();
      if (spawnError) throw spawnError;
      if (!isAlive()) break;
      if (hostProcess.pid) {
        const socketPath =
          process.platform === 'win32'
            ? `\\\\.\\pipe\\mearl-agent-${hostProcess.pid}`
            : join(tmpdir(), `mearl-agent-${hostProcess.pid}.sock`);
        if (await canConnect(socketPath)) {
          const connection: BrowserConnection = {
            invoke: request => requestMobileHost(socketPath, request),
            isAlive,
            dispose,
          };
          await connection.invoke({ action: 'tab_list', data: {}, deadline });
          signal.throwIfAborted();
          return connection;
        }
      }
      await delay(60, undefined, { signal });
    }
    throw new Error('Mearl Native Host could not start the mobile CDP connection.');
  } catch (error) {
    await dispose();
    throw error;
  }
}
