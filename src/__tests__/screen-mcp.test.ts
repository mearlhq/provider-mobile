import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MobileScreenMcpServer,
  SCREEN_MIME_TYPE,
  SCREEN_RESOURCE_URI,
  SCREEN_WIDGET_SESSION_ID,
} from '../screen-mcp.js';
import { MobileScreenServer, type ScreenTargetController } from '../screen-server.js';

function fakePng(width: number, height: number): Buffer {
  const buf = Buffer.alloc(32, 1);
  Buffer.from('89504e470d0a1a0a', 'hex').copy(buf, 0);
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

const servers: MobileScreenServer[] = [];

afterEach(async () => {
  while (servers.length) {
    await servers.pop()!.dispose();
  }
});

describe('MobileScreenMcpServer', () => {
  it('exposes MCP App resource and Codex/Antigravity tool metadata', async () => {
    const mcp = new MobileScreenMcpServer({
      invoke: vi.fn(),
      htmlLoader: () => '<!doctype html><div>screen-ui</div>',
    });

    const init = await mcp.handleRpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } });
    expect(init?.result).toMatchObject({
      protocolVersion: '2025-11-25',
      capabilities: { tools: { listChanged: false }, resources: { listChanged: false } },
    });

    const listedTools = await mcp.handleRpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const tools = (listedTools?.result as { tools: Array<Record<string, any>> }).tools;
    expect(tools.map(tool => tool.name)).toEqual(['mobile_screen', 'mobile_screen_frame', 'mobile_screen_action']);
    expect(tools[0]._meta).toMatchObject({
      ui: { resourceUri: SCREEN_RESOURCE_URI },
      'com.google.antigravity/ui': { entrypoints: [{ type: 'aux_pane', title: 'Mobile Screen' }] },
      'openai/ui': { entrypoints: [{ type: 'thread' }] },
    });
    expect(tools[1]._meta).toEqual({ ui: { visibility: ['app'] } });
    expect(tools[2]._meta).toEqual({ ui: { visibility: ['app'] } });

    const resources = await mcp.handleRpc({ jsonrpc: '2.0', id: 3, method: 'resources/list' });
    expect(resources?.result).toMatchObject({
      resources: [{ uri: SCREEN_RESOURCE_URI, mimeType: SCREEN_MIME_TYPE }],
    });

    const read = await mcp.handleRpc({
      jsonrpc: '2.0', id: 4, method: 'resources/read', params: { uri: SCREEN_RESOURCE_URI },
    });
    expect(read?.result).toMatchObject({
      contents: [{
        uri: SCREEN_RESOURCE_URI,
        mimeType: SCREEN_MIME_TYPE,
        text: '<!doctype html><div>screen-ui</div>',
      }],
    });
  });

  it('handles empty device list gracefully when opened from an entrypoint with {}', async () => {
    const mcp = new MobileScreenMcpServer({
      invoke: vi.fn(async () => ({ browsers: [] })),
      htmlLoader: () => '<!doctype html>',
    });

    const opened = await mcp.handleRpc({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'mobile_screen', arguments: {} },
    });
    expect(opened?.result).toMatchObject({
      structuredContent: { status: 'empty', browserId: null, devices: [] },
      _meta: { 'openai/widgetSessionId': SCREEN_WIDGET_SESSION_ID },
    });
  });

  it('bridges mobile_screen, mobile_screen_frame, and mobile_screen_action to a live MobileScreenServer', async () => {
    const screenServer = new MobileScreenServer({ htmlLoader: () => '<!doctype html>' });
    servers.push(screenServer);

    const perform = vi.fn(async () => {});
    const controller: ScreenTargetController = {
      browserId: 'ios-native:sim123',
      title: 'iPhone 16 Pro screen',
      platform: 'ios',
      connection: 'simulator',
      targetKind: 'native',
      interactive: true,
      capabilities: { tap: true, drag: true, home: true, back: false },
      frameIntervalMs: 40,
      isConnected: () => true,
      capture: async () => ({ bytes: fakePng(1179, 2556), mimeType: 'image/png', width: 1179, height: 2556 }),
      perform,
    };
    const accessUrl = await screenServer.getAccessUrl(controller);

    const invoke = vi.fn(async (action: string) => {
      if (action === 'browser_list') {
        return {
          browsers: [{
            browserId: 'b_1234567890abcdef',
            name: controller.title,
            status: 'connected',
            provider: { id: 'mobile', name: 'Mobile' },
            operations: ['detach', 'access'],
            details: { platform: 'ios', connection: 'simulator' },
          }],
        };
      }
      if (action === 'get_browser_access_url') {
        return { browserAccess: { kind: 'mobile-screen', url: accessUrl, sensitive: true } };
      }
      throw new Error(`Unexpected action: ${action}`);
    });

    const mcp = new MobileScreenMcpServer({ invoke, htmlLoader: () => '<!doctype html>' });

    const opened = await mcp.handleRpc({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'mobile_screen', arguments: {} },
    });
    expect(opened?.result).toMatchObject({
      structuredContent: {
        browserId: 'b_1234567890abcdef',
        devices: [{ browserId: 'b_1234567890abcdef', name: controller.title }],
      },
      _meta: { 'openai/widgetSessionId': SCREEN_WIDGET_SESSION_ID },
    });

    const frame = await mcp.handleRpc({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'mobile_screen_frame', arguments: { browserId: 'b_1234567890abcdef', afterSeq: 0, waitMs: 800 } },
    });
    expect(frame?.result).toMatchObject({
      content: [],
      isError: false,
      structuredContent: {
        browserId: 'b_1234567890abcdef',
        status: 'live',
        frame: { mimeType: 'image/png', width: 1179, height: 2556 },
      },
    });

    const acted = await mcp.handleRpc({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'mobile_screen_action', arguments: { browserId: 'b_1234567890abcdef', action: 'home' } },
    });
    expect(acted?.result).toMatchObject({
      isError: false,
      structuredContent: { ok: true, browserId: 'b_1234567890abcdef' },
    });
    expect(perform).toHaveBeenCalledWith({ action: 'home' }, { width: 1179, height: 2556 }, expect.any(AbortSignal));
  });

  it('rejects non-localhost screen access URLs', async () => {
    const invoke = vi.fn(async (action: string) => {
      if (action === 'browser_list') {
        return {
          browsers: [{
            browserId: 'ios-native:bad',
            name: 'Bad',
            status: 'connected',
            providerId: 'mobile',
            operations: ['detach', 'access'],
          }],
        };
      }
      return { browserAccess: { kind: 'mobile-screen', url: 'https://evil.example/view?browser=a&token=b', sensitive: true } };
    });

    const mcp = new MobileScreenMcpServer({ invoke, htmlLoader: () => '<!doctype html>' });
    const frame = await mcp.handleRpc({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'mobile_screen_frame', arguments: { browserId: 'ios-native:bad' } },
    });
    expect(frame?.result).toMatchObject({ isError: true });
  });
});
