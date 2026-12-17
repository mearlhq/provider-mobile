import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { SaxesParser } from 'saxes';
import {
  formatSnapshotNode, formatSnapshotWithLimits, PageActionDispatchUncertainError, PageActionPreconditionError,
  type SnapshotNodeBase,
} from '@mearl/browser-core';
import type { ProviderAction, ProviderActionContext } from '@mearl/provider';
import { runAndroidTcpCommand } from './android-tcp.js';
import { executable, type Phone } from './devices.js';
import { nativeNumber, nativePng, waitForNative } from './native-actions.js';
import { parseImageDimensions, type CapturedScreenImage, type ScreenActionRequest } from './screen-server.js';

const exec = promisify(execFile);
const tabId = 1;
const actions = [
  'browser_release', 'tab_list', 'page_snapshot', 'page_screenshot', 'page_click', 'page_drag',
  'page_scroll', 'page_press', 'page_type', 'page_wait', 'run_actions',
] satisfies ProviderAction[];
const packageName = /^[a-zA-Z_][\w]*(\.[a-zA-Z_][\w]*)+$/;
const activityName = /^(\.[\w.$]+|[\w.]+)$/;
const categoryName = /^[A-Za-z][\w.]*$/;
type NativeMode = 'app' | 'screen';
type Point = { x: number; y: number };
type Rect = { left: number; top: number; right: number; bottom: number };
type Adb = (args: string[], signal: AbortSignal) => Promise<Buffer>;
/** Optional Android VIEW extras. Callers supply them; this provider does not map apps. */
export type AndroidUrlIntent = {
  activity?: string;
  categories?: string[];
};
interface Node {
  children: Node[];
  path: string;
  className: string;
  name: string;
  value?: string;
  id: string;
  packageId: string;
  rect?: Rect;
  enabled: boolean;
  focusable: boolean;
  focused: boolean;
  clickable: boolean;
  scrollable: boolean;
  checked?: boolean;
}
interface Tree { rotation: number; nodes: Node[] }

const editableClass = /(?:EditText|AutoCompleteTextView|SearchAutoComplete)$/;

function readRect(raw = ''): Rect | undefined {
  const values = /^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/.exec(raw);
  if (!values) return;
  const [left, top, right, bottom] = values.slice(1).map(Number);
  if ([left, top, right, bottom].every(Number.isSafeInteger) && left < right && top < bottom) return { left, top, right, bottom };
}
export function parseAndroidHierarchy(xml: string): Tree {
  const parser = new SaxesParser();
  const nodes: Node[] = [];
  const parents: Node[] = [];
  let rotation: number | undefined;
  let count = 0;
  parser.on('doctype', () => { throw new Error('Unexpected DTD in Android accessibility dump.'); });
  parser.on('opentag', ({ name, attributes: a }) => {
    if (name === 'hierarchy') {
      if (rotation !== undefined || !/^[0-3]$/.test(a.rotation ?? '')) throw new Error('Invalid Android accessibility rotation.');
      rotation = Number(a.rotation);
      return;
    }
    if (name !== 'node' || rotation === undefined || ++count > 10_000 || parents.length > 100)
      throw new Error('Invalid Android accessibility hierarchy.');
    const siblings = parents.at(-1)?.children ?? nodes;
    const editable = editableClass.test(a.class ?? '');
    const node: Node = {
      children: [], path: `${parents.at(-1)?.path ?? ''}/${siblings.length}`, className: a.class ?? '',
      name: (a['content-desc'] || (!editable && a.text) || '').slice(0, 1000),
      value: editable && a.password !== 'true' ? a.text?.slice(0, 1000) : undefined,
      id: a['resource-id'] ?? '', packageId: a.package ?? '', rect: readRect(a.bounds),
      enabled: a.enabled === 'true', focusable: a.focusable === 'true', focused: a.focused === 'true',
      clickable: a.clickable === 'true', scrollable: a.scrollable === 'true',
      checked: a.checkable === 'true' ? a.checked === 'true' : undefined,
    };
    siblings.push(node);
    parents.push(node);
  });
  parser.on('closetag', ({ name }) => { if (name === 'node') parents.pop(); });
  parser.write(xml).close();
  if (rotation === undefined || !nodes.length) throw new Error('Android returned an empty accessibility hierarchy.');
  return { rotation, nodes };
}

function contains(rect: Rect, point: Point) {
  return point.x >= rect.left && point.x < rect.right && point.y >= rect.top && point.y < rect.bottom;
}
function center(rect: Rect): Point {
  return { x: Math.floor((rect.left + rect.right) / 2), y: Math.floor((rect.top + rect.bottom) / 2) };
}
function flatten(nodes: Node[]): Node[] {
  return nodes.flatMap(node => [node, ...flatten(node.children)]);
}
function role(node: Node): string {
  if (editableClass.test(node.className)) return 'textbox';
  if (/CheckBox$/.test(node.className)) return 'checkbox';
  if (/RadioButton$/.test(node.className)) return 'radio';
  if (/Switch$/.test(node.className)) return 'switch';
  if (/Button$/.test(node.className)) return 'button';
  if (/TextView$/.test(node.className)) return 'text';
  if (/ImageView$/.test(node.className)) return 'img';
  return node.scrollable ? 'scrollarea' : node.clickable ? 'button' : 'group';
}
function sameTarget(previous: Node, node: Node) {
  return previous.path === node.path && previous.packageId === node.packageId && previous.id === node.id &&
    previous.className === node.className && previous.name === node.name &&
    previous.rect?.left === node.rect?.left && previous.rect?.top === node.rect?.top &&
    previous.rect?.right === node.rect?.right && previous.rect?.bottom === node.rect?.bottom;
}
function quote(argument: string) { return "'" + argument.replaceAll("'", "'\\''") + "'"; }
function commandOutput(error: unknown) {
  if (!error || typeof error !== 'object') return String(error ?? '');
  const { stdout, stderr, message } = error as { stdout?: unknown; stderr?: unknown; message?: unknown };
  return [stdout, stderr, message].map(part =>
    Buffer.isBuffer(part) ? part.toString('utf8') : typeof part === 'string' ? part : '').join('\n');
}
function rejectedUrlLaunch(output: string) {
  if (!/unable to resolve Intent|No activity found|not exported/i.test(output)) return;
  return new PageActionPreconditionError(
    'No exported activity in this app accepts the URL. Pass a link an exported activity handles, or supply activity.',
  );
}
export function resolveAndroidActivity(appId: string, activity: string) {
  if (/^[\w.]+\/[\w.$]+$/.test(activity)) {
    const pkg = activity.slice(0, activity.indexOf('/'));
    if (pkg !== appId) throw new PageActionPreconditionError('activity must belong to the launched Android package.');
    return activity;
  }
  if (!activityName.test(activity)) {
    throw new PageActionPreconditionError('Supply activity as package/class or a class name in the launched package.');
  }
  return `${appId}/${activity}`;
}
export function resolveAndroidCategory(category: string) {
  if (!categoryName.test(category)) throw new PageActionPreconditionError('Supply a valid Android intent category.');
  return category.includes('.') ? category : `android.intent.category.${category}`;
}
function androidUrlIntent(appId: string, url: string, intent?: AndroidUrlIntent) {
  const parts = [`-a android.intent.action.VIEW -d ${quote(url)}`];
  for (const category of intent?.categories ?? []) parts.push(`-c ${quote(resolveAndroidCategory(category))}`);
  if (intent?.activity !== undefined) parts.push(`-n ${quote(resolveAndroidActivity(appId, intent.activity))}`);
  else parts.push(`-p ${appId}`);
  return parts.join(' ');
}
function readAndroidUrlIntent(intent?: AndroidUrlIntent) {
  if (!intent) return;
  if (intent.activity !== undefined) {
    if (typeof intent.activity !== 'string' || !intent.activity.trim())
      throw new PageActionPreconditionError('activity must be a non-empty string.');
  }
  if (intent.categories !== undefined) {
    if (!Array.isArray(intent.categories) || intent.categories.length === 0 || intent.categories.length > 8)
      throw new PageActionPreconditionError('categories must be a non-empty array of at most 8 strings.');
    for (const category of intent.categories) {
      if (typeof category !== 'string' || !category.trim())
        throw new PageActionPreconditionError('Each intent category must be a non-empty string.');
    }
  }
  if (intent.activity === undefined && intent.categories === undefined) return;
  return {
    ...(intent.activity !== undefined ? { activity: intent.activity.trim() } : {}),
    ...(intent.categories !== undefined ? { categories: intent.categories.map(category => category.trim()) } : {}),
  };
}

const keyCodes: Record<string, number> = {
  enter: 66, return: 66, escape: 111, esc: 111, back: 4, backspace: 67, delete: 112, tab: 61,
  space: 62, ' ': 62, arrowup: 19, arrowdown: 20, arrowleft: 21, arrowright: 22,
  home: 122, end: 123, pageup: 92, pagedown: 93,
};
function keyCode(raw: unknown) {
  if (typeof raw !== 'string') return;
  const name = raw.toLowerCase();
  if (/^[a-z]$/.test(name)) return name.charCodeAt(0) - 68;
  if (/^\d$/.test(name)) return Number(name) + 7;
  return Object.hasOwn(keyCodes, name) ? keyCodes[name] : undefined;
}
const modifierCodes: Record<string, number> = { shift: 59, alt: 57, control: 113, ctrl: 113, meta: 117 };

function checkOptions(action: string, data: Record<string, unknown>, fields: string[]) {
  const extra = Object.keys(data).find(key => !['tabId', 'observe', 'diagnostics', ...fields].includes(key));
  if (extra) throw new PageActionPreconditionError(`${action}: ${extra} is unavailable for Android App targets.`);
}

export class AndroidNative {
  private readonly refs = new Map<string, Node>();
  private sequence = 0;
  private ownerPid?: string;
  private screenshotSize?: { width: number; height: number };
  private sdkVersion?: number | null;
  readonly actions = actions;

  private constructor(
    readonly phone: Phone, readonly appId: string | undefined, private readonly call: Adb,
  ) {}

  static async open(phone: Phone, appId: string | undefined, attachOnly: boolean,
    signal: AbortSignal, deadline?: number, mode: NativeMode = appId ? 'app' : 'screen',
    url?: string, intentOrRun?: AndroidUrlIntent | Adb, run?: Adb) {
    if (mode === 'app' && !appId) throw new PageActionPreconditionError('Supply an Android application package for App mode.');
    if (appId && !packageName.test(appId)) throw new PageActionPreconditionError('Supply an Android package name such as com.example.app.');
    if (appId && mode === 'screen' && attachOnly)
      throw new PageActionPreconditionError('Omit appId when attaching to the current Android screen.');
    const intent = typeof intentOrRun === 'function' ? undefined : intentOrRun;
    const runner = typeof intentOrRun === 'function' ? intentOrRun : run;
    const urlIntent = readAndroidUrlIntent(intent);
    if (urlIntent && url === undefined)
      throw new PageActionPreconditionError('activity and categories require url when launching an Android App.');
    const adb: Adb = runner ?? (phone.host
      ? (args, abort) => runAndroidTcpCommand(phone.host!, args, abort)
      : (async (args, abort) => (await exec(executable('android'), ['-s', phone.id, ...args], {
        signal: abort, maxBuffer: 48 * 1024 * 1024, windowsHide: true, encoding: 'buffer',
      })).stdout));
    const target = new AndroidNative(phone, mode === 'app' ? appId : undefined, adb);
    const limited = target.limit(deadline, signal);
    if (appId && !attachOnly) await target.launch(appId, limited, mode === 'app', url, urlIntent);
    await target.assertForeground(limited);
    return target;
  }

  get title() { return this.appId ?? 'Android screen'; }
  get owned() { return this.ownerPid !== undefined; }
  private limit(deadline?: number, signal?: AbortSignal) {
    const time = Math.min(60_000, (deadline ?? Date.now() + 20_000) - Date.now());
    if (time <= 0) throw new PageActionPreconditionError('The Android action deadline passed before dispatch.');
    const timeout = AbortSignal.timeout(time);
    return signal ? AbortSignal.any([signal, timeout]) : timeout;
  }
  private async shell(command: string, signal: AbortSignal) {
    return (await this.call(['shell', command], signal)).toString('utf8');
  }
  private async foreground(signal: AbortSignal) {
    const parse = (output: string) =>
      /^\s*mCurrentFocus=Window\{[^\n]*?\bu\d+\s+([\w.]+)\//m.exec(output)?.[1];
    // Android 11+ prints mCurrentFocus under `dumpsys window displays`; older releases use `windows`.
    const displays = await this.shell('dumpsys window displays', signal).catch(() => '');
    const match = parse(displays);
    if (match) return match;
    return parse(await this.shell('dumpsys window windows', signal));
  }
  private async assertForeground(signal: AbortSignal) {
    const current = await this.foreground(signal);
    if (!current) throw new PageActionPreconditionError('Unlock Android and open a normal foreground window.');
    if (this.appId && current !== this.appId)
      throw new PageActionPreconditionError(`Bring ${this.appId} to the foreground. Use the device screen target for system dialogs.`);
    return current;
  }
  private async getSdkVersion(signal: AbortSignal): Promise<number | null> {
    if (this.sdkVersion !== undefined) return this.sdkVersion;
    const raw = (await this.shell('getprop ro.build.version.sdk', signal).catch(() => '')).trim();
    this.sdkVersion = /^\d+$/.test(raw) ? Number(raw) : null;
    return this.sdkVersion;
  }
  private async getPid(appId: string, signal: AbortSignal) {
    const output = await this.shell(`pidof ${appId} || true`, signal);
    return /^\d+$/.test(output.trim()) ? output.trim() : undefined;
  }
  private async launch(appId: string, signal: AbortSignal, own: boolean, url?: string, intent?: AndroidUrlIntent) {
    if (url === undefined && own && await this.foreground(signal) === appId) return;
    const previous = await this.getPid(appId, signal);
    let command: string;
    if (url !== undefined) {
      command = androidUrlIntent(appId, url, intent);
    } else {
      if (intent) throw new PageActionPreconditionError('activity and categories require url when launching an Android App.');
      const resolved = await this.shell(`cmd package resolve-activity --brief --user current -a android.intent.action.MAIN -c android.intent.category.LAUNCHER ${appId}`, signal);
      const component = resolved.split(/\r?\n/).map(line => line.trim()).find(line =>
        line.startsWith(`${appId}/`) && /^[\w.]+\/[\w.$]+$/.test(line));
      if (!component) throw new PageActionPreconditionError('No launchable main activity was found for this Android package.');
      command = `-n ${quote(component)}`;
    }
    let result: string;
    try {
      result = await this.shell(`am start -W --user current ${command}`, signal);
    } catch (error) {
      const rejected = url !== undefined ? rejectedUrlLaunch(commandOutput(error)) : undefined;
      throw rejected ?? error;
    }
    if (!/^Status:\s*ok\s*$/m.test(result)) {
      const rejected = url !== undefined ? rejectedUrlLaunch(result) : undefined;
      throw rejected ?? new PageActionDispatchUncertainError('Android did not confirm launching the App.');
    }
    if (own && !previous && /^LaunchState:\s*COLD\s*$/mi.test(result)) this.ownerPid = await this.getPid(appId, signal);
  }

  async launchOnScreen(appId: string, deadline?: number, signal?: AbortSignal, url?: string, intent?: AndroidUrlIntent) {
    if (!packageName.test(appId)) throw new PageActionPreconditionError('Supply an Android package name.');
    const urlIntent = readAndroidUrlIntent(intent);
    if (urlIntent && url === undefined)
      throw new PageActionPreconditionError('activity and categories require url when launching an Android App.');
    this.invalidate();
    await this.launch(appId, this.limit(deadline, signal), false, url, urlIntent);
  }
  async bringToForeground(attachOnly: boolean, deadline?: number, shutdown?: AbortSignal, url?: string, intent?: AndroidUrlIntent) {
    if (!this.appId) throw new Error('This target does not represent an Android App.');
    const urlIntent = readAndroidUrlIntent(intent);
    if (urlIntent && url === undefined)
      throw new PageActionPreconditionError('activity and categories require url when launching an Android App.');
    const signal = this.limit(deadline, shutdown);
    this.invalidate();
    if (!attachOnly) await this.launch(this.appId, signal, false, url, urlIntent);
    await this.assertForeground(signal);
  }
  async close(deadline?: number) {
    if (!this.ownerPid || !this.appId) throw new PageActionPreconditionError('Use detach for this Android target.');
    const signal = this.limit(deadline);
    if (await this.getPid(this.appId, signal) !== this.ownerPid)
      throw new PageActionPreconditionError('The launched Android process changed. Use detach.');
    await this.assertForeground(signal);
    try { await this.shell(`am force-stop --user current ${this.appId}`, signal); }
    catch (error) { throw new PageActionDispatchUncertainError('Android did not confirm stopping the App.', { cause: error }); }
    if (await this.getPid(this.appId, signal))
      throw new PageActionDispatchUncertainError('The Android App still has a process after stop.');
  }
  async alive() { return (await this.call(['get-state'], AbortSignal.timeout(2500))).toString().trim() === 'device'; }
  invalidate() { this.refs.clear(); this.screenshotSize = undefined; }
  async dispose() { this.invalidate(); }

  async captureScreen(signal: AbortSignal): Promise<CapturedScreenImage> {
    const bytes = await this.call(['exec-out', 'screencap', '-p'], signal);
    const meta = parseImageDimensions(bytes);
    if (!meta) throw new Error('The Android device did not return a valid screenshot.');
    return { bytes, ...meta };
  }

  async performScreenAction(
    action: ScreenActionRequest,
    frameSize: { width: number; height: number } | undefined,
    signal: AbortSignal,
  ): Promise<void> {
    const resolveSize = async () => {
      if (frameSize && frameSize.width > 0 && frameSize.height > 0) return frameSize;
      const size = await this.shell('wm size', signal);
      const match = [...size.matchAll(/(?:Override|Physical) size:\s*(\d+)x(\d+)/g)].at(-1);
      if (!match) throw new Error('Android did not report a screen size.');
      return { width: Number(match[1]), height: Number(match[2]) };
    };
    const clampPixel = (ratio: number, limit: number) =>
      Math.max(0, Math.min(limit - 1, Math.round(ratio * (limit - 1))));
    let command: string;
    if (action.action === 'home') {
      command = 'keyevent 3';
    } else if (action.action === 'back') {
      command = 'keyevent 4';
    } else if (action.action === 'tap') {
      const size = await resolveSize();
      command = `tap ${clampPixel(action.x, size.width)} ${clampPixel(action.y, size.height)}`;
    } else if (action.action === 'drag') {
      const size = await resolveSize();
      const duration = Math.round(Math.max(80, Math.min(2000, action.durationMs ?? 350)));
      command = `swipe ${clampPixel(action.fromX, size.width)} ${clampPixel(action.fromY, size.height)} `
        + `${clampPixel(action.toX, size.width)} ${clampPixel(action.toY, size.height)} ${duration}`;
    } else {
      return;
    }
    this.invalidate();
    const output = await this.shell(`input ${command}`, signal);
    if (/exception|error|usage:|unknown command/i.test(output)) {
      throw new Error('Android rejected the input command.');
    }
  }

  private async tree(signal: AbortSignal) {
    const foreground = await this.assertForeground(signal);
    const file = `/data/local/tmp/mearl-ui-${randomUUID()}.xml`;
    try {
      const xml = await this.shell(`trap 'rm -f ${file}' EXIT; uiautomator dump ${file} >&2 && cat ${file}`, signal);
      if (await this.assertForeground(signal) !== foreground)
        throw new PageActionPreconditionError('The Android foreground window changed. Take a fresh snapshot.');
      const tree = parseAndroidHierarchy(xml);
      if (!tree.nodes.some(node => node.packageId === foreground))
        throw new PageActionPreconditionError('Android reported a different accessibility window. Close any overlay and retry.');
      return { ...tree, foreground };
    } finally {
      await this.shell(`rm -f ${file}`, AbortSignal.timeout(2000)).catch(() => {});
    }
  }
  private async viewport(tree: Tree, signal: AbortSignal): Promise<Rect> {
    const size = await this.shell('wm size', signal);
    const match = [...size.matchAll(/(?:Override|Physical) size:\s*(\d+)x(\d+)/g)].at(-1);
    if (!match) throw new PageActionPreconditionError('Android did not report a screen size.');
    const width = Number(match[tree.rotation % 2 ? 2 : 1]);
    const height = Number(match[tree.rotation % 2 ? 1 : 2]);
    return { left: 0, top: 0, right: width, bottom: height };
  }
  private referenced(selector: unknown, tree: Tree, foreground: string) {
    const node = typeof selector === 'string' ? this.refs.get(selector) : undefined;
    if (!node) throw new PageActionPreconditionError('Use a current @eN from page_snapshot.');
    const current = flatten(tree.nodes).find(candidate =>
      candidate.enabled && candidate.packageId === foreground && sameTarget(node, candidate));
    if (!current?.rect) throw new PageActionPreconditionError('The Android control moved or changed. Take a fresh snapshot.');
    return { ...current, rect: current.rect };
  }
  private targetPoint(value: unknown, tree: Tree, foreground: string, viewport: Rect) {
    if (typeof value === 'string') return center(this.referenced(value, tree, foreground).rect);
    if (!value || typeof value !== 'object' || !('x' in value) || !('y' in value) ||
        typeof value.x !== 'number' || typeof value.y !== 'number' || !Number.isFinite(value.x) || !Number.isFinite(value.y))
      throw new PageActionPreconditionError('Supply an Android screen point or a current @eN.');
    if (this.screenshotSize && (this.screenshotSize.width !== viewport.right || this.screenshotSize.height !== viewport.bottom))
      throw new PageActionPreconditionError('The Android display changed since the screenshot. Take a fresh screenshot.');
    return { x: Math.floor(value.x), y: Math.floor(value.y) };
  }
  private async input(command: string, foreground: string, signal: AbortSignal) {
    if (await this.assertForeground(signal) !== foreground)
      throw new PageActionPreconditionError('The Android foreground window changed before the action.');
    this.invalidate();
    try {
      const output = await this.shell(`input ${command}`, signal);
      if (/exception|error|usage:|unknown command/i.test(output)) throw new Error('Android rejected the input command.');
    } catch (error) {
      throw new PageActionDispatchUncertainError('Android did not confirm input. Check the current screen before retrying.', { cause: error });
    }
  }
  private async snapshot(data: Record<string, unknown>, signal: AbortSignal) {
    const tree = await this.tree(signal);
    const maxNodes = nativeNumber(data.maxNodes, 'maxNodes', 200, 1000);
    const maxChars = nativeNumber(data.maxChars, 'maxChars', 24_000, 200_000);
    const maxDepth = nativeNumber(data.depth, 'depth', 15, 40);
    this.refs.clear();
    let count = 0;
    let truncated = false;
    const walk = (nodes: Node[], depth: number): SnapshotNodeBase[] => {
      const result: SnapshotNodeBase[] = [];
      for (const node of nodes) {
        if (this.appId && node.packageId !== this.appId) continue;
        if (depth > maxDepth || count >= maxNodes) { truncated = true; break; }
        count++;
        const ref = node.rect && node.enabled && node.packageId === tree.foreground ? `@e${++this.sequence}` : undefined;
        if (ref) this.refs.set(ref, node);
        result.push({ ref, role: role(node), name: node.name, value: node.value,
          disabled: !node.enabled, checked: node.checked, children: walk(node.children, depth + 1) });
      }
      return result;
    };
    const lines: string[] = [];
    for (const root of walk(tree.nodes, 1)) formatSnapshotNode(root, 0, lines);
    const result = formatSnapshotWithLimits(lines, { maxNodes, maxChars });
    const displayed = new Set(Array.from(result.snapshot.matchAll(/^\s*(@e\d+)\s/gm), match => match[1]));
    for (const ref of this.refs.keys()) if (!displayed.has(ref)) this.refs.delete(ref);
    return { ...result, truncated: truncated || result.truncated, source: 'ax', mode: 'full' };
  }
  async invoke({ action, data, deadline }: ProviderActionContext): Promise<unknown> {
    if (action === 'browser_release') { this.invalidate(); return { released: true }; }
    if (action === 'tab_list') return { tabs: [
      { id: tabId, tabId, title: this.title, url: '', kind: 'screen', appId: this.appId, active: true },
    ] };
    if (data.tabId !== tabId) throw new PageActionPreconditionError('Run tab_list to obtain the Android screen tabId.');
    const signal = this.limit(deadline);
    switch (action) {
      case 'page_snapshot':
        checkOptions(action, data, ['mode', 'depth', 'maxNodes', 'maxChars']);
        if (data.mode !== undefined && data.mode !== 'full')
          throw new PageActionPreconditionError('Native Android snapshots support mode full.');
        return this.snapshot(data, signal);
      case 'page_screenshot': {
        checkOptions(action, data, ['format']);
        if (data.format !== undefined && data.format !== 'png')
          throw new PageActionPreconditionError('Android screenshots use PNG.');
        const foreground = await this.assertForeground(signal);
        const bytes = await this.call(['exec-out', 'screencap', '-p'], signal);
        if (await this.assertForeground(signal) !== foreground)
          throw new PageActionPreconditionError('The Android window changed during capture.');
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
          return flatten(tree.nodes).filter(node => node.packageId === tree.foreground).map(node => ({
            text: [node.name, node.value ?? ''], visible: !!node.rect, referenced: !!previous && sameTarget(previous, node),
          }));
        });
      }
      case 'page_press': {
        checkOptions(action, data, ['key', 'modifiers', 'pressMode']);
        const code = keyCode(data.key);
        const modifiers = data.modifiers ?? [];
        if (code === undefined || !Array.isArray(modifiers) || modifiers.length > 3 ||
            modifiers.some(key => typeof key !== 'string' || !Object.hasOwn(modifierCodes, key.toLowerCase())) ||
            (data.pressMode !== undefined && !['auto', 'keyboard'].includes(String(data.pressMode))))
          throw new PageActionPreconditionError('Supply a supported Android keyboard key and modifiers.');
        const keys = [...new Set(modifiers.map(key => modifierCodes[String(key).toLowerCase()]))];
        await this.input(keys.length ? `keycombination ${[...keys, code].join(' ')}` : `keyevent ${code}`,
          await this.assertForeground(signal), signal);
        return { pressed: true };
      }
      case 'page_type': {
        checkOptions(action, data, ['selector', 'text', 'clearFirst']);
        const { selector, text, clearFirst } = data;
        if (typeof text !== 'string' || text.length > 4000 || /[^ -~]|%s/.test(text) ||
            (clearFirst !== undefined && typeof clearFirst !== 'boolean'))
          throw new PageActionPreconditionError('Android ADB text entry supports printable ASCII, excluding the literal %s sequence.');
        const tree = await this.tree(signal);
        const nodes = flatten(tree.nodes);
        const field = selector === ':focus'
          ? nodes.find(node => node.focused && node.packageId === tree.foreground)
          : this.referenced(selector, tree, tree.foreground);
        if (!field?.enabled || role(field) !== 'textbox' || !field.rect)
          throw new PageActionPreconditionError('Select an editable Android field using @eN or :focus.');
        let sent = false;
        try {
          if (!field.focused) {
            const { x, y } = center(field.rect);
            await this.input(`tap ${x} ${y}`, tree.foreground, signal);
            sent = true;
            const fresh = await this.tree(signal);
            const focused = flatten(fresh.nodes).find(node => node.focused && node.packageId === field.packageId);
            if (!focused || focused.className !== field.className ||
                (field.id ? focused.id !== field.id : focused.path !== field.path || focused.name !== field.name))
              throw new Error('The selected Android input did not receive focus.');
          }
          const beforeValue = field.value;
          const sdk = await this.getSdkVersion(signal);
          if (clearFirst) {
            if (sdk !== null && sdk < 33) {
              // Android <= 12 `input keycombination` omits META_CTRL_ON, which types a literal 'a'.
              const count = Math.min(Math.max((beforeValue?.length ?? 0) + 4, 8), 64);
              const dels = Array.from({ length: count }, () => '67').join(' ');
              await this.input(`keyevent 123 ${dels}`, tree.foreground, signal);
            } else {
              await this.input('keycombination 113 29', tree.foreground, signal);
              if (!text) await this.input('keyevent 67', tree.foreground, signal);
            }
            sent = true;
          }
          if (text) {
            await this.input(`text ${quote(text.replaceAll(' ', '%s'))}`, tree.foreground, signal);
            sent = true;
            // On CJK soft keyboards (e.g. Gboard Pinyin), `input text` can stay uncommitted in the IME composing bar.
            // If the focused field text did not change at all, send Enter once to commit the raw Latin composing buffer.
            if (sdk !== null) {
              const after = await this.tree(signal).catch(() => undefined);
              const afterField = after
                ? flatten(after.nodes).find(node => node.focused && node.packageId === field.packageId && role(node) === 'textbox')
                : undefined;
              if (afterField && afterField.value === beforeValue && !afterField.value?.includes(text)) {
                await this.input('keyevent 66', tree.foreground, signal);
              }
            }
          }
          return { typed: true, textLength: text.length };
        } catch (error) {
          if (!sent) throw error;
          throw new PageActionDispatchUncertainError('Android input changed before typing completed. Inspect the focused field.', { cause: error });
        }
      }
      case 'page_click':
      case 'page_drag':
      case 'page_scroll': {
        const tree = await this.tree(signal);
        const viewport = await this.viewport(tree, signal);
        const inputPoint = (target: unknown) => {
          const point = this.targetPoint(target, tree, tree.foreground, viewport);
          if (!contains(viewport, point)) throw new PageActionPreconditionError('The point is outside the Android screen.');
          return point;
        };
        if (action === 'page_click') {
          checkOptions(action, data, ['selector', 'point', 'clickMode']);
          if ((data.selector === undefined) === (data.point === undefined) ||
              (data.clickMode !== undefined && !['auto', 'touch'].includes(String(data.clickMode))))
            throw new PageActionPreconditionError('Supply a snapshot ref or a screen point for the Android touch action.');
          const { x, y } = inputPoint(data.selector ?? data.point);
          await this.input(`tap ${x} ${y}`, tree.foreground, signal);
          return { clicked: true };
        }
        if (action === 'page_drag') {
          checkOptions(action, data, ['from', 'to', 'durationMs', 'dragMode']);
          if (data.dragMode !== undefined && !['auto', 'touch'].includes(String(data.dragMode)))
            throw new PageActionPreconditionError('Android drags use touch.');
          const from = inputPoint(data.from), to = inputPoint(data.to);
          const duration = nativeNumber(data.durationMs, 'durationMs', 450, 2000);
          await this.input(`swipe ${from.x} ${from.y} ${to.x} ${to.y} ${duration}`, tree.foreground, signal);
          return { dragged: true };
        }
        checkOptions(action, data, ['direction', 'selector', 'distance']);
        if (data.direction !== 'up' && data.direction !== 'down')
          throw new PageActionPreconditionError('Native Android scroll supports up or down.');
        const area = data.selector === undefined ? viewport : this.referenced(data.selector, tree, tree.foreground).rect;
        const start = { x: center(area).x, y: Math.floor(area.top + (area.bottom - area.top) * (data.direction === 'down' ? 0.8 : 0.2)) };
        const distance = Math.min(Math.floor((area.bottom - area.top) * 0.6), nativeNumber(data.distance, 'distance', 600, 10_000));
        const end = { x: start.x, y: start.y + (data.direction === 'down' ? -distance : distance) };
        if (!distance || !contains(viewport, start) || !contains(viewport, end))
          throw new PageActionPreconditionError('The Android scroll area is outside the viewport.');
        await this.input(`swipe ${start.x} ${start.y} ${end.x} ${end.y} 350`, tree.foreground, signal);
        return { scrolled: true, direction: data.direction };
      }
      default: throw new PageActionPreconditionError(`${action} is unavailable for native Android targets.`);
    }
  }
}
