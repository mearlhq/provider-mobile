import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { AxScreen } from './accessibility.js';
import type { NativeProcess } from './core-device.js';
import { getSimulatorTestRun } from './simulator-build.js';

const maximumReplySize = 32 * 1024 * 1024;

interface Reply {
  id?: number;
  screen?: AxScreen;
  png?: string;
  error?: string;
}

interface Command {
  action: 'snapshot' | 'tap' | 'gesture' | 'multiGesture' | 'scroll' | 'press' | 'type' | 'screenshot';
  apps: NativeProcess[];
  expectedPid?: number;
  [key: string]: unknown;
}

interface Pending {
  id: number;
  body: string;
  resolve: (reply: Reply) => void;
  reject: (error: Error) => void;
  dispatched: boolean;
}

function promiseWithResolvers<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((accept, fail) => { resolve = accept; reject = fail; });
  return { promise, resolve, reject };
}

async function readReply(request: IncomingMessage): Promise<Reply> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > maximumReplySize) throw new Error('The Simulator runner reply is too large.');
    chunks.push(bytes);
  }
  const reply = JSON.parse(Buffer.concat(chunks).toString()) as Reply;
  if (!reply || typeof reply !== 'object') throw new Error('Invalid Simulator runner reply.');
  return reply;
}

export class SimulatorRunner {
  private readonly path = `/${randomUUID()}`;
  private readonly server = createServer((request, response) => {
    void this.poll(request, response).catch(() => {
      if (!response.headersSent) response.writeHead(400);
      response.end();
    });
  });
  private readonly ready = promiseWithResolvers<void>();
  private closing?: Promise<void>;
  private child?: ChildProcess;
  private stopped?: Promise<unknown>;
  private log = '';
  private port = 0;
  private online = false;
  private waiting?: ServerResponse;
  private pending?: Pending;
  private id = 0;

  private constructor(private readonly directory: string) {}

  static async open(udid: string, signal: AbortSignal) {
    const runner = new SimulatorRunner(await mkdtemp(join(tmpdir(), 'mearl-ios-simulator-')));
    const abort = () => runner.ready.reject(signal.reason);
    try {
      signal.throwIfAborted();
      signal.addEventListener('abort', abort, { once: true });
      // Consume a possible early cancellation while the server is binding.
      void runner.ready.promise.catch(() => {});
      await runner.start(udid, signal);
      await runner.ready.promise;
      return runner;
    } catch (error) {
      await runner.close();
      throw error;
    } finally { signal.removeEventListener('abort', abort); }
  }

  private async start(udid: string, signal: AbortSignal) {
    const testRun = await getSimulatorTestRun(signal);
    signal.throwIfAborted();
    this.server.listen(0, '127.0.0.1');
    await once(this.server, 'listening', { signal });
    const address = this.server.address();
    if (!address || typeof address === 'string') throw new Error('Could not bind the Simulator runner to loopback.');
    this.port = address.port;
    const endpoint = `http://127.0.0.1:${this.port}${this.path}`;
    this.child = spawn('/usr/bin/xcrun', ['xcodebuild', 'test-without-building', '-quiet', '-xctestrun', testRun,
      '-destination', `platform=iOS Simulator,id=${udid}`, '-resultBundlePath', join(this.directory, 'Runner.xcresult'),
      '-parallel-testing-enabled', 'NO', '-test-timeouts-enabled', 'NO'], {
      env: { ...process.env, TEST_RUNNER_MEARL_SIMULATOR_CONTROL: endpoint }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const collect = (chunk: Buffer) => { this.log = (this.log + chunk.toString()).slice(-6000); };
    this.child.stdout?.on('data', collect);
    this.child.stderr?.on('data', collect);
    this.stopped = new Promise(resolve => this.child!.once('close', resolve));
    this.child.once('error', error => this.ready.reject(error));
    this.child.once('close', () => {
      this.online = false;
      const detail = this.log.replaceAll(endpoint, '[control endpoint]').trim();
      const error = new Error(`The Simulator XCTest runner stopped.${detail ? ` ${detail}` : ''}`);
      this.ready.reject(error);
      this.pending?.reject(error);
      this.pending = undefined;
      void this.close();
    });
  }

  private async poll(request: IncomingMessage, response: ServerResponse) {
    if (request.method !== 'POST' || request.url !== this.path || request.headers.origin ||
        request.headers.host !== `127.0.0.1:${this.port}`) {
      response.writeHead(404).end();
      return;
    }
    const reply = await readReply(request);
    if (this.closing) { response.writeHead(410).end(); return; }
    if (this.waiting || (this.pending?.dispatched && reply.id !== this.pending.id)) {
      response.writeHead(409).end();
      return;
    }
    if (reply.id !== undefined && this.pending?.id === reply.id) {
      const completed = this.pending;
      this.pending = undefined;
      if (reply.error) completed.reject(new Error(reply.error));
      else completed.resolve(reply);
    }
    this.online = true;
    this.ready.resolve();
    this.waiting = response;
    const idle = setTimeout(() => response.writeHead(204).end(), 8000);
    response.once('close', () => {
      clearTimeout(idle);
      if (this.waiting === response) this.waiting = undefined;
    });
    this.dispatch();
  }

  private dispatch() {
    if (!this.waiting || !this.pending || this.pending.dispatched) return;
    const response = this.waiting;
    this.waiting = undefined;
    this.pending.dispatched = true;
    response.writeHead(200, { 'content-type': 'application/json' }).end(this.pending.body);
  }

  get active() { return this.online && !this.closing; }

  async invoke(command: Command, signal: AbortSignal) {
    signal.throwIfAborted();
    if (!this.active || this.pending) throw new Error('The Simulator XCTest runner is unavailable.');
    const { promise, resolve, reject } = promiseWithResolvers<Reply>();
    const id = ++this.id;
    this.pending = { id, body: JSON.stringify({ ...command, id }), resolve, reject, dispatched: false };
    const abort = () => {
      reject(signal.reason);
      // A dispatched gesture may still be in progress. Close this runner rather than queue another input.
      if (this.pending?.dispatched) void this.close();
      else this.pending = undefined;
    };
    signal.addEventListener('abort', abort, { once: true });
    this.dispatch();
    try { return await promise; }
    finally { signal.removeEventListener('abort', abort); }
  }

  close() {
    return this.closing ??= this.stop();
  }

  private async stop() {
    this.online = false;
    this.pending?.reject(new Error('The Simulator XCTest runner disconnected.'));
    this.pending = undefined;
    this.waiting?.writeHead(410).end();
    this.waiting = undefined;
    this.server.close();
    this.server.closeAllConnections();
    if (this.child && this.stopped && this.child.exitCode === null && this.child.signalCode === null) {
      await Promise.race([this.stopped, delay(1500, undefined, { ref: false })]);
      if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill('SIGTERM');
      await Promise.race([this.stopped, delay(2000, undefined, { ref: false })]);
      if (this.child.exitCode === null && this.child.signalCode === null) {
        this.child.kill('SIGKILL');
        await this.stopped;
      }
    }
    await rm(this.directory, { recursive: true, force: true });
  }
}
