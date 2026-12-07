import { setTimeout as delay } from 'node:timers/promises';
import {
  formatSnapshotNode, formatSnapshotWithLimits, isPageActionPreconditionError, isPageActionDispatchUncertainError,
  PageActionDispatchUncertainError, PageActionPreconditionError, type SnapshotNodeBase,
} from '@mearl/browser-core';
import type { ProviderAction, ProviderActionContext } from '@mearl/provider';
import type { Phone } from './devices.js';
import type { AxNode, AxScreen } from './ios/accessibility.js';
import type { Point, Size } from './ios/core-device.js';
import { IosDevice } from './ios/device.js';

const actions = ['tab_list', 'page_snapshot', 'page_click', 'page_drag', 'page_scroll',
  'run_actions', 'browser_release'] satisfies ProviderAction[];
export type IosNativeMode = 'screen' | 'app';

function withinDeadline(deadline?: number, signal?: AbortSignal) {
  const remaining = deadline === undefined ? 15_000 : Math.min(15_000, deadline - Date.now());
  if (remaining <= 0) throw new PageActionPreconditionError('The iOS request deadline passed before dispatch.');
  const timeout = AbortSignal.timeout(remaining);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function integer(value: unknown, fallback: number, limit: number) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? Math.min(value, limit) : fallback;
}

function validate(action: string, data: Record<string, unknown>, fields: string[]) {
  const extra = Object.keys(data).find(key => key !== 'tabId' && key !== 'observe' && key !== 'diagnostics' && !fields.includes(key));
  if (extra) throw new PageActionPreconditionError(`${action}: ${extra} is unavailable for native iOS App targets.`);
}

function inside(point: unknown, size: Size): point is Point {
  if (!point || typeof point !== 'object') return false;
  const { x, y } = point as Point;
  return Number.isFinite(x) && Number.isFinite(y) && x >= 0 && y >= 0 && x < size.width && y < size.height;
}

function visibleCenter(node: AxNode, size: Size): Point | undefined {
  if (!node.rect) return undefined;
  const { x, y, width, height } = node.rect;
  const left = Math.max(0, x), right = Math.min(size.width, x + width);
  const top = Math.max(0, y), bottom = Math.min(size.height, y + height);
  if (left >= right || top >= bottom) return undefined;
  return { x: (left + right) / 2, y: (top + bottom) / 2 };
}

function sameNode(left: AxNode, right: AxNode) {
  const previous = left.rect;
  const current = right.rect;
  return left.pid === right.pid && left.label === right.label && left.role === right.role
    && !right.disabled && previous && current && previous.x === current.x && previous.y === current.y
    && previous.width === current.width && previous.height === current.height;
}

function pngScreenshot(bytes: Buffer, title: string) {
  if (bytes.length < 24 || bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a')
    throw new Error('The iPhone did not return a valid PNG screenshot.');
  return { meta: { format: 'png', width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20), size: bytes.length, title },
    data: bytes.toString('base64') };
}

export class IosNative {
  private readonly refs = new Map<string, AxNode>();
  private sequence = 0;
  private screenshotSize?: Size;
  private ownerPid?: number;
  private appPid?: number;

  private constructor(readonly phone: Phone, readonly appId: string | undefined, private readonly device: IosDevice) {}

  get title() { return this.appId ?? 'iPhone screen'; }
  get owned() { return this.ownerPid !== undefined; }
  get canScreenshot() { return this.device.canScreenshot; }
  get actions(): ProviderAction[] {
    const supported: ProviderAction[] = [...actions];
    if (this.canScreenshot) supported.push('page_screenshot');
    if (this.device.canType) supported.push('page_type');
    return supported;
  }

  static async open(phone: Phone, appId: string | undefined, attachExisting: boolean, signal: AbortSignal, deadline?: number,
    mode: IosNativeMode = appId ? 'app' : 'screen') {
    const limited = withinDeadline(deadline, signal);
    const device = await IosDevice.open(phone, limited);
    const native = new IosNative(phone, mode === 'app' ? appId : undefined, device);
    try {
      if (!appId) return native;
      if (mode === 'screen') {
        if (!attachExisting) await native.launch(appId, limited);
        return native;
      }
      const previous = await device.appProcesses(appId, limited);
      const initial = attachExisting || previous.length ? await device.ax.snapshot(limited) : undefined;
      const foreground = previous.find(process => process.pid === initial?.apps[0]?.pid);
      if (foreground) {
        native.appPid = foreground.pid;
        return native;
      }
      if (attachExisting)
        throw new PageActionPreconditionError(`Bring ${appId} to the foreground and attach again.`);
      const pid = await native.launch(appId, limited);
      native.appPid = pid;
      if (!previous.some(process => process.pid === pid)) native.ownerPid = pid;
      device.ax.close();
      for (let attempt = 0; attempt < 4; attempt++) {
        const screen = await device.ax.snapshot(limited);
        if (screen.apps[0]?.pid === pid) return native;
        await delay(150, undefined, { signal: limited });
      }
      throw new PageActionPreconditionError(`The iPhone did not bring ${appId} to the foreground. Check the device before retrying.`);
    } catch (error) {
      const locked = await device.locked();
      await native.dispose();
      if (locked && !isPageActionDispatchUncertainError(error))
        throw new PageActionPreconditionError('The iPhone is locked. Unlock it before attaching.', { cause: error });
      throw error;
    }
  }

  private async launch(appId: string, signal: AbortSignal) {
    try { return await this.device.apps.launch(appId, signal); }
    catch (error) {
      throw new PageActionDispatchUncertainError('The iPhone did not confirm opening the App. Check the screen before retrying.', { cause: error });
    }
  }

  async launchOnScreen(appId: string, deadline?: number, signal?: AbortSignal) {
    this.invalidate();
    try { await this.launch(appId, withinDeadline(deadline, signal)); }
    finally { this.device.ax.close(); }
  }

  private invalidate() {
    this.refs.clear();
    this.screenshotSize = undefined;
  }

  private async screen(signal: AbortSignal) {
    try {
      const screen = await this.device.ax.snapshot(signal);
      if (this.appPid !== undefined && screen.apps[0]?.pid !== this.appPid)
        throw new PageActionPreconditionError(`Bring ${this.appId} to the foreground and take a new snapshot.`);
      return screen;
    } catch (error) {
      this.invalidate();
      if (await this.device.locked())
        throw new PageActionPreconditionError('The iPhone is locked. Unlock it and take a new snapshot.', { cause: error });
      throw error;
    }
  }

  async close(deadline?: number) {
    if (this.ownerPid === undefined || !this.appId)
      throw new PageActionPreconditionError('Use detach for an already running iOS App or the device screen.');
    const signal = withinDeadline(deadline);
    const processes = await this.device.appProcesses(this.appId, signal);
    if (!processes.length) return;
    if (!processes.some(process => process.pid === this.ownerPid))
      throw new PageActionPreconditionError('The App process changed since launch. Use detach.');
    await this.screen(signal);
    await this.device.apps.terminate(this.ownerPid, signal);
  }

  async dispose() { this.invalidate(); this.device.close(); }
  async alive() { return this.device.active(); }

  private async snapshot(data: Record<string, unknown>, signal: AbortSignal) {
    this.refs.clear();
    const screen = await this.screen(signal);
    const maxNodes = integer(data.maxNodes, 200, 1000);
    const maxChars = integer(data.maxChars, 24_000, 200_000);
    const depth = integer(data.depth, 15, 40);
    const byId = new Map<string, SnapshotNodeBase>();
    const roots: SnapshotNodeBase[] = [];
    let truncated = false;
    const depths = new Map<string, number>();
    for (const node of screen.nodes) {
      if (this.appPid !== undefined && node.pid !== this.appPid) continue;
      const parent = node.parent ? byId.get(node.parent) : undefined;
      const level = node.parent ? (depths.get(node.parent) ?? 0) + 1 : 0;
      depths.set(node.id, level);
      if (level >= depth || byId.size >= maxNodes) { truncated = true; continue; }
      const ref = visibleCenter(node, screen) && !node.disabled && node.role !== 'application'
        && (node.label || node.role !== 'generic') && node.pid === screen.apps[0]?.pid ? `@e${++this.sequence}` : undefined;
      if (ref) this.refs.set(ref, node);
      const rendered = { ref, role: node.role, name: node.label.slice(0, 1000), value: node.value?.slice(0, 1000),
        ...(node.disabled ? { disabled: true } : {}), children: [] } satisfies SnapshotNodeBase;
      byId.set(node.id, rendered);
      if (parent) parent.children!.push(rendered);
      else roots.push(rendered);
    }
    const lines: string[] = [];
    for (const root of roots) formatSnapshotNode(root, 0, lines);
    const result = formatSnapshotWithLimits(lines, { maxNodes, maxChars });
    const listed = new Set(Array.from(result.snapshot.matchAll(/^\s*(@e\d+)\s/gm), match => match[1]));
    for (const ref of this.refs.keys()) if (!listed.has(ref)) this.refs.delete(ref);
    return { ...result, truncated: truncated || result.truncated, mode: 'full', source: 'ax' };
  }

  private async gesture(signal: AbortSignal, points: (screen: AxScreen) => { from: Point; to: Point }, duration: number) {
    // Open the audio-only touch session before checking the target. Session
    // setup can take long enough for the App to finish a transition.
    const touch = await this.device.touch(signal).catch(error => {
      throw new PageActionPreconditionError('Could not prepare the iPhone touch service.', { cause: error });
    });
    try {
      const screen = await this.screen(signal);
      if (screen.width > screen.height) throw new PageActionPreconditionError('Keep the iPhone in portrait orientation before sending input.');
      const { from, to } = points(screen);
      this.invalidate();
      try {
        await touch.gesture(from, to, screen, duration, signal);
        await delay(250, undefined, { signal });
      } catch (error) {
        if (isPageActionPreconditionError(error)) throw error;
        throw new PageActionDispatchUncertainError('The iPhone did not confirm input delivery. Take a fresh snapshot before retrying.', { cause: error });
      }
    } finally {
      this.device.ax.close();
      await touch.close();
    }
  }

  private async typeIntoFocus(text: string, signal: AbortSignal) {
    if (!text.length) return { typed: true, textLength: 0 };
    const touch = await this.device.touch(signal);
    let input: AxNode | undefined;
    try {
      const keyboard = await touch.keyboard(signal);
      try {
        const current = await this.screen(signal);
        const focused = current.nodes.find(node => node.pid === current.apps[0]?.pid && node.focused);
        if (!focused) throw new PageActionPreconditionError('Focus an input on the iPhone before typing.');
        this.invalidate();
        await this.device.paste(text, signal, async () => {
          const fresh = await this.screen(signal);
          const field = fresh.nodes.find(node => node.id === focused.id && node.pid === fresh.apps[0]?.pid && node.focused);
          if (!field) throw new PageActionPreconditionError('The focused iPhone input changed before typing.');
          signal.throwIfAborted();
          input = field;
          await keyboard.commandV();
          await delay(200, undefined, { signal });
        });
      } finally {
        await keyboard.close();
      }
      if (!input) throw new Error('The iPhone did not dispatch typing.');
      const before = input;
      this.device.ax.close();
      const updated = await this.screen(signal);
      const original = updated.nodes.find(node => node.id === before.id);
      // An editable view may be recreated when its content changes.
      const matches = updated.nodes.filter(node => node.focused && node.pid === before.pid
        && node.role === before.role && node.label === before.label);
      const field = original ?? (matches.length === 1 ? matches[0] : undefined);
      if (!field?.value?.includes(text) || field.value === before.value)
        throw new Error('The iPhone accessibility tree did not show the inserted text.');
      return { typed: true, textLength: text.length };
    } catch (error) {
      if (!input) throw error;
      throw new PageActionDispatchUncertainError('The iPhone did not confirm typing. Take a fresh snapshot before retrying.', { cause: error });
    } finally {
      await touch.close();
    }
  }

  private scalePoints(first: unknown, last: unknown, screen: Size, screenshot?: Size) {
    const reference = screenshot ?? screen;
    if (!inside(first, reference) || !inside(last, reference))
      throw new PageActionPreconditionError('Supply points inside the current iPhone viewport.');
    if (Math.abs(reference.width / reference.height - screen.width / screen.height) > 0.03)
      throw new PageActionPreconditionError('The iPhone screen changed. Take a fresh screenshot.');
    const scaled = (p: Point) => ({ x: p.x * screen.width / reference.width, y: p.y * screen.height / reference.height });
    return { from: scaled(first), to: scaled(last) };
  }

  async invoke({ action, data, deadline }: ProviderActionContext) {
    if (action === 'browser_release') {
      this.invalidate();
      return { released: true };
    }
    if (action === 'tab_list') return { tabs: [{ id: 1, tabId: 1, title: this.title, url: '', kind: 'screen', appId: this.appId, active: true }] };
    if (data.tabId !== 1) throw new PageActionPreconditionError('Run tab_list to obtain the iOS screen tabId.');
    const signal = withinDeadline(deadline);
    if (action === 'page_snapshot') {
      validate(action, data, ['mode', 'depth', 'maxNodes', 'maxChars']);
      if (data.mode !== undefined && data.mode !== 'full') throw new PageActionPreconditionError('Native iOS snapshots support mode full.');
      return this.snapshot(data, signal);
    }
    if (action === 'page_screenshot') {
      validate(action, data, ['format']);
      if (!this.canScreenshot) throw new PageActionPreconditionError('The iPhone does not offer its screenshot service.');
      if (data.format !== undefined && data.format !== 'png') throw new PageActionPreconditionError('Native iOS screenshots use PNG.');
      if (this.appPid !== undefined) await this.screen(signal);
      const screenshot = pngScreenshot(await this.device.apps.screenshot(signal), this.title);
      if (this.appPid !== undefined) await this.screen(signal);
      this.screenshotSize = screenshot.meta;
      return screenshot;
    }
    if (action === 'page_type' && this.device.canType) {
      validate(action, data, ['selector', 'text', 'clearFirst']);
      if (data.selector !== ':focus' || typeof data.text !== 'string' || data.clearFirst === true)
        throw new PageActionPreconditionError('Use selector :focus to type into the active iOS text field.');
      return this.typeIntoFocus(data.text, signal);
    }
    if (action === 'page_click') {
      validate(action, data, ['selector', 'point', 'clickMode']);
      if (data.clickMode !== undefined && !['auto', 'touch'].includes(String(data.clickMode)))
        throw new PageActionPreconditionError('Native iOS clicks use touch input.');
      if (typeof data.selector === 'string' && data.point === undefined) {
        const previous = this.refs.get(data.selector);
        if (!previous) throw new PageActionPreconditionError('Use a current @eN from page_snapshot.');
        await this.gesture(signal, screen => {
          // WebViews can replace their AX objects while leaving the same
          // control in place. Recover only a unique, labeled match.
          const exact = screen.nodes.find(node => node.id === previous.id && sameNode(previous, node));
          const equivalents = !exact && previous.label ? screen.nodes.filter(node => sameNode(previous, node)) : [];
          const current = exact ?? (equivalents.length === 1 ? equivalents[0] : undefined);
          const point = current && visibleCenter(current, screen);
          if (!current || !point || current.pid !== screen.apps[0]?.pid) {
            this.invalidate();
            throw new PageActionPreconditionError('The referenced iOS control changed or is not tappable. Take a new snapshot.');
          }
          return { from: point, to: point };
        }, 55);
      } else {
        if (data.selector !== undefined || data.point === undefined)
          throw new PageActionPreconditionError('Supply a snapshot ref or a screen point.');
        await this.gesture(signal, screen => this.scalePoints(data.point, data.point, screen, this.screenshotSize), 55);
      }
      return { clicked: true };
    }
    if (action === 'page_drag') {
      validate(action, data, ['from', 'to', 'dragMode', 'durationMs']);
      if (data.dragMode !== undefined && !['auto', 'touch'].includes(String(data.dragMode)))
        throw new PageActionPreconditionError('Native iOS drags use touch input.');
      const duration = data.durationMs ?? 600;
      if (typeof duration !== 'number' || !Number.isFinite(duration) || duration < 100 || duration > 2000)
        throw new PageActionPreconditionError('Native iOS drag duration must be 100–2000 ms.');
      await this.gesture(signal, screen => this.scalePoints(data.from, data.to, screen, this.screenshotSize), duration);
      return { dragged: true };
    }
    if (action === 'page_scroll') {
      validate(action, data, ['direction']);
      if (data.direction !== 'up' && data.direction !== 'down')
        throw new PageActionPreconditionError('Native iOS scroll supports direction up or down.');
      await this.gesture(signal, screen => {
        const top = { x: screen.width / 2, y: screen.height * 0.29 };
        const bottom = { x: screen.width / 2, y: screen.height * 0.75 };
        return data.direction === 'down' ? { from: bottom, to: top } : { from: top, to: bottom };
      }, 420);
      return { scrolled: true, direction: data.direction };
    }
    throw new PageActionPreconditionError(`${action} is unavailable for native iOS App targets.`);
  }
}
