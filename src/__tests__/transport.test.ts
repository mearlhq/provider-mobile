import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { startIosIdleSleepAssertion } from '../ios-idle-sleep.js';
import { openDebugLink } from '../transport.js';

vi.mock('node:child_process', { spy: true });
vi.mock('../ios-idle-sleep.js', () => ({ startIosIdleSleepAssertion: vi.fn() }));

class TestChild extends EventEmitter {
  pid = 1;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  kill = vi.fn(() => {
    this.exit();
    return true;
  });

  exit() {
    this.exitCode = 0;
    this.emit('exit', 0);
  }
}

const device = { id: 'iphone', name: 'iPhone', connection: 'usb', status: 'ready' } as const;

function serveIosBridge() {
  const bridge = new TestChild();
  vi.mocked(spawn).mockReturnValueOnce(bridge as unknown as ReturnType<typeof spawn>);
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({
    webSocketDebuggerUrl: 'ws://127.0.0.1:41234/devtools/browser/ios',
  })));
  queueMicrotask(() => bridge.stderr.write('Uvicorn running on http://127.0.0.1:41234\n'));
  return bridge;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('ends the iOS assertion worker when the debug link is disposed', async () => {
  const bridge = serveIosBridge();
  const worker = new TestChild();
  worker.stdin.on('finish', () => worker.exit());
  vi.mocked(startIosIdleSleepAssertion).mockResolvedValueOnce(
    worker as unknown as Awaited<ReturnType<typeof startIosIdleSleepAssertion>>,
  );

  const link = await openDebugLink('ios', device, new AbortController().signal);
  expect(startIosIdleSleepAssertion).toHaveBeenCalledWith(device, expect.any(AbortSignal));

  await link.dispose();
  expect(worker.stdin.writableEnded).toBe(true);
  expect(worker.kill).not.toHaveBeenCalled();
  expect(bridge.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM');
});

it('keeps the iOS debug link usable when the optional assertion cannot start', async () => {
  const bridge = serveIosBridge();
  vi.mocked(startIosIdleSleepAssertion).mockRejectedValueOnce(new Error('Power assertion unavailable'));

  const link = await openDebugLink('ios', device, new AbortController().signal);
  expect(link.upstreamEndpoint).toBe('ws://127.0.0.1:41234/devtools/browser/ios');

  await link.dispose();
  expect(bridge.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM');
});
