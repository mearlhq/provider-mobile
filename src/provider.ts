import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  createProviderServer,
  type BrowserProviderDefinition,
  type ProviderAction,
  type ProviderBrowser,
  type ProviderLaunchForm,
  type ProviderPackageMetadata,
  type ProviderStringSchema,
} from '@mearl/provider';
import { discoverPhones, phoneHelp, type Message, type Phone, type Platform } from './devices.js';
import { SafariActions } from './safari-actions.js';
import {
  openBrowserConnection,
  openDebugLink,
  probeLink,
  type BrowserConnection,
  type DebugLink,
} from './transport.js';

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
  version: string;
  mearl: { provider: ProviderPackageMetadata };
};
const metadata = manifest.mearl.provider;
const initialForm = metadata.browserType.launchForm!;
const deviceField = initialForm.inputSchema.properties.deviceId as ProviderStringSchema;
const supportedActions = [
  'browser_release',
  'tab_list',
  'page_navigate',
  'page_eval',
  'page_screenshot',
  'capture_checkpoint',
  'tab_checkpoint',
  'get_logs',
  'get_requests',
  'page_snapshot',
  'page_click',
  'page_type',
  'page_scroll',
  'page_wait',
] satisfies ProviderAction[];

const connectionLabels: Record<Phone['connection'], string> = {
  usb: 'USB',
  wifi: 'Wi-Fi',
  unknown: 'ADB',
};

const deviceState: Record<Phone['status'], Message | undefined> = {
  ready: undefined,
  unauthorized: { en: 'Allow debugging on the phone', zh: '请在手机上允许调试' },
  offline: { en: 'Device offline', zh: '设备离线' },
};

function option(phone: Phone) {
  const status = deviceState[phone.status];
  const label = `${phone.name} · ${connectionLabels[phone.connection]} · ${phone.id.slice(-8)}`;
  return {
    value: phone.id,
    label: status ? `${label} · ${status.zh}` : label,
    ...(status ? { disabled: true, locales: { en: { label: `${label} · ${status.en}` } } } : {}),
  };
}

function browserIdFor(platform: Platform, phone: Phone): string {
  const key = createHash('sha256').update(phone.id).digest('hex').slice(0, 20);
  return `${platform}:${key}`;
}

interface AttachedPhone {
  browser: ProviderBrowser;
  link?: DebugLink;
  connection?: BrowserConnection;
  safari?: SafariActions;
  cleanup?: Promise<void>;
  missedProbes: number;
}

const defaults = {
  discover: discoverPhones,
  openLink: openDebugLink,
  openConnection: openBrowserConnection,
  probe: probeLink,
};

export class MobileProvider {
  private readonly phones = new Map<string, AttachedPhone>();
  private readonly attaching = new Map<string, Promise<ProviderBrowser>>();
  private readonly shutdown = new AbortController();
  private timer?: ReturnType<typeof setInterval>;
  private monitoring = false;
  readonly server: ReturnType<typeof createProviderServer>;

  constructor(private readonly deps = defaults) {
    const definition: BrowserProviderDefinition = {
      descriptor: {
        providerId: metadata.providerId,
        name: metadata.name,
        protocolVersion: metadata.protocolVersion,
        version: manifest.version,
      },
      browserType: metadata.browserType,
      listBrowsers: () => this.list(),
      getLaunchForm: ({ variant }) => this.launchForm(variant === 'ios' ? 'ios' : 'android'),
      launch: ({ platform, deviceId }) =>
        this.attach(platform as Platform, deviceId as string | undefined),
      detach: async ({ browserId }) => {
        const entry = this.phones.get(browserId);
        if (!entry) throw new Error('Mobile browser is no longer attached.');
        await this.disconnect(entry, true);
        if (this.phones.get(browserId) === entry) this.phones.delete(browserId);
        this.publish();
        return { detached: true };
      },
      close: () => {
        throw new Error('Use browser_manage detach for an attached phone.');
      },
      handleAction: request => {
        const entry = this.phones.get(request.browserId);
        if (!entry?.connection || entry.browser.status !== 'connected')
          throw new Error('Phone disconnected. Reconnect it and attach again.');
        return entry.safari ? entry.safari.invoke(request) : entry.connection.invoke(request);
      },
    };
    this.server = createProviderServer({ definition });
  }

  async start(): Promise<void> {
    await this.server.start();
    this.publish();
    this.timer = setInterval(() => void this.checkConnections(), 3_000);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    this.shutdown.abort(new Error('Mobile Provider is shutting down.'));
    await Promise.allSettled(this.attaching.values());
    await Promise.allSettled([...this.phones.values()].map(entry => this.disconnect(entry)));
    this.phones.clear();
    await this.server.stop();
  }

  private list(): ProviderBrowser[] {
    return [...this.phones.values()].map(entry => entry.browser);
  }

  private publish(): void {
    this.server.updateBrowsers(this.list());
  }

  private async launchForm(platform: Platform): Promise<ProviderLaunchForm> {
    const { devices, problem } = await this.deps.discover(platform);
    const ready = devices.filter(phone => phone.status === 'ready');
    const message = problem?.message ?? (ready.length ? undefined : phoneHelp[platform]);
    return {
      ...initialForm,
      variant: platform,
      values: { platform },
      inputSchema: {
        ...initialForm.inputSchema,
        properties: {
          deviceId: {
            ...deviceField,
            options: devices.map(option),
            ...(ready.length === 1 ? { default: ready[0].id } : {}),
          },
        },
      },
      blocked: !ready.length,
      ...(message ? { message: message.zh, locales: { en: { message: message.en } } } : {}),
    };
  }

  private async attach(platform: Platform, deviceId?: string): Promise<ProviderBrowser> {
    const signal = this.shutdown.signal;
    signal.throwIfAborted();
    const { devices, problem } = await this.deps.discover(platform);
    signal.throwIfAborted();
    if (problem) throw new Error(`${problem.code}: ${problem.message.en}`);
    const ready = devices.filter(phone => phone.status === 'ready');
    const phone = deviceId ? devices.find(candidate => candidate.id === deviceId) : ready[0];
    if (!deviceId && ready.length > 1)
      throw new Error(
        `MULTIPLE_DEVICES: See mearl mobile --help for the ${platform} device query, then supply providerOptions.deviceId.`,
      );
    if (!phone || phone.status !== 'ready')
      throw new Error(
        `DEVICE_NOT_READY: ${deviceState[phone?.status ?? 'ready']?.en ?? phoneHelp[platform].en}`,
      );

    const browserId = browserIdFor(platform, phone);
    const currentAttach = this.attaching.get(browserId);
    if (currentAttach) return currentAttach;
    const existing = this.phones.get(browserId);
    if (existing?.browser.status === 'connected') return existing.browser;
    const attachment = this.connect(platform, phone, browserId, existing);
    this.attaching.set(browserId, attachment);
    try {
      return await attachment;
    } finally {
      this.attaching.delete(browserId);
    }
  }

  private async connect(
    platform: Platform,
    phone: Phone,
    browserId: string,
    previous?: AttachedPhone,
  ): Promise<ProviderBrowser> {
    if (previous) await this.disconnect(previous);
    const signal = this.shutdown.signal;
    const link = await this.deps.openLink(platform, phone, signal);
    let connection: BrowserConnection | undefined;
    try {
      connection = await this.deps.openConnection(link.endpoint, browserId, signal);
      signal.throwIfAborted();
      const browser: ProviderBrowser = {
        browserId,
        name: `${platform === 'android' ? 'Android Chrome' : 'iOS Safari'} · ${phone.name} · ${browserId.slice(-6)}`,
        status: 'connected',
        control: {
          kind: 'provider',
          capabilities: {
            actions: supportedActions,
            screenshot: 'native',
          },
        },
        ownership: 'attached',
        persistence: 'ephemeral',
        operations: ['detach'],
        details: { platform, connection: phone.connection },
      };
      const safari = platform === 'ios' ? new SafariActions(connection) : undefined;
      this.phones.set(browserId, { browser, link, connection, safari, missedProbes: 0 });
      this.publish();
      return browser;
    } catch (error) {
      await Promise.allSettled([connection?.dispose(), link.dispose()]);
      throw error;
    }
  }

  private async disconnect(entry: AttachedPhone, release = false): Promise<void> {
    if (entry.cleanup) return entry.cleanup;
    if (!entry.connection && !entry.link) return;
    const connection = entry.connection;
    entry.browser = { ...entry.browser, status: 'running_disconnected', control: { kind: 'none' } };
    const cleanup = async () => {
      if (release) {
        await connection
          ?.invoke({
            action: 'browser_release',
            data: {},
            deadline: Date.now() + 3_000,
          })
          .catch(() => {});
      }
      await connection?.dispose();
      entry.connection = undefined;
      entry.safari = undefined;
      await entry.link?.dispose();
      entry.link = undefined;
    };
    entry.cleanup = cleanup().finally(() => {
      entry.cleanup = undefined;
    });
    this.publish();
    return entry.cleanup;
  }

  private async checkConnections(): Promise<void> {
    if (this.monitoring || this.shutdown.signal.aborted) return;
    this.monitoring = true;
    try {
      await Promise.allSettled(
        [...this.phones.values()].map(async entry => {
          if (!entry.link || entry.browser.status !== 'connected') return;
          if (!entry.connection?.isAlive()) {
            await this.disconnect(entry);
            return;
          }
          const alive = await this.deps.probe(entry.link);
          if (alive) entry.missedProbes = 0;
          else if (++entry.missedProbes === 2) await this.disconnect(entry);
        }),
      );
    } finally {
      this.monitoring = false;
    }
  }
}
