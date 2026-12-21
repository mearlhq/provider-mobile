import { PageActionPreconditionError } from '@mearl/browser-core';
import type { Phone } from '../devices.js';
import type { AxNode, AxScreen } from './accessibility.js';
import type { Point, Size } from './core-device.js';
import { SimulatorRunner } from './simulator-runner.js';
import { simctl, simulatorProcesses } from './simulator.js';

const modifierFlags: Record<number, number> = { 0xe0: 1 << 2, 0xe1: 1 << 1, 0xe2: 1 << 3, 0xe3: 1 << 4 };
interface RunnerSession {
  runner: Promise<SimulatorRunner>;
  references: number;
}
const sessions = new Map<string, RunnerSession>();

export class IosSimulatorDevice {
  readonly canScreenshot = true;
  readonly canType = true;
  private foreground?: number;
  private field?: AxNode;
  private tappedField?: AxNode;
  private closed = false;

  private constructor(private readonly phone: Phone, private readonly runner: SimulatorRunner,
    private readonly session: RunnerSession) {}

  static async open(phone: Phone, signal: AbortSignal) {
    signal.throwIfAborted();
    let session = sessions.get(phone.id);
    if (session && !(await session.runner).active) session = undefined;
    if (!session) {
      session = { runner: SimulatorRunner.open(phone.id, signal), references: 0 };
      sessions.set(phone.id, session);
    }
    try {
      const runner = await session.runner;
      session.references++;
      return new IosSimulatorDevice(phone, runner, session);
    } catch (error) {
      if (sessions.get(phone.id) === session) sessions.delete(phone.id);
      throw error;
    }
  }

  active() { return !this.closed && this.runner.active; }
  async locked() { return false; }
  async close() {
    if (this.closed) return;
    this.closed = true;
    if (--this.session.references > 0) return;
    if (sessions.get(this.phone.id) === this.session) sessions.delete(this.phone.id);
    await this.runner.close();
  }

  private async processes(signal: AbortSignal) {
    return simulatorProcesses(this.phone.id, signal);
  }

  async appProcesses(bundleId: string, signal: AbortSignal) {
    return (await this.processes(signal)).filter(process => process.bundleId === bundleId);
  }

  async readLogs(options: { limit: number; level: string; filter?: string; bundleId?: string }, signal: AbortSignal) {
    const args = ['spawn', this.phone.id, 'log', 'show', '--last', '2m', '--style', 'compact'];
    if (options.level === 'error') args.push('--predicate', 'messageType == 16 OR messageType == 17');
    else if (options.level === 'warn') args.push('--predicate', 'messageType >= 16');
    else if (options.level === 'info') args.push('--info');
    else args.push('--info', '--debug');
    const raw = (await simctl(args, signal)).toString('utf8');
    const lines = raw.split(/\r?\n/).filter(line => line.trim() && !line.startsWith('Filtering the log data') && !line.startsWith('Timestamp'));
    const lowerFilter = options.filter?.toLowerCase();
    const bundleHint = options.bundleId?.split('.').at(-1)?.toLowerCase();
    const matched = lines.filter(line => {
      const lower = line.toLowerCase();
      if (bundleHint && !lower.includes(bundleHint)) return false;
      if (lowerFilter && !lower.includes(lowerFilter)) return false;
      return true;
    });
    const logs = matched.slice(-options.limit).map(line => {
      const m = /^(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}\.\d+)\s+([A-Za-z]+)\s+([^\[]+)\[(\d+):[^\]]+\]\s*(.*)$/.exec(line);
      if (!m) return { level: 'log', text: line };
      const [, timestamp, typeCode, proc, pid, text] = m;
      const t = typeCode.toLowerCase();
      const mapped = t.startsWith('e') || t.startsWith('f') ? 'error' : t.startsWith('w') ? 'warn' : t.startsWith('i') ? 'info' : 'log';
      return { timestamp, level: mapped, source: proc.trim(), pid: Number(pid), text };
    });
    return { logs, total: logs.length, source: 'syslog' as const };
  }

  readonly ax = {
    snapshot: async (signal: AbortSignal): Promise<AxScreen> => {
      const { screen } = await this.runner.invoke({ action: 'snapshot', apps: await this.processes(signal) }, signal);
      if (!screen?.apps.length) throw new PageActionPreconditionError('The Simulator has no foreground accessibility tree.');
      this.foreground = screen.apps[0].pid;
      const focused = screen.nodes.find(node => node.focused && node.rect && ['textbox', 'searchbox'].includes(node.role));
      const tapped = this.tappedField;
      this.field = focused ?? (tapped && screen.nodes.find(node =>
        node.pid === tapped.pid && node.id === tapped.id && node.label === tapped.label && node.role === tapped.role));
      return screen;
    },
    close() {},
  };

  focusedInput() { return this.field; }

  readonly apps = {
    launch: async (bundleId: string, signal: AbortSignal, url?: string) => {
      if (!/^[a-z\d][a-z\d.-]*$/i.test(bundleId)) throw new PageActionPreconditionError('Supply an iOS App bundle identifier.');
      const output = (await simctl(['launch', this.phone.id, bundleId], signal)).toString();
      const pid = Number(/:\s*(\d+)\s*$/.exec(output)?.[1]);
      if (!pid) throw new Error('The Simulator did not report the launched App process.');
      if (url) await simctl(['openurl', this.phone.id, url], signal);
      return pid;
    },
    terminate: async (pid: number, signal: AbortSignal) => {
      const app = (await this.processes(signal)).find(process => process.pid === pid);
      if (!app?.bundleId) throw new PageActionPreconditionError('The Simulator App process changed. Detach and reconnect it.');
      await simctl(['terminate', this.phone.id, app.bundleId], signal);
    },
    screenshot: async (signal: AbortSignal) => {
      const { png } = await this.runner.invoke({ action: 'screenshot', apps: await this.processes(signal) }, signal);
      if (!png) throw new Error('The Simulator XCTest runner did not return a screenshot.');
      return Buffer.from(png, 'base64');
    },
  };

  async touch(signal: AbortSignal) {
    const target = async () => ({ apps: await this.processes(signal), expectedPid: this.foreground });
    return {
      tap: async (field: AxNode) => {
        await this.runner.invoke({ action: 'tap', ...await target(), field }, signal);
        this.tappedField = ['textbox', 'searchbox'].includes(field.role) ? field : undefined;
      },
      gesture: async (from: Point, to: Point, _size: Size, duration: number, signal: AbortSignal) => {
        await this.runner.invoke({ action: 'gesture', ...await target(), from, to, duration }, signal);
        this.tappedField = undefined;
      },
      multiGesture: async (fingers: Array<{ from: Point; to: Point }>, _size: Size, duration: number, signal: AbortSignal) => {
        await this.runner.invoke({ action: 'multiGesture', ...await target(), fingers, duration }, signal);
        this.tappedField = undefined;
      },
      scroll: async (from: Point, to: Point) => {
        await this.runner.invoke({ action: 'scroll', ...await target(), from, to }, signal);
      },
      keyboard: async () => ({
        press: async (key: number, modifiers: number[] = []) => {
          const flags = modifiers.reduce((mask, modifier) => mask | (modifierFlags[modifier] ?? 0), 0);
          await this.runner.invoke({ action: 'press', ...await target(), key, modifiers: flags, field: this.field }, signal);
        },
        typeText: async (text: string, field: AxNode, clear: boolean) => {
          await this.runner.invoke({ action: 'type', ...await target(), text, field, clear }, signal);
        },
        async close() {},
      }),
      async close() {},
    };
  }
}
