import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  formatSnapshotNode, formatSnapshotWithLimits, PageActionDispatchUncertainError, PageActionPreconditionError,
  type SnapshotNodeBase,
} from '@mearl/browser-core';
import type { ProviderAction, ProviderActionContext } from '@mearl/provider';
import { executable, type Phone } from './devices.js';
import { nativeNumber, nativePng, waitForNative } from './native-actions.js';
import {
  buildOcrGroupNode, dedupeOcrBoxes, defaultOcrRunner, shouldRunNativeOcr,
  type OcrBox, type OcrMode, type OcrRect, type OcrRunner,
} from './native-ocr.js';
import { parseImageDimensions, type CapturedScreenImage, type ScreenActionRequest } from './screen-server.js';

const exec = promisify(execFile);
const tabId = 1;
const actions = [
  'browser_release', 'tab_list', 'page_snapshot', 'page_screenshot', 'page_click', 'page_drag',
  'page_scroll', 'page_press', 'page_type', 'page_wait', 'get_logs', 'run_actions',
] satisfies ProviderAction[];

const bundleName = /^[a-zA-Z][\w]*(\.[a-zA-Z0-9_]+)+$/;
type NativeMode = 'app' | 'screen';
type Point = { x: number; y: number };
type Rect = { left: number; top: number; right: number; bottom: number };
export type Hdc = (args: string[], signal: AbortSignal) => Promise<Buffer>;

export interface HarmonyNode {
  children: HarmonyNode[];
  path: string;
  type: string;
  name: string;
  value?: string;
  id: string;
  bundleName: string;
  rect?: Rect;
  enabled: boolean;
  focusable: boolean;
  focused: boolean;
  clickable: boolean;
  scrollable: boolean;
  checked?: boolean;
}

export interface HarmonyTree {
  nodes: HarmonyNode[];
}

const editableType = /(?:TextInput|TextArea|Search|RichEditor)$/i;

function readRect(raw = ''): Rect | undefined {
  const values = /^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/.exec(raw.trim());
  if (!values) return;
  const [left, top, right, bottom] = values.slice(1).map(Number);
  if ([left, top, right, bottom].every(Number.isSafeInteger) && left < right && top < bottom) {
    return { left, top, right, bottom };
  }
}

interface RawLayoutNode {
  attributes?: Record<string, unknown>;
  children?: RawLayoutNode[];
}

export function parseHarmonyLayout(jsonText: string): HarmonyTree {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (error) {
    throw new Error('HarmonyOS returned invalid layout JSON.', { cause: error });
  }
  let count = 0;
  const convert = (raw: RawLayoutNode, parentPath: string, index: number, depth: number): HarmonyNode => {
    if (++count > 10_000 || depth > 100) {
      throw new Error('Invalid HarmonyOS accessibility hierarchy.');
    }
    const attrs = raw.attributes ?? {};
    const str = (key: string) => (typeof attrs[key] === 'string' ? attrs[key] : '');
    const bool = (key: string) => attrs[key] === true || attrs[key] === 'true';
    const type = str('type');
    const text = str('text');
    const description = str('description') || str('accessibilityText') || str('hint');
    const editable = editableType.test(type);
    const path = `${parentPath}/${index}`;
    const children = Array.isArray(raw.children)
      ? raw.children.map((child, idx) => convert(child, path, idx, depth + 1))
      : [];
    return {
      children,
      path,
      type,
      name: (description || (!editable ? text : '') || '').slice(0, 1000),
      value: editable && !bool('password') ? text.slice(0, 1000) : undefined,
      id: str('id') || str('key'),
      bundleName: str('bundleName'),
      rect: readRect(str('bounds')),
      enabled: attrs.enabled === undefined ? true : bool('enabled'),
      focusable: bool('focusable'),
      focused: bool('focused'),
      clickable: bool('clickable'),
      scrollable: bool('scrollable'),
      checked: bool('checkable') ? bool('checked') : undefined,
    };
  };

  if (!parsed || typeof parsed !== 'object') {
    throw new Error('HarmonyOS returned an empty accessibility hierarchy.');
  }
  const root = parsed as RawLayoutNode;
  const nodes = Array.isArray(root.children) && !root.attributes
    ? root.children.map((child, idx) => convert(child, '', idx, 0))
    : [convert(root, '', 0, 0)];
  if (!nodes.length) {
    throw new Error('HarmonyOS returned an empty accessibility hierarchy.');
  }
  return { nodes };
}

function contains(rect: Rect, point: Point) {
  return point.x >= rect.left && point.x < rect.right && point.y >= rect.top && point.y < rect.bottom;
}

function center(rect: Rect): Point {
  return { x: Math.floor((rect.left + rect.right) / 2), y: Math.floor((rect.top + rect.bottom) / 2) };
}

function flatten(nodes: HarmonyNode[]): HarmonyNode[] {
  return nodes.flatMap(node => [node, ...flatten(node.children)]);
}

function role(node: HarmonyNode): string {
  if (editableType.test(node.type)) return 'textbox';
  if (/Checkbox/i.test(node.type)) return 'checkbox';
  if (/Radio/i.test(node.type)) return 'radio';
  if (/Toggle|Switch/i.test(node.type)) return 'switch';
  if (/Button/i.test(node.type)) return 'button';
  if (/Text$/i.test(node.type)) return 'text';
  if (/Image/i.test(node.type)) return 'img';
  if (/List|Scroll|Grid|Swiper/i.test(node.type) || node.scrollable) return 'scrollarea';
  return node.clickable ? 'button' : 'group';
}

function sameTarget(previous: HarmonyNode, node: HarmonyNode) {
  return previous.path === node.path && previous.bundleName === node.bundleName && previous.id === node.id &&
    previous.type === node.type && previous.name === node.name &&
    previous.rect?.left === node.rect?.left && previous.rect?.top === node.rect?.top &&
    previous.rect?.right === node.rect?.right && previous.rect?.bottom === node.rect?.bottom;
}

function quote(argument: string) {
  return "'" + argument.replaceAll("'", "'\\''") + "'";
}

// HarmonyOS key codes (OHOS KeyCode) and uitest named keys
const keyTokens: Record<string, string> = {
  back: 'Back',
  home: 'Home',
  systemhome: 'Home',
  power: 'Power',
  enter: '2054',
  return: '2054',
  escape: '2070',
  esc: '2070',
  backspace: '2055',
  delete: '2071',
  tab: '2049',
  space: '2050',
  ' ': '2050',
  arrowup: '2012',
  arrowdown: '2013',
  arrowleft: '2014',
  arrowright: '2015',
  pageup: '2068',
  pagedown: '2069',
  volumeup: '16',
  volumedown: '17',
  recents: '2076',
  app_switch: '2076',
};

const modifierTokens: Record<string, string> = {
  shift: '2047',
  ctrl: '2072',
  control: '2072',
  alt: '2045',
  meta: '2076',
};

function keyToken(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return;
  const name = raw.toLowerCase();
  if (/^[a-z]$/.test(name)) return String(2017 + (name.charCodeAt(0) - 97));
  if (/^\d$/.test(name)) return String(2000 + Number(name));
  return Object.hasOwn(keyTokens, name) ? keyTokens[name] : undefined;
}

function checkOptions(action: string, data: Record<string, unknown>, fields: string[]) {
  const extra = Object.keys(data).find(key => !['tabId', 'observe', 'diagnostics', ...fields].includes(key));
  if (extra) throw new PageActionPreconditionError(`${action}: ${extra} is unavailable for HarmonyOS App targets.`);
}

export class HarmonyNative {
  private readonly refs = new Map<string, HarmonyNode>();
  private readonly ocrRefs = new Map<string, OcrBox>();
  private sequence = 0;
  private ownedLaunch = false;
  private screenshotSize?: { width: number; height: number };
  readonly actions = actions;

  private constructor(
    readonly phone: Phone,
    readonly appId: string | undefined,
    private readonly call: Hdc,
    private readonly runOcr: OcrRunner = defaultOcrRunner,
  ) {}

  static async open(
    phone: Phone,
    appId: string | undefined,
    attachOnly: boolean,
    signal: AbortSignal,
    deadline?: number,
    mode: NativeMode = appId ? 'app' : 'screen',
    url?: string,
    runner?: Hdc,
    ocrRunner?: OcrRunner,
  ) {
    if (mode === 'app' && !appId) {
      throw new PageActionPreconditionError('Supply a HarmonyOS bundle name for App mode.');
    }
    if (appId && !bundleName.test(appId)) {
      throw new PageActionPreconditionError('Supply a HarmonyOS bundle name such as com.example.app.');
    }
    if (appId && mode === 'screen' && attachOnly) {
      throw new PageActionPreconditionError('Omit appId when attaching to the current HarmonyOS screen.');
    }
    const hdc: Hdc = runner ?? (async (args, abort) => (await exec(executable('harmony'), ['-t', phone.id, ...args], {
      signal: abort, maxBuffer: 48 * 1024 * 1024, windowsHide: true, encoding: 'buffer',
    })).stdout);
    const target = new HarmonyNative(phone, mode === 'app' ? appId : undefined, hdc, ocrRunner);
    const limited = target.limit(deadline, signal);
    if (appId && !attachOnly) {
      await target.launch(appId, limited, mode === 'app', url);
    }
    if (mode === 'app' && appId) {
      await target.assertForeground(limited);
    }
    return target;
  }

  get title() { return this.appId ?? 'HarmonyOS screen'; }
  get owned() { return this.ownedLaunch; }

  private limit(deadline?: number, signal?: AbortSignal) {
    const time = Math.min(60_000, (deadline ?? Date.now() + 20_000) - Date.now());
    if (time <= 0) throw new PageActionPreconditionError('The HarmonyOS action deadline passed before dispatch.');
    const timeout = AbortSignal.timeout(time);
    return signal ? AbortSignal.any([signal, timeout]) : timeout;
  }

  private async shell(command: string, signal: AbortSignal) {
    return (await this.call(['shell', command], signal)).toString('utf8');
  }

  private async foreground(signal: AbortSignal): Promise<string | undefined> {
    const output = await this.shell('aa dump -l', signal).catch(() => '');
    const foregroundSection = output.match(/state\s*#FOREGROUND[\s\S]*?(?=Mission ID|$)/i)?.[0] ?? output;
    const bundleMatch = /bundle\s+name\s*\[([^\]]+)\]/i.exec(foregroundSection)
      ?? /app\s+name\s*\[([^\]]+)\]/i.exec(foregroundSection);
    if (bundleMatch?.[1]) return bundleMatch[1].trim();
    const winDump = await this.shell("hidumper -s WindowManagerService -a '-a'", signal).catch(() => '');
    const focusMatch = /Focus\s+window:\s*(\d+)/i.exec(winDump);
    if (focusMatch) {
      const line = winDump.split(/\r?\n/).find(row => row.includes(focusMatch[1]) && bundleName.test(row.trim().split(/\s+/)[0] ?? ''));
      if (line) return line.trim().split(/\s+/)[0];
    }
    return undefined;
  }

  private async assertForeground(signal: AbortSignal): Promise<string | undefined> {
    const current = await this.foreground(signal);
    if (this.appId && current && current !== this.appId) {
      throw new PageActionPreconditionError(`Bring ${this.appId} to the foreground. Use the device screen target for system dialogs.`);
    }
    return current;
  }

  private async resolveMainAbility(appId: string, signal: AbortSignal): Promise<string> {
    const raw = await this.shell(`bm dump -n ${quote(appId)}`, signal).catch(() => '');
    const mainMatch = /"mainElementName"\s*:\s*"([^"]+)"/.exec(raw)
      ?? /"entryAbilityName"\s*:\s*"([^"]+)"/.exec(raw)
      ?? /"name"\s*:\s*"([^"]*Ability[^"]*)"/.exec(raw);
    return mainMatch?.[1] || 'EntryAbility';
  }

  private async launch(appId: string, signal: AbortSignal, own: boolean, url?: string) {
    if (url === undefined && own && await this.foreground(signal) === appId) return;
    const ability = await this.resolveMainAbility(appId, signal);
    const command = url !== undefined
      ? `aa start -b ${quote(appId)} -a ${quote(ability)} -U ${quote(url)}`
      : `aa start -b ${quote(appId)} -a ${quote(ability)}`;
    const result = await this.shell(command, signal);
    if (/error:|fail/i.test(result) && !/start ability successfully/i.test(result)) {
      throw new PageActionDispatchUncertainError(`HarmonyOS did not confirm launching ${appId}: ${result.trim()}`);
    }
    if (own) this.ownedLaunch = true;
  }

  async launchOnScreen(appId: string, deadline?: number, signal?: AbortSignal, url?: string) {
    if (!bundleName.test(appId)) throw new PageActionPreconditionError('Supply a HarmonyOS bundle name.');
    this.invalidate();
    await this.launch(appId, this.limit(deadline, signal), false, url);
  }

  async bringToForeground(attachOnly: boolean, deadline?: number, shutdown?: AbortSignal, url?: string) {
    if (!this.appId) throw new Error('This target does not represent a HarmonyOS App.');
    const signal = this.limit(deadline, shutdown);
    this.invalidate();
    if (!attachOnly) await this.launch(this.appId, signal, false, url);
    await this.assertForeground(signal);
  }

  async close(deadline?: number) {
    if (!this.ownedLaunch || !this.appId) {
      throw new PageActionPreconditionError('Use detach for this HarmonyOS target.');
    }
    const signal = this.limit(deadline);
    try {
      await this.shell(`aa force-stop ${quote(this.appId)}`, signal);
    } catch (error) {
      throw new PageActionDispatchUncertainError('HarmonyOS did not confirm stopping the App.', { cause: error });
    }
    this.ownedLaunch = false;
  }

  async alive() {
    try {
      const out = await this.shell('echo ok', AbortSignal.timeout(2500));
      return out.trim() === 'ok';
    } catch {
      return false;
    }
  }

  invalidate() {
    this.refs.clear();
    this.ocrRefs.clear();
    this.screenshotSize = undefined;
  }

  async dispose() {
    this.invalidate();
  }

  private async pullScreenshotPng(signal: AbortSignal): Promise<Buffer> {
    const remote = `/data/local/tmp/mearl-harmony-cap-${randomUUID()}.png`;
    const localDir = mkdtempSync(join(tmpdir(), 'mearl-harmony-'));
    const local = join(localDir, 'screen.png');
    try {
      await this.shell(`uitest screenCap -p ${remote}`, signal);
      await this.call(['file', 'recv', remote, local], signal);
      return readFileSync(local);
    } finally {
      rmSync(localDir, { recursive: true, force: true });
      await this.shell(`rm -f ${remote}`, AbortSignal.timeout(2000)).catch(() => {});
    }
  }

  async captureScreen(signal: AbortSignal): Promise<CapturedScreenImage> {
    const bytes = await this.pullScreenshotPng(signal);
    const meta = parseImageDimensions(bytes);
    if (!meta) throw new Error('The HarmonyOS device did not return a valid screenshot.');
    return { bytes, ...meta };
  }

  async performScreenAction(
    action: ScreenActionRequest,
    frameSize: { width: number; height: number } | undefined,
    signal: AbortSignal,
  ): Promise<void> {
    const resolveSize = async () => {
      if (frameSize && frameSize.width > 0 && frameSize.height > 0) return frameSize;
      return this.viewport(signal);
    };
    const clampPixel = (ratio: number, limit: number) =>
      Math.max(0, Math.min(limit - 1, Math.round(ratio * (limit - 1))));
    let command: string;
    if (action.action === 'home') {
      command = 'uitest uiInput keyEvent Home';
    } else if (action.action === 'back') {
      command = 'uitest uiInput keyEvent Back';
    } else if (action.action === 'tap') {
      const size = await resolveSize();
      command = `uitest uiInput click ${clampPixel(action.x, size.width)} ${clampPixel(action.y, size.height)}`;
    } else if (action.action === 'drag') {
      const size = await resolveSize();
      const fromX = clampPixel(action.fromX, size.width);
      const fromY = clampPixel(action.fromY, size.height);
      const toX = clampPixel(action.toX, size.width);
      const toY = clampPixel(action.toY, size.height);
      command = `uitest uiInput swipe ${fromX} ${fromY} ${toX} ${toY} 600`;
    } else {
      return;
    }
    this.invalidate();
    await this.shell(command, signal);
  }

  private async tree(signal: AbortSignal): Promise<HarmonyTree & { foreground?: string }> {
    const foreground = await this.assertForeground(signal);
    const file = `/data/local/tmp/mearl-harmony-ui-${randomUUID()}.json`;
    try {
      const raw = await this.shell(`uitest dumpLayout -p ${file} >/dev/null 2>&1 && cat ${file}`, signal);
      const parsed = parseHarmonyLayout(raw);
      return { ...parsed, foreground };
    } finally {
      await this.shell(`rm -f ${file}`, AbortSignal.timeout(2000)).catch(() => {});
    }
  }

  private async viewport(signal: AbortSignal): Promise<{ width: number; height: number }> {
    if (this.screenshotSize) return this.screenshotSize;
    const raw = await this.shell("hidumper -s RenderService -a 'screen'", signal).catch(() => '');
    const match = /(\d{3,4})\s*[x×]\s*(\d{3,4})/.exec(raw);
    if (match) return { width: Number(match[1]), height: Number(match[2]) };
    const tree = await this.tree(signal);
    const rootRect = tree.nodes[0]?.rect;
    if (rootRect) return { width: rootRect.right - rootRect.left, height: rootRect.bottom - rootRect.top };
    throw new PageActionPreconditionError('HarmonyOS did not report a screen size.');
  }

  private referenced(selector: unknown, tree: HarmonyTree) {
    const node = typeof selector === 'string' ? this.refs.get(selector) : undefined;
    if (!node) throw new PageActionPreconditionError('Use a current @eN from page_snapshot.');
    const current = flatten(tree.nodes).find(candidate => candidate.enabled && sameTarget(node, candidate));
    if (!current?.rect) throw new PageActionPreconditionError('The HarmonyOS control moved or changed. Take a fresh snapshot.');
    return { ...current, rect: current.rect };
  }

  private targetPoint(value: unknown, tree: HarmonyTree, size: { width: number; height: number }) {
    if (typeof value === 'string') {
      const ocr = this.ocrRefs.get(value);
      if (ocr) {
        return {
          x: Math.max(0, Math.min(size.width - 1, Math.round(ocr.cx * size.width))),
          y: Math.max(0, Math.min(size.height - 1, Math.round(ocr.cy * size.height))),
        };
      }
      return center(this.referenced(value, tree).rect);
    }
    if (!value || typeof value !== 'object' || !('x' in value) || !('y' in value) ||
        typeof value.x !== 'number' || typeof value.y !== 'number' || !Number.isFinite(value.x) || !Number.isFinite(value.y)) {
      throw new PageActionPreconditionError('Supply a HarmonyOS screen point or a current @eN.');
    }
    if (this.screenshotSize && (this.screenshotSize.width !== size.width || this.screenshotSize.height !== size.height)) {
      throw new PageActionPreconditionError('The HarmonyOS display changed since the screenshot. Take a fresh screenshot.');
    }
    return { x: Math.floor(value.x), y: Math.floor(value.y) };
  }

  private async uiInput(subcommand: string, signal: AbortSignal) {
    this.invalidate();
    try {
      const output = await this.shell(`uitest uiInput ${subcommand}`, signal);
      if (/error:|invalid|usage:/i.test(output)) {
        throw new Error(`HarmonyOS rejected uiInput: ${output.trim()}`);
      }
    } catch (error) {
      throw new PageActionDispatchUncertainError('HarmonyOS did not confirm input. Check the current screen before retrying.', { cause: error });
    }
  }

  private async snapshot(data: Record<string, unknown>, signal: AbortSignal) {
    const tree = await this.tree(signal);
    const maxNodes = nativeNumber(data.maxNodes, 'maxNodes', 200, 1000);
    const maxChars = nativeNumber(data.maxChars, 'maxChars', 24_000, 200_000);
    const maxDepth = nativeNumber(data.depth, 'depth', 15, 40);
    const ocrMode = (data.ocr ?? 'auto') as OcrMode;
    this.refs.clear();
    this.ocrRefs.clear();
    let count = 0;
    let textNodes = 0;
    let truncated = false;
    const axTextRects: OcrRect[] = [];
    const walk = (nodes: HarmonyNode[], depth: number): SnapshotNodeBase[] => {
      const result: SnapshotNodeBase[] = [];
      for (const node of nodes) {
        if (this.appId && node.bundleName && node.bundleName !== this.appId) continue;
        if (depth > maxDepth || count >= maxNodes) { truncated = true; break; }
        count++;
        if (node.name.trim() || node.value?.trim()) {
          textNodes++;
          if (node.rect) axTextRects.push(node.rect);
        }
        const ref = node.rect && node.enabled ? `@e${++this.sequence}` : undefined;
        if (ref) this.refs.set(ref, node);
        result.push({
          ref,
          role: role(node),
          name: node.name,
          value: node.value,
          disabled: !node.enabled,
          checked: node.checked,
          children: walk(node.children, depth + 1),
        });
      }
      return result;
    };
    const roots = walk(tree.nodes, 1);
    const warnings: string[] = [];
    let ocrCount = 0;
    if (shouldRunNativeOcr(ocrMode, count, textNodes) && count < maxNodes) {
      try {
        const bytes = await this.pullScreenshotPng(signal);
        const meta = parseImageDimensions(bytes);
        if (meta && meta.width > 0 && meta.height > 0) {
          const ocrRes = await this.runOcr(bytes, signal);
          if (ocrRes.warning && ocrMode === 'always') warnings.push(ocrRes.warning);
          const deduped = dedupeOcrBoxes(ocrRes.items, meta.width, meta.height, axTextRects);
          const built = buildOcrGroupNode(deduped, maxNodes - count, () => `@e${++this.sequence}`);
          if (built.group) {
            roots.push(built.group);
            ocrCount = built.refs.size;
            for (const [ref, box] of built.refs) this.ocrRefs.set(ref, box);
          }
          if (built.truncated) truncated = true;
        }
      } catch (error) {
        if (ocrMode === 'always') {
          warnings.push(`HarmonyOS OCR fallback failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    const lines: string[] = [];
    for (const root of roots) formatSnapshotNode(root, 0, lines);
    const result = formatSnapshotWithLimits(lines, { maxNodes, maxChars });
    const displayed = new Set(Array.from(result.snapshot.matchAll(/^\s*(@e\d+)\s/gm), match => match[1]));
    for (const ref of this.refs.keys()) if (!displayed.has(ref)) this.refs.delete(ref);
    for (const ref of this.ocrRefs.keys()) if (!displayed.has(ref)) this.ocrRefs.delete(ref);
    return {
      ...result,
      truncated: truncated || result.truncated,
      source: ocrCount > 0 ? 'ax+ocr' : 'ax',
      mode: 'full',
      ...(ocrCount > 0 ? { ocrCount } : {}),
      ...(warnings.length ? { warnings } : {}),
    };
  }

  async invoke({ action, data, deadline }: ProviderActionContext): Promise<unknown> {
    if (action === 'browser_release') { this.invalidate(); return { released: true }; }
    if (action === 'tab_list') {
      return { tabs: [{ id: tabId, tabId, title: this.title, url: '', kind: 'screen', appId: this.appId, active: true }] };
    }
    if (data.tabId !== tabId) throw new PageActionPreconditionError('Run tab_list to obtain the HarmonyOS screen tabId.');
    const signal = this.limit(deadline);
    switch (action) {
      case 'page_snapshot':
        checkOptions(action, data, ['mode', 'depth', 'maxNodes', 'maxChars', 'ocr']);
        if (data.mode !== undefined && data.mode !== 'full') {
          throw new PageActionPreconditionError('Native HarmonyOS snapshots support mode full.');
        }
        if (data.ocr !== undefined && data.ocr !== 'auto' && data.ocr !== 'always' && data.ocr !== 'off') {
          throw new PageActionPreconditionError('Native HarmonyOS snapshots support ocr of auto, always, or off.');
        }
        return this.snapshot(data, signal);
      case 'page_screenshot': {
        checkOptions(action, data, ['format']);
        if (data.format !== undefined && data.format !== 'png') {
          throw new PageActionPreconditionError('HarmonyOS screenshots use PNG.');
        }
        const bytes = await this.pullScreenshotPng(signal);
        const screenshot = nativePng(bytes, this.title);
        this.screenshotSize = screenshot.meta;
        return screenshot;
      }
      case 'page_wait': {
        checkOptions(action, data, ['selector', 'text', 'state', 'exact', 'time', 'timeout', 'interval']);
        const previous = typeof data.selector === 'string' ? this.refs.get(data.selector) : undefined;
        if (typeof data.selector === 'string' && !previous) throw new PageActionPreconditionError('Use a current @eN.');
        return waitForNative(data, signal, async () => {
          const tree = await this.tree(signal);
          return flatten(tree.nodes).map(node => ({
            text: [node.name, node.value ?? ''],
            visible: !!node.rect,
            referenced: !!previous && sameTarget(previous, node),
          }));
        });
      }
      case 'get_logs': {
        checkOptions(action, data, ['limit', 'level', 'filter']);
        const limit = nativeNumber(data.limit, 'limit', 100, 1000);
        const levelMap: Record<string, string> = {
          error: 'E,F', warn: 'W,E,F', info: 'I,W,E,F', log: 'D,I,W,E,F', all: 'D,I,W,E,F',
        };
        const level = typeof data.level === 'string' ? data.level.toLowerCase() : 'all';
        if (!Object.hasOwn(levelMap, level)) {
          throw new PageActionPreconditionError('get_logs level must be all, log, info, warn, or error.');
        }
        const filter = typeof data.filter === 'string' && data.filter ? data.filter.toLowerCase() : undefined;
        const raw = await this.shell(`hilog -x -L ${levelMap[level]}`, signal);
        const lines = raw.split(/\r?\n/).filter(line => line.trim());
        const filtered = filter ? lines.filter(line => line.toLowerCase().includes(filter)) : lines;
        const logs = filtered.slice(-limit).map(line => {
          const match = /^(\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}\.\d+)\s+(\d+)\s+\d+\s+([DIWEF])\s+([^:]+):\s*(.*)$/.exec(line);
          if (!match) return { level: 'log', text: line };
          const [, timestamp, pid, lvl, tag, text] = match;
          const mapped = lvl === 'E' || lvl === 'F' ? 'error' : lvl === 'W' ? 'warn' : lvl === 'I' ? 'info' : 'log';
          return { timestamp, level: mapped, source: tag.trim(), pid: Number(pid), text };
        });
        return { logs, total: logs.length, source: 'hilog' };
      }
      case 'page_press': {
        checkOptions(action, data, ['key', 'modifiers', 'pressMode']);
        const token = keyToken(data.key);
        const modifiers = data.modifiers ?? [];
        if (!token || !Array.isArray(modifiers) || modifiers.length > 2 ||
            modifiers.some(key => typeof key !== 'string' || !Object.hasOwn(modifierTokens, key.toLowerCase())) ||
            (data.pressMode !== undefined && !['auto', 'keyboard'].includes(String(data.pressMode)))) {
          throw new PageActionPreconditionError('Supply a supported HarmonyOS keyboard key and modifiers.');
        }
        const modTokens = [...new Set(modifiers.map(key => modifierTokens[String(key).toLowerCase()]))];
        await this.uiInput(`keyEvent ${[...modTokens, token].join(' ')}`, signal);
        return { pressed: true };
      }
      case 'page_type': {
        checkOptions(action, data, ['selector', 'text', 'clearFirst']);
        const { selector, text, clearFirst } = data;
        if (typeof text !== 'string' || text.length > 4000 ||
            (clearFirst !== undefined && typeof clearFirst !== 'boolean')) {
          throw new PageActionPreconditionError('Supply text (up to 4000 characters) and optional clearFirst boolean.');
        }
        const tree = await this.tree(signal);
        const nodes = flatten(tree.nodes);
        const field = selector === ':focus'
          ? nodes.find(node => node.focused && node.rect)
          : this.referenced(selector, tree);
        if (!field?.enabled || !field.rect) {
          throw new PageActionPreconditionError('Select an editable HarmonyOS field using @eN or :focus.');
        }
        const { x, y } = center(field.rect);
        if (clearFirst) {
          await this.uiInput(`click ${x} ${y}`, signal);
          await this.uiInput('keyEvent 2072 2017', signal); // Ctrl+A
          await this.uiInput('keyEvent 2055', signal); // Backspace
        }
        if (text) {
          await this.uiInput(`inputText ${x} ${y} ${quote(text)}`, signal);
        }
        return { typed: true, textLength: text.length };
      }
      case 'page_click':
      case 'page_drag':
      case 'page_scroll': {
        const tree = await this.tree(signal);
        const size = await this.viewport(signal);
        const viewport: Rect = { left: 0, top: 0, right: size.width, bottom: size.height };
        const inputPoint = (target: unknown) => {
          const point = this.targetPoint(target, tree, size);
          if (!contains(viewport, point)) throw new PageActionPreconditionError('The point is outside the HarmonyOS screen.');
          return point;
        };
        if (action === 'page_click') {
          checkOptions(action, data, ['selector', 'point', 'clickMode', 'longPress', 'clickCount']);
          if ((data.selector === undefined) === (data.point === undefined) ||
              (data.clickMode !== undefined && !['auto', 'touch'].includes(String(data.clickMode)))) {
            throw new PageActionPreconditionError('Supply a snapshot ref or a screen point for the HarmonyOS touch action.');
          }
          if (data.longPress !== undefined && typeof data.longPress !== 'boolean') {
            throw new PageActionPreconditionError('longPress must be a boolean.');
          }
          const longPress = data.longPress === true;
          const clickCount = data.clickCount === undefined ? 1 : nativeNumber(data.clickCount, 'clickCount', 1, 2);
          if (longPress && clickCount > 1) {
            throw new PageActionPreconditionError('longPress cannot be combined with clickCount > 1.');
          }
          const { x, y } = inputPoint(data.selector ?? data.point);
          if (longPress) {
            await this.uiInput(`longClick ${x} ${y}`, signal);
            return { clicked: true, longPress: true };
          }
          if (clickCount === 2) {
            await this.uiInput(`doubleClick ${x} ${y}`, signal);
            return { clicked: true, clickCount: 2 };
          }
          await this.uiInput(`click ${x} ${y}`, signal);
          return { clicked: true };
        }
        if (action === 'page_drag') {
          checkOptions(action, data, ['from', 'to', 'fingers', 'durationMs', 'dragMode']);
          if (data.dragMode !== undefined && !['auto', 'touch'].includes(String(data.dragMode))) {
            throw new PageActionPreconditionError('HarmonyOS drags use touch.');
          }
          if (data.fingers !== undefined) {
            if (!Array.isArray(data.fingers) || data.fingers.length < 2 || data.fingers.length > 5) {
              throw new PageActionPreconditionError('Multi-touch page_drag requires fingers with 2 to 5 { from, to } paths.');
            }
            throw new PageActionPreconditionError('HarmonyOS uitest uiInput CLI currently supports single-finger drags only.');
          }
          const from = inputPoint(data.from);
          const to = inputPoint(data.to);
          const duration = nativeNumber(data.durationMs, 'durationMs', 450, 2000);
          const dist = Math.hypot(to.x - from.x, to.y - from.y);
          const velocity = Math.max(200, Math.min(40000, Math.round((dist * 1000) / Math.max(100, duration))));
          await this.uiInput(`drag ${from.x} ${from.y} ${to.x} ${to.y} ${velocity}`, signal);
          return { dragged: true };
        }
        checkOptions(action, data, ['direction', 'selector', 'distance']);
        if (!['up', 'down', 'left', 'right'].includes(String(data.direction))) {
          throw new PageActionPreconditionError('Native HarmonyOS scroll supports up, down, left, or right.');
        }
        const area = data.selector === undefined ? viewport : this.referenced(data.selector, tree).rect;
        const horizontal = data.direction === 'left' || data.direction === 'right';
        let start: Point;
        let end: Point;
        let distance: number;
        if (horizontal) {
          start = { x: Math.floor(area.left + (area.right - area.left) * (data.direction === 'right' ? 0.8 : 0.2)), y: center(area).y };
          distance = Math.min(Math.floor((area.right - area.left) * 0.6), nativeNumber(data.distance, 'distance', 600, 10_000));
          end = { x: start.x + (data.direction === 'right' ? -distance : distance), y: start.y };
        } else {
          start = { x: center(area).x, y: Math.floor(area.top + (area.bottom - area.top) * (data.direction === 'down' ? 0.8 : 0.2)) };
          distance = Math.min(Math.floor((area.bottom - area.top) * 0.6), nativeNumber(data.distance, 'distance', 600, 10_000));
          end = { x: start.x, y: start.y + (data.direction === 'down' ? -distance : distance) };
        }
        if (!distance || !contains(viewport, start) || !contains(viewport, end)) {
          throw new PageActionPreconditionError('The HarmonyOS scroll area is outside the viewport.');
        }
        await this.uiInput(`swipe ${start.x} ${start.y} ${end.x} ${end.y} 1200`, signal);
        return { scrolled: true, direction: data.direction };
      }
      default:
        throw new PageActionPreconditionError(`${action} is unavailable for native HarmonyOS targets.`);
    }
  }
}
