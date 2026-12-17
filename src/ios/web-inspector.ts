import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createConnection } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import type { Phone } from '../devices.js';
import { binaryPlist, parsePlist, record, type Plist, type PlistRecord } from './plist.js';
import { Lockdown, resolveIosDevice, SocketStream, type ByteStream, type WifiHeartbeat } from './usb.js';
import { safariBundle, simulatorInspectorSocket, simulatorProcesses } from './simulator.js';

const pageTypes = new Set(['WIRTypeWeb', 'WIRTypeWebPage', 'WIRTypePage']);
const messageLimit = 16 * 1024 * 1024;

export type ProtocolObject = Record<string, unknown>;
export interface InspectorPage {
  id: string;
  appId: string;
  pageId: number;
  title: string;
  url: string;
  bundle?: string;
  name?: string;
  connected?: string;
}

interface InspectorApp {
  bundle?: string;
  name?: string;
  pages: Map<number, InspectorPage>;
}

function string(value: unknown) { return typeof value === 'string' ? value : undefined; }

function propertyFrame(value: Plist) {
  const data = binaryPlist(value);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  return Buffer.concat([length, data]);
}

async function readProperty(stream: ByteStream, signal: AbortSignal) {
  const length = (await stream.read(4, signal)).readUInt32BE();
  if (!length || length > messageLimit) throw new Error('Invalid Web Inspector property list size.');
  return parsePlist(await stream.read(length, signal));
}

async function openLockdown(phone: Phone, signal: AbortSignal) {
  const device = await resolveIosDevice(phone, signal);
  if (!device) throw new Error('The iPhone disconnected. Reconnect it and confirm that it trusts this computer.');
  const lock = await Lockdown.open(device, signal);
  if (device.connection === 'usb') {
    await lock.enableWifiConnections(AbortSignal.any([signal, AbortSignal.timeout(1500)])).catch(() => {});
  }
  return lock;
}

export class WebInspector {
  private readonly lifetime = new AbortController();
  private readonly connectionId = randomUUID().toUpperCase();
  private readonly apps = new Map<string, InspectorApp>();
  private readonly listing = new Set<string>();
  private appsReported = false;
  private refreshing?: Promise<void>;
  private refreshedAt = 0;
  readonly events = new EventEmitter();

  constructor(private readonly stream: ByteStream, private readonly simulator?: string,
    private readonly heartbeat?: WifiHeartbeat) {}

  static async open(phone: Phone, signal: AbortSignal) {
    if (phone.connection === 'simulator') {
      const path = await simulatorInspectorSocket(phone.id, signal);
      return this.startStream(new SocketStream(createConnection({ path })), signal, phone.id);
    }
    const lock = await openLockdown(phone, signal);
    let heartbeat: WifiHeartbeat | undefined;
    try {
      const stream = await lock.service('com.apple.webinspector', signal);
      heartbeat = lock.detachHeartbeat();
      return await this.startStream(stream, signal, undefined, heartbeat);
    } catch (error) {
      heartbeat?.close();
      throw error;
    } finally { lock.close(); }
  }

  private static async startStream(stream: ByteStream, signal: AbortSignal, simulator?: string, heartbeat?: WifiHeartbeat) {
    const inspector = new WebInspector(stream, simulator, heartbeat);
    try {
      await inspector.start(signal);
      return inspector;
    } catch (error) { inspector.close(); throw error; }
  }

  get active() { return !this.lifetime.signal.aborted; }
  get pages() { return [...this.apps.values()].flatMap(app => [...app.pages.values()]); }

  async start(signal: AbortSignal) {
    void this.read().catch(error => this.close(error));
    await this.send('_rpc_reportIdentifier:');
    await this.send('_rpc_getConnectedApplications:');
    await this.waitFor(() => this.appsReported, signal);
    await this.waitForListing(signal, 700);
  }

  refresh() {
    if (this.refreshing) return this.refreshing;
    if (Date.now() - this.refreshedAt < 250) return Promise.resolve();
    const refresh = async () => {
      await Promise.all([...this.apps.keys()].map(id => this.listApp(id)));
      await this.waitForListing(this.lifetime.signal, 350);
      this.refreshedAt = Date.now();
    };
    this.refreshing = refresh().finally(() => { this.refreshing = undefined; });
    return this.refreshing;
  }

  private async waitForListing(signal: AbortSignal, ms: number) {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(ms)]);
    await this.waitFor(() => this.listing.size === 0, deadline).catch(error => {
      if (signal.aborted || !this.active || error.name !== 'TimeoutError') throw error;
    });
  }

  close(error = new Error('The iPhone Web Inspector disconnected.')) {
    if (!this.active) return;
    this.lifetime.abort(error);
    this.stream.close();
    this.heartbeat?.close();
    this.events.emit('closed');
  }

  private async waitFor(ready: () => boolean, signal: AbortSignal) {
    const aborted = AbortSignal.any([signal, this.lifetime.signal]);
    while (true) {
      aborted.throwIfAborted();
      if (ready()) return;
      await new Promise<void>((resolve, reject) => {
        const finish = () => {
          this.events.off('change', change);
          aborted.removeEventListener('abort', abort);
        };
        const change = () => { finish(); resolve(); };
        const abort = () => { finish(); reject(aborted.reason); };
        this.events.once('change', change);
        aborted.addEventListener('abort', abort, { once: true });
      });
    }
  }

  private send(selector: string, args: PlistRecord = {}) {
    this.lifetime.signal.throwIfAborted();
    const payload = propertyFrame({ __selector: selector, __argument: { ...args, WIRConnectionIdentifierKey: this.connectionId } });
    // The empty message lets older Web Inspector versions flush queued replies.
    return this.stream.write(Buffer.concat([payload, propertyFrame(' ')]));
  }

  private async register(id: string, info: PlistRecord) {
    const app = this.apps.get(id);
    let bundle = string(info.WIRApplicationBundleIdentifierKey) ?? app?.bundle;
    if (this.simulator && bundle?.startsWith('process-')) {
      // Some simulator apps are reported by executable name. Match the Inspector's PID to this simulator.
      const pid = Number(/^PID:(\d+)$/.exec(id)?.[1]);
      if (app?.bundle && !app.bundle.startsWith('process-')) bundle = app.bundle;
      else if (pid) {
        const apps = await simulatorProcesses(this.simulator,
          AbortSignal.any([AbortSignal.timeout(2000), this.lifetime.signal])).catch(() => []);
        bundle = apps.find(process => process.pid === pid)?.bundleId ?? bundle;
      }
    }
    this.apps.set(id, { bundle,
      name: string(info.WIRApplicationNameKey) ?? app?.name, pages: app?.pages ?? new Map() });
    if (app) return;
    await this.listApp(id);
  }

  private async listApp(id: string) {
    this.listing.add(id);
    await this.send('_rpc_forwardGetListing:', { WIRApplicationIdentifierKey: id });
  }

  private async read() {
    while (this.active) {
      const frame = await readProperty(this.stream, this.lifetime.signal);
      if (typeof frame === 'string') continue;
      const report = record(frame);
      const args = record(report.__argument ?? {});
      const id = string(args.WIRApplicationIdentifierKey);
      switch (report.__selector) {
        case '_rpc_reportConnectedApplicationList:': {
          const incoming = record(args.WIRApplicationDictionaryKey ?? {});
          for (const key of this.apps.keys()) {
            if (!Object.hasOwn(incoming, key)) { this.apps.delete(key); this.listing.delete(key); }
          }
          for (const [key, app] of Object.entries(incoming)) await this.register(key, record(app));
          this.appsReported = true;
          break;
        }
        case '_rpc_applicationConnected:':
        case '_rpc_applicationUpdated:':
          if (id) await this.register(id, args);
          break;
        case '_rpc_applicationDisconnected:':
          if (id) { this.apps.delete(id); this.listing.delete(id); }
          break;
        case '_rpc_applicationSentListing:': {
          const app = id ? this.apps.get(id) : undefined;
          if (!id || !app) break;
          app.pages = new Map();
          for (const raw of Object.values(record(args.WIRListingKey ?? {}))) {
            const page = record(raw);
            const pageId = page.WIRPageIdentifierKey;
            if (typeof pageId !== 'number' || !Number.isSafeInteger(pageId) || !pageTypes.has(String(page.WIRTypeKey))) continue;
            app.pages.set(pageId, { id: JSON.stringify([id, pageId]), appId: id, pageId, bundle: app.bundle,
              name: app.name, title: string(page.WIRTitleKey) ?? '', url: string(page.WIRURLKey) ?? '',
              connected: string(page.WIRConnectionIdentifierKey) });
          }
          this.listing.delete(id);
          break;
        }
        case '_rpc_applicationSentData:': {
          if (Buffer.isBuffer(args.WIRMessageDataKey) && typeof args.WIRDestinationKey === 'string') {
            const message = JSON.parse(args.WIRMessageDataKey.toString()) as ProtocolObject;
            this.events.emit('message', args.WIRDestinationKey, message);
          }
          continue;
        }
        default: continue;
      }
      this.events.emit('change');
    }
  }

  async launchSafari(signal: AbortSignal) {
    await this.send('_rpc_requestApplicationLaunch:', { WIRApplicationBundleIdentifierKey: safariBundle });
    await this.waitFor(() => [...this.apps.values()].some(app => app.bundle === safariBundle), signal);
  }

  attach(page: InspectorPage, session: string) {
    if (page.connected && page.connected !== this.connectionId)
      throw new Error('The Web Inspector target is already attached by another debugger.');
    return this.send('_rpc_forwardSocketSetup:', { ...this.address(page, session),
      WIRMessageDataTypeChunkSupportedKey: 0, WIRAutomaticallyPause: false });
  }

  detach(page: InspectorPage, session: string) {
    return this.send('_rpc_forwardDidClose:', this.address(page, session));
  }

  command(page: InspectorPage, session: string, message: ProtocolObject) {
    return this.send('_rpc_forwardSocketData:', { ...this.address(page, session),
      WIRSessionIdentifierKey: session, WIRSocketDataKey: Buffer.from(JSON.stringify(message)) });
  }

  private address(page: InspectorPage, session: string): PlistRecord {
    return { WIRApplicationIdentifierKey: page.appId, WIRPageIdentifierKey: page.pageId, WIRSenderKey: session };
  }
}

export async function holdIosInspectorAwake(phone: Phone, signal: AbortSignal) {
  while (!signal.aborted) {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
    let lock: Lockdown | undefined;
    let service: ByteStream | undefined;
    try {
      lock = await openLockdown(phone, deadline);
      service = await lock.service('com.apple.mobile.assertion_agent', deadline);
      await service.write(propertyFrame({ CommandKey: 'CommandCreateAssertion',
        AssertionTypeKey: 'PreventUserIdleSystemSleep', AssertionNameKey: 'Mearl Web Inspector', AssertionTimeoutKey: 30 }));
      if (record(await readProperty(service, deadline)).Error) return;
    } catch { return; }
    finally { service?.close(); lock?.close(); }
    await delay(15_000, undefined, { signal, ref: false }).catch(() => {});
  }
}
