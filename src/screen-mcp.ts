import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { invoke as defaultInvoke } from '@mearl/client';
import { loadPhoneScreenHtml, parseScreenAction, type ScreenPollResponse } from './screen-server.js';

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
  version: string;
};

export const SCREEN_MCP_VERSION = manifest.version;
export const SCREEN_RESOURCE_URI = `ui://mearl-mobile/screen-${SCREEN_MCP_VERSION}.html`;
export const SCREEN_MIME_TYPE = 'text/html;profile=mcp-app';
export const SCREEN_WIDGET_SESSION_ID = 'mearl-mobile-screen';
const SUPPORTED_PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const;

export const SCREEN_RESOURCE_META = {
  ui: {
    csp: { connectDomains: [] as string[], resourceDomains: [] as string[] },
    prefersBorder: false,
  },
  'openai/ui': {
    availableDisplayModes: ['fullscreen'],
    preferredDisplayMode: 'fullscreen',
  },
};

export interface MobileDeviceEntry {
  browserId: string;
  name: string;
  platform?: string;
  connection?: string;
}

interface ListedBrowser {
  browserId?: string;
  name?: string;
  status?: string;
  providerId?: string;
  provider?: { id?: string; name?: string };
  transport?: string;
  operations?: string[];
  details?: { platform?: string; connection?: string };
}

interface AccessEndpoint {
  origin: string;
  targetBrowserId: string;
  token: string;
}

export interface ScreenMcpDeps {
  invoke?: (action: string, data?: Record<string, unknown>, options?: { browser?: string; local?: boolean; timeoutSec?: number }) => Promise<unknown>;
  fetch?: typeof globalThis.fetch;
  htmlLoader?: () => string;
}

interface JsonRpcRequest {
  jsonrpc?: unknown;
  id?: string | number;
  method?: unknown;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
}

const TOOLS = [
  {
    name: 'mobile_screen',
    title: 'Mobile Screen',
    description:
      'Open or focus the live Mobile Screen panel for a connected Mearl Mobile device (Android or iOS). '
      + 'Pass an optional connected mobile browserId or device name; omit it to select automatically.',
    inputSchema: {
      type: 'object',
      properties: {
        browser: {
          type: 'string',
          description: 'Optional connected Mearl mobile browserId or device name.',
        },
      },
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    _meta: {
      ui: { resourceUri: SCREEN_RESOURCE_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'Mobile Screen' },
        ],
      },
      'openai/ui': {
        entrypoints: [{ type: 'thread' }],
      },
    },
  },
  {
    name: 'mobile_screen_frame',
    title: 'Mobile Screen Frame',
    description: 'Fetch the latest live frame for the Mobile Screen UI.',
    inputSchema: {
      type: 'object',
      properties: {
        browserId: { type: 'string' },
        afterSeq: { type: 'integer', minimum: 0 },
        waitMs: { type: 'integer', minimum: 0, maximum: 2500 },
      },
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  {
    name: 'mobile_screen_action',
    title: 'Mobile Screen Action',
    description: 'Send a user interaction from the Mobile Screen UI to the connected device.',
    inputSchema: {
      type: 'object',
      properties: {
        browserId: { type: 'string' },
        action: { type: 'string', enum: ['refresh', 'copy_screenshot', 'home', 'back', 'tap', 'drag'] },
        x: { type: 'number', minimum: 0, maximum: 1 },
        y: { type: 'number', minimum: 0, maximum: 1 },
        fromX: { type: 'number', minimum: 0, maximum: 1 },
        fromY: { type: 'number', minimum: 0, maximum: 1 },
        toX: { type: 'number', minimum: 0, maximum: 1 },
        toY: { type: 'number', minimum: 0, maximum: 1 },
        durationMs: { type: 'number', minimum: 80, maximum: 2000 },
      },
      required: ['action'],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
] as const;

function parseLocalAccessUrl(rawUrl: string): AccessEndpoint {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(parsed.hostname)) {
    throw new Error('Mobile screen access URL must target localhost over HTTP.');
  }
  const targetBrowserId = parsed.searchParams.get('browser');
  const token = parsed.searchParams.get('token');
  if (!targetBrowserId || !token) {
    throw new Error('Mobile screen access URL is missing browser or token parameters.');
  }
  return { origin: parsed.origin, targetBrowserId, token };
}

export class MobileScreenMcpServer {
  private readonly invoke: NonNullable<ScreenMcpDeps['invoke']>;
  private readonly fetchFn: typeof globalThis.fetch;
  private readonly htmlLoader: () => string;
  private readonly accessCache = new Map<string, AccessEndpoint>();
  private devicesCache?: { at: number; items: MobileDeviceEntry[] };

  constructor(deps: ScreenMcpDeps = {}) {
    this.invoke = deps.invoke ?? ((action, data, options) => defaultInvoke(action, data, options));
    this.fetchFn = deps.fetch ?? globalThis.fetch;
    this.htmlLoader = deps.htmlLoader ?? loadPhoneScreenHtml;
  }

  private async listMobileDevices(forceRefresh = false): Promise<MobileDeviceEntry[]> {
    const ttlMs = this.devicesCache?.items.length ? 15_000 : 3_000;
    if (!forceRefresh && this.devicesCache && Date.now() - this.devicesCache.at < ttlMs) {
      return this.devicesCache.items;
    }
    const result = await this.invoke('browser_list', {}, { local: true, timeoutSec: 10 }) as {
      browsers?: ListedBrowser[];
    };
    const browsers = Array.isArray(result?.browsers) ? result.browsers : [];
    const items = browsers
      .filter(item =>
        item.status === 'connected'
        && typeof item.browserId === 'string'
        && (item.provider?.id === 'mobile'
          || item.providerId === 'mobile'
          || item.browserId.startsWith('android')
          || item.browserId.startsWith('ios'))
        && item.operations?.includes('access') === true)
      .map(item => ({
        browserId: item.browserId!,
        name: item.name || item.browserId!,
        platform: item.details?.platform,
        connection: item.details?.connection,
      }));
    this.devicesCache = { at: Date.now(), items };
    return items;
  }

  private selectDevice(devices: MobileDeviceEntry[], selector?: string): MobileDeviceEntry | undefined {
    const trimmed = selector?.trim();
    if (!trimmed) return devices[0];
    return devices.find(item => item.browserId === trimmed)
      ?? devices.find(item => item.name === trimmed)
      ?? devices.find(item => item.browserId.includes(trimmed) || item.name.toLowerCase().includes(trimmed.toLowerCase()));
  }

  private async resolveEndpoint(browserId: string, forceRefresh = false): Promise<AccessEndpoint> {
    if (!forceRefresh) {
      const cached = this.accessCache.get(browserId);
      if (cached) return cached;
    }
    const result = await this.invoke('get_browser_access_url', {}, {
      browser: browserId,
      local: true,
      timeoutSec: 15,
    }) as { browserAccess?: { kind?: string; url?: string } };
    const url = result?.browserAccess?.url;
    if (!url || result?.browserAccess?.kind !== 'mobile-screen') {
      throw new Error('The selected device does not provide a Mearl Mobile live screen.');
    }
    const endpoint = parseLocalAccessUrl(url);
    this.accessCache.set(browserId, endpoint);
    return endpoint;
  }

  private async requestEndpoint<T>(
    browserId: string,
    call: (endpoint: AccessEndpoint) => Promise<Response>,
  ): Promise<T> {
    let lastError: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      const endpoint = await this.resolveEndpoint(browserId, attempt > 0);
      try {
        const response = await call(endpoint);
        if ((response.status === 401 || response.status === 404) && attempt === 0) {
          this.accessCache.delete(browserId);
          continue;
        }
        const body = await response.json().catch(() => ({})) as Record<string, unknown>;
        if (!response.ok) {
          const message = typeof body.error === 'string' ? body.error : `Screen request failed (${response.status}).`;
          throw new Error(message);
        }
        return body as T;
      } catch (error) {
        lastError = error;
        this.accessCache.delete(browserId);
        if (attempt === 0) continue;
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  private async handleOpenScreen(args: Record<string, unknown>) {
    const selector = typeof args.browser === 'string' ? args.browser.trim() : undefined;
    const devices = await this.listMobileDevices(true).catch(() => [] as MobileDeviceEntry[]);
    const chosen = this.selectDevice(devices, selector);
    if (!chosen) {
      const message = selector
        ? `No connected Mobile device matching "${selector}" was found in Mearl.`
        : 'No connected Mobile device is currently attached in Mearl. Attach an Android or iOS device first, then refresh the Mobile Screen panel.';
      return {
        content: [{ type: 'text', text: message }],
        structuredContent: {
          browserId: null,
          title: 'Mobile',
          status: 'empty',
          interactive: false,
          capabilities: { tap: false, drag: false, home: false, back: false },
          error: message,
          frame: null,
          devices,
        },
        _meta: { 'openai/widgetSessionId': SCREEN_WIDGET_SESSION_ID },
      };
    }

    let snapshot: Partial<ScreenPollResponse> = {};
    try {
      snapshot = await this.requestEndpoint<ScreenPollResponse>(chosen.browserId, endpoint => {
        const url = new URL('/frame', endpoint.origin);
        url.searchParams.set('browser', endpoint.targetBrowserId);
        url.searchParams.set('afterSeq', '0');
        url.searchParams.set('waitMs', '0');
        return this.fetchFn(url.toString(), {
          headers: { Authorization: `Bearer ${endpoint.token}` },
          signal: AbortSignal.timeout(5_000),
        });
      });
    } catch (error) {
      snapshot = {
        status: 'connecting',
        error: error instanceof Error ? error.message : String(error),
      };
    }

    return {
      content: [{
        type: 'text',
        text: `Opened live Mobile Screen for ${chosen.name} (${chosen.browserId}).`,
      }],
      structuredContent: {
        ...snapshot,
        browserId: chosen.browserId,
        title: snapshot.title ?? chosen.name,
        frame: null,
        devices,
      },
      _meta: { 'openai/widgetSessionId': SCREEN_WIDGET_SESSION_ID },
    };
  }

  private async handleFrame(args: Record<string, unknown>) {
    const requestedId = typeof args.browserId === 'string' && args.browserId.trim() ? args.browserId.trim() : undefined;
    const afterSeq = typeof args.afterSeq === 'number' && Number.isSafeInteger(args.afterSeq) && args.afterSeq >= 0
      ? args.afterSeq : 0;
    const waitMs = typeof args.waitMs === 'number' && Number.isSafeInteger(args.waitMs)
      ? Math.max(0, Math.min(2_500, args.waitMs)) : 350;

    const devices = await this.listMobileDevices().catch(() => [] as MobileDeviceEntry[]);
    const chosen = this.selectDevice(devices, requestedId);
    if (!chosen) {
      return {
        content: [],
        structuredContent: {
          browserId: null,
          title: 'Mobile',
          status: 'empty',
          interactive: false,
          capabilities: { tap: false, drag: false, home: false, back: false },
          error: 'No connected Mobile device found in Mearl.',
          frame: null,
          devices,
        },
        isError: false,
      };
    }

    let data: ScreenPollResponse;
    try {
      data = await this.requestEndpoint<ScreenPollResponse>(chosen.browserId, endpoint => {
        const url = new URL('/frame', endpoint.origin);
        url.searchParams.set('browser', endpoint.targetBrowserId);
        url.searchParams.set('afterSeq', String(afterSeq));
        url.searchParams.set('waitMs', String(waitMs));
        return this.fetchFn(url.toString(), {
          headers: { Authorization: `Bearer ${endpoint.token}` },
          signal: AbortSignal.timeout(waitMs + 5_000),
        });
      });
    } catch (error) {
      this.devicesCache = undefined;
      throw error;
    }

    if (data.status === 'disconnected') {
      this.devicesCache = undefined;
    }

    return {
      content: [],
      structuredContent: {
        ...data,
        browserId: chosen.browserId,
        devices,
      },
      isError: false,
    };
  }

  private async handleAction(args: Record<string, unknown>) {
    const requestedId = typeof args.browserId === 'string' && args.browserId.trim() ? args.browserId.trim() : undefined;
    const parsed = parseScreenAction(args);
    if (!parsed) {
      return {
        content: [{ type: 'text', text: 'Invalid screen action payload.' }],
        structuredContent: { ok: false, error: 'Invalid screen action payload.' },
        isError: true,
      };
    }

    const devices = await this.listMobileDevices(parsed.action === 'refresh').catch(() => [] as MobileDeviceEntry[]);
    const chosen = this.selectDevice(devices, requestedId);
    if (!chosen) {
      return {
        content: [{ type: 'text', text: 'No connected Mobile device found in Mearl.' }],
        structuredContent: { ok: false, status: 'empty', error: 'No connected Mobile device found in Mearl.', devices },
        isError: true,
      };
    }

    const data = await this.requestEndpoint<ScreenPollResponse & { ok?: boolean }>(chosen.browserId, endpoint => {
      const url = new URL('/action', endpoint.origin);
      url.searchParams.set('browser', endpoint.targetBrowserId);
      return this.fetchFn(url.toString(), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${endpoint.token}`,
        },
        body: JSON.stringify(parsed),
        signal: AbortSignal.timeout(15_000),
      });
    });

    return {
      content: [],
      structuredContent: {
        ...data,
        ok: true,
        browserId: chosen.browserId,
        devices,
      },
      isError: false,
    };
  }

  async handleRpc(request: JsonRpcRequest): Promise<JsonRpcResponse | null> {
    if (!request || typeof request !== 'object' || request.jsonrpc !== '2.0' || typeof request.method !== 'string') {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid JSON-RPC request.' } };
    }
    if (request.id === undefined) return null; // Notification
    const id = request.id;
    const params = request.params && typeof request.params === 'object' ? request.params : {};

    try {
      switch (request.method) {
        case 'initialize': {
          const offered = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
          const protocolVersion = (SUPPORTED_PROTOCOLS as readonly string[]).includes(offered)
            ? offered : SUPPORTED_PROTOCOLS[0];
          return {
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion,
              capabilities: {
                tools: { listChanged: false },
                resources: { listChanged: false },
              },
              serverInfo: { name: 'mearl-mobile-screen', version: SCREEN_MCP_VERSION },
              instructions:
                'Use mobile_screen to open the live Mobile Screen panel for an attached Mearl Android or iOS device. '
                + 'The panel is for visual display and direct user interaction; continue using Mearl CLI or tools for structured automation.',
            },
          };
        }
        case 'ping':
          return { jsonrpc: '2.0', id, result: {} };
        case 'tools/list':
          return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
        case 'resources/list':
          return {
            jsonrpc: '2.0',
            id,
            result: {
              resources: [{
                uri: SCREEN_RESOURCE_URI,
                name: 'Mearl Mobile Screen',
                title: 'Mobile Screen',
                mimeType: SCREEN_MIME_TYPE,
                _meta: SCREEN_RESOURCE_META,
              }],
            },
          };
        case 'resources/read': {
          const uri = typeof params.uri === 'string' ? params.uri : '';
          if (uri !== SCREEN_RESOURCE_URI) {
            return { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown resource URI: ${uri}` } };
          }
          const html = this.htmlLoader();
          return {
            jsonrpc: '2.0',
            id,
            result: {
              contents: [{
                uri: SCREEN_RESOURCE_URI,
                mimeType: SCREEN_MIME_TYPE,
                text: html,
                _meta: SCREEN_RESOURCE_META,
              }],
            },
          };
        }
        case 'tools/call': {
          const name = typeof params.name === 'string' ? params.name : '';
          const args = params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
            ? params.arguments as Record<string, unknown>
            : {};
          try {
            if (name === 'mobile_screen') {
              return { jsonrpc: '2.0', id, result: await this.handleOpenScreen(args) };
            }
            if (name === 'mobile_screen_frame') {
              return { jsonrpc: '2.0', id, result: await this.handleFrame(args) };
            }
            if (name === 'mobile_screen_action') {
              return { jsonrpc: '2.0', id, result: await this.handleAction(args) };
            }
            return { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool: ${name}` } };
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return {
              jsonrpc: '2.0',
              id,
              result: {
                content: [{ type: 'text', text: message }],
                structuredContent: { ok: false, error: message },
                isError: true,
              },
            };
          }
        }
        default:
          return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${request.method}` } };
      }
    } catch (error) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
      };
    }
  }

  runStdio(): void {
    const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
    let writeChain = Promise.resolve();
    const send = (response: JsonRpcResponse) => {
      const line = `${JSON.stringify(response)}\n`;
      writeChain = writeChain.then(() => new Promise<void>(resolve => {
        if (process.stdout.write(line)) resolve();
        else process.stdout.once('drain', resolve);
      }));
    };

    rl.on('line', line => {
      if (!line.trim()) return;
      let parsed: JsonRpcRequest;
      try {
        parsed = JSON.parse(line) as JsonRpcRequest;
      } catch {
        send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error.' } });
        return;
      }
      void this.handleRpc(parsed).then(response => {
        if (response) send(response);
      });
    });

    rl.on('close', () => {
      void writeChain.finally(() => process.exit(0));
    });
  }
}
