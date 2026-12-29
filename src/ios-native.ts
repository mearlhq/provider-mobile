import { setTimeout as delay } from 'node:timers/promises';
import {
  formatSnapshotNode, formatSnapshotWithLimits, isPageActionPreconditionError, isPageActionDispatchUncertainError,
  PageActionDispatchUncertainError, PageActionPreconditionError, type SnapshotNodeBase,
} from '@mearl/browser-core';
import type { ProviderAction, ProviderActionContext } from '@mearl/provider';
import type { Phone } from './devices.js';
import type { AxNode, AxScreen } from './ios/accessibility.js';
import type { Point, Size } from './ios/core-device.js';
import { nativeNumber, nativePng, waitForNative } from './native-actions.js';
import {
  buildOcrGroupNode, dedupeOcrBoxes, defaultOcrRunner, shouldRunNativeOcr,
  type OcrBox, type OcrMode, type OcrRect, type OcrRunner,
} from './native-ocr.js';
import { IosDevice } from './ios/device.js';
import { IosSimulatorDevice } from './ios/simulator-device.js';
import { bootSimulator, simctl } from './ios/simulator.js';
import { parseImageDimensions, type CapturedScreenImage, type ScreenActionRequest } from './screen-server.js';

const actions = ['tab_list', 'page_snapshot', 'page_click', 'page_drag', 'page_scroll', 'page_press', 'page_wait',
  'get_logs', 'run_actions', 'browser_release'] satisfies ProviderAction[];
export type IosNativeMode = 'screen' | 'app';

export type IosHostedInput =
  | { kind: 'touch'; markers: readonly [string] | readonly [string, string]; duration: number }
  | { kind: 'keyboard'; key: unknown; modifiers?: unknown };

function withinDeadline(deadline?: number, signal?: AbortSignal, limit = 15_000) {
  const remaining = deadline === undefined ? limit : Math.min(limit, deadline - Date.now());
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

const portraitTopInset = 54;
const portraitBottomInset = 34;

function bottomTabBarTop(nodes: AxNode[], size: Size): number | undefined {
  let count = 0;
  let minY = Number.POSITIVE_INFINITY;
  const threshold = size.height * 0.75;
  for (const node of nodes) {
    if (node.role === 'tab' && node.rect && node.rect.y >= threshold && node.rect.y < size.height) {
      count++;
      if (node.rect.y < minY) minY = node.rect.y;
    }
  }
  return count >= 2 ? minY : undefined;
}

function visibleCenter(node: AxNode, size: Size, tabBarTop: number | undefined): Point | undefined {
  if (!node.rect) return undefined;
  const { x, y, width, height } = node.rect;
  const left = Math.max(0, x), right = Math.min(size.width, x + width);
  let top = Math.max(0, y), bottom = Math.min(size.height, y + height);
  if (left >= right || top >= bottom) return undefined;
  if (size.height >= 780 && size.height > size.width) {
    // Avoid the iOS status bar (which triggers scroll-to-top) and bottom home
    // indicator for content nodes clipped by or crossing those system bars.
    if (y < portraitTopInset && bottom > portraitTopInset && bottom - portraitTopInset >= 8) {
      top = portraitTopInset;
    } else if (y < 0 && bottom <= portraitTopInset) {
      return undefined;
    }
    const safeBottom = size.height - portraitBottomInset;
    if (y + height > size.height) {
      if (top >= safeBottom) return undefined;
      if (safeBottom - top >= 8) bottom = Math.min(bottom, safeBottom);
    }
  }
  if (tabBarTop !== undefined && node.role !== 'tab') {
    // Content scrolled behind a bottom tab bar should tap its exposed portion
    // above the bar, or be treated as non-tappable if barely visible or buried.
    if (y < tabBarTop && bottom > tabBarTop) {
      if (tabBarTop - top < 8) return undefined;
      bottom = tabBarTop;
    } else if (y >= tabBarTop && y + height > size.height) {
      return undefined;
    }
  }
  return { x: (left + right) / 2, y: (top + bottom) / 2 };
}

function sameNode(left: AxNode, right: AxNode) {
  const previous = left.rect;
  const current = right.rect;
  return left.pid === right.pid && left.label === right.label && left.role === right.role
    && !right.disabled && previous && current && previous.x === current.x && previous.y === current.y
    && previous.width === current.width && previous.height === current.height;
}

const keyUsages: Record<string, number> = {
  enter: 0x28, return: 0x28, escape: 0x29, esc: 0x29, backspace: 0x2a, tab: 0x2b, space: 0x2c, ' ': 0x2c,
  home: 0x4a, pageup: 0x4b, delete: 0x4c, end: 0x4d, pagedown: 0x4e,
  arrowright: 0x4f, arrowleft: 0x50, arrowdown: 0x51, arrowup: 0x52,
  '0': 0x27,
};
const modifierUsages: Record<string, number> = {
  control: 0xe0, ctrl: 0xe0, shift: 0xe1, alt: 0xe2, option: 0xe2, meta: 0xe3, command: 0xe3, cmd: 0xe3,
};

function keyUsage(key: unknown) {
  if (typeof key !== 'string') return undefined;
  const normalized = key.toLowerCase();
  if (/^[a-z]$/.test(normalized)) return normalized.charCodeAt(0) - 93;
  if (/^[1-9]$/.test(normalized)) return Number(normalized) + 0x1d;
  return Object.hasOwn(keyUsages, normalized) ? keyUsages[normalized] : undefined;
}

function uniqueNode(previous: AxNode, nodes: AxNode[], equivalent: (left: AxNode, right: AxNode) => unknown) {
  const exact = nodes.find(node => node.id === previous.id && equivalent(previous, node));
  if (exact || !previous.label) return exact;
  const matches = nodes.filter(node => equivalent(previous, node));
  return matches.length === 1 ? matches[0] : undefined;
}

function sameField(left: AxNode, right: AxNode) {
  return left.pid === right.pid && left.role === right.role && left.label === right.label && !right.disabled;
}

function appNodes(screen: AxScreen, pid = screen.apps[0]?.pid) {
  if (pid === undefined) return [];
  const descendants = new Set(screen.apps.filter(app => app.pid === pid).map(app => app.id));
  return screen.nodes.filter(node => {
    // WebKit controls can belong to a separate content process. The AX dump
    // lists parents before children, including links across that process boundary.
    if (node.parent && descendants.has(node.parent)) descendants.add(node.id);
    return node.pid === pid || descendants.has(node.id);
  });
}

export class IosNative {
  private readonly refs = new Map<string, AxNode>();
  private readonly ocrRefs = new Map<string, OcrBox>();
  private sequence = 0;
  private screenshotSize?: Size;
  private ownerPid?: number;
  private appPid?: number;
  private screenTouch?: Awaited<ReturnType<IosDevice['touch']>>;
  private screenTouchTimer?: ReturnType<typeof setTimeout>;

  private constructor(readonly phone: Phone, readonly appId: string | undefined,
    private readonly device: IosDevice | IosSimulatorDevice,
    private readonly runOcr: OcrRunner = defaultOcrRunner) {}

  get title() { return this.appId ?? (this.phone.connection === 'simulator' ? `${this.phone.name} screen` : 'iPhone screen'); }
  get owned() { return this.ownerPid !== undefined; }
  get canScreenshot() { return this.device.canScreenshot; }
  get actions(): ProviderAction[] {
    const supported: ProviderAction[] = [...actions];
    if (this.canScreenshot) supported.push('page_screenshot');
    if (this.device.canType) supported.push('page_type');
    return supported;
  }

  static async open(phone: Phone, appId: string | undefined, attachOnly: boolean, signal: AbortSignal, deadline?: number,
    mode: IosNativeMode = appId ? 'app' : 'screen', url?: string) {
    const limited = withinDeadline(deadline ?? Date.now() + 90_000, signal, 180_000);
    if (!attachOnly) await bootSimulator(phone, limited);
    const device = await (phone.connection === 'simulator' ? IosSimulatorDevice.open(phone, limited) : IosDevice.open(phone, limited));
    const native = new IosNative(phone, mode === 'app' ? appId : undefined, device);
    try {
      if (!appId) return native;
      if (mode === 'screen') {
        if (!attachOnly) await native.launch(appId, limited, url);
        return native;
      }
      const previous = await device.appProcesses(appId, limited);
      const initial = attachOnly || (url === undefined && previous.length) ? await device.ax.snapshot(limited) : undefined;
      const foreground = previous.find(process => process.pid === initial?.apps[0]?.pid);
      if (foreground) {
        native.appPid = foreground.pid;
        return native;
      }
      if (attachOnly)
        throw new PageActionPreconditionError(`Bring ${appId} to the foreground and attach again.`);
      const pid = await native.launch(appId, limited, url);
      native.appPid = pid;
      if (!previous.some(process => process.pid === pid)) native.ownerPid = pid;
      device.ax.close();
      await native.waitForForeground(pid, limited);
      return native;
    } catch (error) {
      const locked = await device.locked();
      await native.dispose();
      if (locked && !isPageActionDispatchUncertainError(error))
        throw new PageActionPreconditionError('The iPhone is locked. Unlock it before attaching.', { cause: error });
      throw error;
    }
  }

  private async launch(appId: string, signal: AbortSignal, url?: string) {
    try { return await this.device.apps.launch(appId, signal, url); }
    catch (error) {
      throw new PageActionDispatchUncertainError('The iPhone did not confirm opening the App. Check the screen before retrying.', { cause: error });
    }
  }

  async launchOnScreen(appId: string, deadline?: number, signal?: AbortSignal, url?: string) {
    this.invalidate();
    try { await this.launch(appId, withinDeadline(deadline, signal), url); }
    finally { this.device.ax.close(); }
  }

  async bringToForeground(attachOnly: boolean, deadline?: number, signal?: AbortSignal, url?: string) {
    if (!this.appId || this.appPid === undefined) throw new Error('This target does not represent an iOS App.');
    const limited = withinDeadline(deadline, signal);
    this.invalidate();
    this.device.ax.close();
    if (attachOnly) { await this.screen(limited); return; }
    const expected = this.appPid;
    if (!(await this.device.appProcesses(this.appId, limited)).some(process => process.pid === expected))
      throw new PageActionPreconditionError('The iOS App process changed. Detach and reconnect it.');
    if (await this.launch(this.appId, limited, url) !== expected)
      throw new PageActionDispatchUncertainError('The iPhone opened a different App process. Detach and reconnect it.');
    this.device.ax.close();
    await this.waitForForeground(expected, limited);
  }

  private async waitForForeground(pid: number, signal: AbortSignal) {
    for (let attempt = 0; attempt < 4; attempt++) {
      const screen = await this.device.ax.snapshot(signal);
      if (screen.apps[0]?.pid === pid) return;
      this.device.ax.close();
      await delay(150, undefined, { signal });
    }
    throw new PageActionPreconditionError(`The iPhone did not bring ${this.appId} to the foreground. Check the device before retrying.`);
  }

  invalidate() {
    this.refs.clear();
    this.ocrRefs.clear();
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

  async dispose() {
    this.invalidate();
    await this.closeScreenTouch();
    await this.device.close();
  }

  private async closeScreenTouch() {
    if (this.screenTouchTimer) {
      clearTimeout(this.screenTouchTimer);
      this.screenTouchTimer = undefined;
    }
    const touch = this.screenTouch;
    this.screenTouch = undefined;
    if (touch) await touch.close().catch(() => {});
  }

  private async acquireScreenTouch(signal: AbortSignal) {
    if (this.screenTouchTimer) {
      clearTimeout(this.screenTouchTimer);
      this.screenTouchTimer = undefined;
    }
    if (!this.screenTouch) {
      this.screenTouch = await (this.device as IosDevice).touch(signal);
    }
    this.screenTouchTimer = setTimeout(() => {
      void this.closeScreenTouch();
    }, 20_000);
    this.screenTouchTimer.unref?.();
    return this.screenTouch;
  }
  async alive() { return this.device.active(); }

  private async snapshot(data: Record<string, unknown>, signal: AbortSignal) {
    this.refs.clear();
    this.ocrRefs.clear();
    const screen = await this.screen(signal);
    const { result, refs, ocrRefs } = await this.renderSnapshot(screen, data, () => `@e${++this.sequence}`, this.appPid, signal);
    for (const [ref, node] of refs) this.refs.set(ref, node);
    for (const [ref, box] of ocrRefs) this.ocrRefs.set(ref, box);
    return result;
  }

  private async renderSnapshot(
    screen: AxScreen, data: Record<string, unknown>, nextRef: () => string, appPid?: number, signal?: AbortSignal,
  ) {
    const refs = new Map<string, AxNode>();
    const ocrRefs = new Map<string, OcrBox>();
    const maxNodes = integer(data.maxNodes, 200, 1000);
    const maxChars = integer(data.maxChars, 24_000, 200_000);
    const depth = integer(data.depth, 15, 40);
    const ocrMode = (data.ocr ?? 'auto') as OcrMode;
    const byId = new Map<string, SnapshotNodeBase>();
    const roots: SnapshotNodeBase[] = [];
    let truncated = false;
    let textNodes = 0;
    const axTextRects: OcrRect[] = [];
    const depths = new Map<string, number>();
    const foregroundNodes = appNodes(screen);
    const foreground = new Set(foregroundNodes.map(node => node.id));
    const tabBarTop = bottomTabBarTop(foregroundNodes, screen);
    for (const node of appPid === undefined ? screen.nodes : appNodes(screen, appPid)) {
      const parent = node.parent ? byId.get(node.parent) : undefined;
      const level = node.parent ? (depths.get(node.parent) ?? 0) + 1 : 0;
      depths.set(node.id, level);
      if (level >= depth || byId.size >= maxNodes) { truncated = true; continue; }
      if (node.label.trim() || node.value?.trim()) {
        textNodes++;
        if (node.rect) {
          axTextRects.push({
            left: node.rect.x, top: node.rect.y,
            right: node.rect.x + node.rect.width, bottom: node.rect.y + node.rect.height,
          });
        }
      }
      const ref = visibleCenter(node, screen, tabBarTop) && !node.disabled && node.role !== 'application'
        && (node.label || node.role !== 'generic') && foreground.has(node.id) ? nextRef() : undefined;
      if (ref) refs.set(ref, node);
      const rendered = { ref, role: node.role, name: node.label.slice(0, 1000), value: node.value?.slice(0, 1000),
        ...(node.disabled ? { disabled: true } : {}), children: [] } satisfies SnapshotNodeBase;
      byId.set(node.id, rendered);
      if (parent) parent.children!.push(rendered);
      else roots.push(rendered);
    }
    const warnings: string[] = [];
    let ocrCount = 0;
    if (signal && this.canScreenshot && shouldRunNativeOcr(ocrMode, byId.size, textNodes) && byId.size < maxNodes) {
      try {
        const bytes = await this.device.apps.screenshot(signal);
        const meta = parseImageDimensions(bytes);
        if (meta && meta.width > 0 && meta.height > 0) {
          const ocrRes = await this.runOcr(bytes, signal);
          if (ocrRes.warning && ocrMode === 'always') warnings.push(ocrRes.warning);
          const deduped = dedupeOcrBoxes(ocrRes.items, screen.width, screen.height, axTextRects);
          const built = buildOcrGroupNode(deduped, maxNodes - byId.size, nextRef);
          if (built.group) {
            roots.push(built.group);
            ocrCount = built.refs.size;
            for (const [ref, box] of built.refs) ocrRefs.set(ref, box);
          }
          if (built.truncated) truncated = true;
        }
      } catch (error) {
        if (ocrMode === 'always') {
          warnings.push(`iOS OCR fallback failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    const lines: string[] = [];
    for (const root of roots) formatSnapshotNode(root, 0, lines);
    const result = formatSnapshotWithLimits(lines, { maxNodes, maxChars });
    const listed = new Set(Array.from(result.snapshot.matchAll(/^\s*(@e\d+)\s/gm), match => match[1]));
    for (const ref of refs.keys()) if (!listed.has(ref)) refs.delete(ref);
    for (const ref of ocrRefs.keys()) if (!listed.has(ref)) ocrRefs.delete(ref);
    return {
      result: {
        ...result,
        truncated: truncated || result.truncated,
        mode: 'full',
        source: ocrCount > 0 ? 'ax+ocr' : 'ax',
        ...(ocrCount > 0 ? { ocrCount } : {}),
        ...(warnings.length ? { warnings } : {}),
      },
      refs,
      ocrRefs,
    };
  }

  private async foregroundApp(bundleId: string, signal: AbortSignal) {
    const processes = await this.device.appProcesses(bundleId, signal);
    const pids = new Set(processes.map(process => process.pid));
    return (screen: AxScreen) => {
      const pid = screen.apps[0]?.pid;
      if (pid === undefined || !pids.has(pid))
        throw new PageActionPreconditionError('Bring the inspected iOS App and its page to the foreground before sending native input.');
      return pid;
    };
  }

  async hostedSnapshot(bundleId: string, data: Record<string, unknown>, nextRef: () => string, deadline?: number) {
    const signal = withinDeadline(deadline);
    const foreground = await this.foregroundApp(bundleId, signal);
    const screen = await this.screen(signal);
    return this.renderSnapshot(screen, data, nextRef, foreground(screen));
  }

  async hostedClick(bundleId: string, reference: AxNode, deadline?: number) {
    const signal = withinDeadline(deadline);
    const foreground = await this.foregroundApp(bundleId, signal);
    await this.tapReference(reference, signal, foreground, true);
    return { clicked: true, dispatchMode: 'touch' };
  }

  async hostedType(bundleId: string, reference: AxNode, text: string, clear: boolean, deadline?: number) {
    if (!this.device.canType) throw new PageActionPreconditionError('The iPhone does not expose text input for this control.');
    const signal = withinDeadline(deadline);
    const foreground = await this.foregroundApp(bundleId, signal);
    const screen = await this.screen(signal);
    if (!appNodes(screen, foreground(screen)).some(node => node.id === reference.id && sameNode(reference, node)))
      throw new PageActionPreconditionError('The native iOS input changed. Take a fresh snapshot.');
    return this.typeIntoFocus(text, clear, reference, signal, foreground, screen);
  }

  private async tapReference(reference: AxNode, signal: AbortSignal,
    foreground = (screen: AxScreen) => screen.apps[0]?.pid, exact = false, duration = 55, repeat = 1, refKey?: string) {
    await this.gesture(signal, screen => {
      const nodes = appNodes(screen, foreground(screen));
      const tabBarTop = bottomTabBarTop(nodes, screen);
      // WebViews may recreate AX objects. Reuse only a uniquely equivalent control.
      const current = exact ? nodes.find(node => node.id === reference.id && sameNode(reference, node))
        : uniqueNode(reference, nodes, sameNode);
      const point = current && visibleCenter(current, screen, tabBarTop);
      if (!point) {
        // No touch was dispatched; only drop the stale ref so sibling refs stay usable.
        if (refKey) this.refs.delete(refKey);
        throw new PageActionPreconditionError('The referenced iOS control changed or is not tappable. Take a new snapshot.');
      }
      return { from: point, to: point, ...(duration <= 100 && repeat === 1 ? { target: current } : {}) };
    }, duration, undefined, undefined, repeat);
  }

  private async gesture(signal: AbortSignal,
    points: (screen: AxScreen) => { from: Point; to: Point; target?: AxNode; scroll?: boolean },
    duration: number, beforeSnapshot?: () => Promise<void>,
    fallback?: (screenshot: Size | undefined) => { from: Point; to: Point; size: Size } | undefined,
    repeat = 1) {
    await this.closeScreenTouch();
    const cachedScreenshot = this.screenshotSize;
    // Open the audio-only touch session before checking the target. Session
    // setup can take long enough for the App to finish a transition.
    const touch = await this.device.touch(signal).catch(error => {
      throw new PageActionPreconditionError('Could not prepare the iPhone touch service.', { cause: error });
    });
    try {
      await beforeSnapshot?.();
      const canFallback = Boolean(fallback) && this.appPid === undefined && this.phone.connection !== 'simulator';
      let from: Point;
      let to: Point;
      let size: Size;
      let target: AxNode | undefined;
      let scroll: boolean | undefined;
      try {
        const probeSignal = canFallback ? AbortSignal.any([signal, AbortSignal.timeout(2500)]) : signal;
        const screen = await this.screen(probeSignal);
        if (screen.width > screen.height && this.phone.connection !== 'simulator')
          throw new PageActionPreconditionError('Keep the iPhone in portrait orientation before sending input.');
        ({ from, to, target, scroll } = points(screen));
        size = screen;
      } catch (error) {
        if (!canFallback || isPageActionPreconditionError(error) || signal.aborted) throw error;
        const resolved = fallback!(cachedScreenshot);
        if (!resolved) throw error;
        if (resolved.size.width > resolved.size.height)
          throw new PageActionPreconditionError('Keep the iPhone in portrait orientation before sending input.');
        ({ from, to, size } = resolved);
      }
      this.invalidate();
      try {
        for (let step = 0; step < Math.max(1, repeat); step++) {
          if (step > 0) await delay(60, undefined, { signal });
          if (target && 'tap' in touch && repeat === 1) await touch.tap(target);
          else if (scroll && 'scroll' in touch && repeat === 1) await touch.scroll(from, to);
          else await touch.gesture(from, to, size, duration, signal);
        }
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

  private async pressKeyboard(key: unknown, modifiers: unknown, signal: AbortSignal,
    check: () => Promise<unknown> = () => this.screen(signal)) {
    await this.closeScreenTouch();
    const usage = keyUsage(key);
    const keys = modifiers ?? [];
    if (usage === undefined || !Array.isArray(keys) || keys.length > 4 ||
        keys.some(name => typeof name !== 'string' || !Object.hasOwn(modifierUsages, name.toLowerCase())))
      throw new PageActionPreconditionError('Supply a supported iOS keyboard key and modifiers.');
    const touch = await this.device.touch(signal);
    try {
      const keyboard = await touch.keyboard(signal);
      try {
        await check();
        signal.throwIfAborted();
        this.invalidate();
        try {
          await keyboard.press(usage, [...new Set(keys.map(name => modifierUsages[String(name).toLowerCase()]))]);
        } catch (error) {
          throw new PageActionDispatchUncertainError('The iPhone did not confirm key delivery. Check the screen before retrying.', { cause: error });
        }
        return { pressed: true };
      } finally { await keyboard.close(); }
    } finally { this.device.ax.close(); await touch.close(); }
  }

  async hostedInput(bundleId: string, input: IosHostedInput, verifyPage: () => Promise<void>, deadline?: number) {
    const signal = withinDeadline(deadline);
    const foreground = await this.foregroundApp(bundleId, signal);
    if (input.kind === 'keyboard') {
      return this.pressKeyboard(input.key, input.modifiers, signal, async () => {
        await verifyPage();
        foreground(await this.screen(signal));
      });
    }
    return this.gesture(signal, screen => {
      const candidates = appNodes(screen, foreground(screen));
      const tabBarTop = bottomTabBarTop(candidates, screen);
      const targets = input.markers.map(marker => {
        const nodes = candidates.filter(node => node.label === marker &&
          !node.disabled && node.role !== 'application' && visibleCenter(node, screen, tabBarTop));
        if (nodes.length !== 1)
          throw new PageActionPreconditionError('The selected web element has no unique visible control in the iOS accessibility tree.');
        return nodes[0];
      });
      const points = targets.map(node => visibleCenter(node, screen, tabBarTop)!);
      const from = points[0], to = points.at(-1)!;
      if (points.length > 1 && from.x === to.x && from.y === to.y)
        throw new PageActionPreconditionError('Two distinct accessible controls are required for a trusted drag.');
      return { from, to, target: targets.length === 1 ? targets[0] : undefined };
    }, input.duration, verifyPage);
  }

  private async typeIntoFocus(text: string, clear: boolean, reference: AxNode | undefined, signal: AbortSignal,
    foreground = (screen: AxScreen) => screen.apps[0]?.pid, initialScreen?: AxScreen) {
    if (!clear && !text.length) return { typed: true, textLength: 0 };
    if (reference && !['textbox', 'searchbox'].includes(reference.role))
      throw new PageActionPreconditionError('Use an editable iOS input from page_snapshot.');
    await this.closeScreenTouch();
    type TouchHandle = Awaited<ReturnType<typeof this.device.touch>>;
    type KeyboardHandle = Awaited<ReturnType<TouchHandle['keyboard']>>;
    let touch: TouchHandle | undefined;
    let keyboard: KeyboardHandle | undefined;
    let keyboardPromise: Promise<KeyboardHandle> | undefined;
    let dispatched = false;
    let input: AxNode | undefined;
    const simulator = 'focusedInput' in this.device ? this.device : undefined;
    const touchPromise = this.device.touch(signal).then(handle => {
      touch = handle;
      keyboardPromise = handle.keyboard(signal).then(kb => {
        keyboard = kb;
        return kb;
      });
      // Prevent unhandled rejections if an earlier step throws before keyboardPromise is awaited.
      keyboardPromise.catch(() => {});
      return handle;
    });
    touchPromise.catch(() => {});
    const screenPromise = initialScreen
      ? Promise.resolve({ screen: initialScreen, fetchedAt: Date.now() })
      : this.screen(signal).then(screen => ({ screen, fetchedAt: Date.now() }));
    try {
      try {
        try {
          let { screen: current, fetchedAt: screenFetchedAt } = await screenPromise;
          const foregroundNodes = (screen: AxScreen) => appNodes(screen, foreground(screen));
          const isFocused = (node: AxNode) => node.focused || node.id === simulator?.focusedInput()?.id;
          let focused = foregroundNodes(current).find(node => isFocused(node) && ['textbox', 'searchbox'].includes(node.role));
          if (reference && (!focused || !sameField(reference, focused) || focused.id !== reference.id)) {
            if (current.width > current.height && this.phone.connection !== 'simulator')
              throw new PageActionPreconditionError('Keep the iPhone in portrait orientation when focusing by touch.');
            const nodes = foregroundNodes(current);
            const target = uniqueNode(reference, nodes, sameNode);
            const point = target && visibleCenter(target, current, bottomTabBarTop(nodes, current));
            if (!point) throw new PageActionPreconditionError('The requested iOS input moved. Take a fresh snapshot.');
            const activeTouch = await touchPromise;
            this.invalidate();
            dispatched = true;
            if (target && 'tap' in activeTouch) await activeTouch.tap(target);
            else await activeTouch.gesture(point, point, current, 55, signal);
            await delay(250, undefined, { signal });
            this.device.ax.close();
            current = await this.screen(signal);
            screenFetchedAt = Date.now();
            focused = uniqueNode(reference, foregroundNodes(current), sameField);
            if (!focused || !isFocused(focused)) throw new Error('The selected field did not report focus.');
          }
          if (!focused || focused.disabled || !['textbox', 'searchbox'].includes(focused.role))
            throw new PageActionPreconditionError('Focus an editable field on the iPhone before typing.');
          const expected = focused;
          if (clear && !text && expected.value === '') return { typed: true, textLength: 0 };
          await touchPromise;
          const activeKeyboard = await keyboardPromise!;
          const send = async () => {
            let field: AxNode | undefined = expected;
            if (Date.now() - screenFetchedAt >= 1200) {
              const fresh = await this.screen(signal);
              field = foregroundNodes(fresh).find(node => node.id === expected.id && isFocused(node) && sameField(expected, node));
              if (!field) throw new PageActionPreconditionError('The focused iPhone input changed before typing.');
            }
            signal.throwIfAborted();
            input = field;
            dispatched = true;
            this.invalidate();
            if ('typeText' in activeKeyboard) await activeKeyboard.typeText(text, field, clear);
            else {
              if (clear) await activeKeyboard.press(0x04, [0xe3]);
              if (text) await activeKeyboard.commandV();
              else await activeKeyboard.press(0x2a);
            }
            await delay(200, undefined, { signal });
          };
          if (text && 'paste' in this.device) await this.device.paste(text, signal, send);
          else await send();
          if (!input) throw new Error('The iPhone did not dispatch typing.');
          const before = input;
          // Verify inserted text before removing the virtual keyboard so iOS does
          // not trigger a software keyboard show animation mid-AX dump.
          this.device.ax.close();
          const updated = await this.screen(signal);
          const original = updated.nodes.find(node => node.id === before.id);
          // An editable view may be recreated when its content changes.
          const matches = updated.nodes.filter(node => (node.focused || node.id === simulator?.focusedInput()?.id) && node.pid === before.pid
            && node.role === before.role && node.label === before.label);
          const field = original ?? (matches.length === 1 ? matches[0] : undefined);
          if (clear ? field?.value !== text : !field?.value?.includes(text) || field.value === before.value)
            throw new Error('The iPhone accessibility tree did not show the inserted text.');
          return { typed: true, textLength: text.length };
        } finally {
          await touchPromise.catch(() => {});
          const kb = keyboard ?? await keyboardPromise?.catch(() => undefined);
          await kb?.close();
        }
      } finally {
        await touchPromise.catch(() => {});
        await touch?.close();
      }
    } catch (error) {
      if (!dispatched) throw error;
      throw new PageActionDispatchUncertainError('The iPhone did not confirm typing. Take a fresh snapshot before retrying.', { cause: error });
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

  async captureScreen(signal: AbortSignal): Promise<CapturedScreenImage> {
    if (this.phone.connection === 'simulator') {
      const bytes = await simctl(['io', this.phone.id, 'screenshot', '--type=jpeg', '-'], signal);
      const meta = parseImageDimensions(bytes);
      if (!meta) throw new Error('The iOS Simulator did not return a valid screenshot.');
      return { bytes, ...meta };
    }
    if (!this.canScreenshot) throw new PageActionPreconditionError('The iPhone does not offer its screenshot service.');
    const bytes = await this.device.apps.screenshot(signal);
    const meta = parseImageDimensions(bytes);
    if (!meta) throw new Error('The iPhone did not return a valid screenshot.');
    return { bytes, ...meta };
  }

  async performScreenAction(action: ScreenActionRequest, signal: AbortSignal): Promise<void> {
    if (this.phone.connection !== 'simulator') {
      const unit: Size = { width: 1000, height: 1000 };
      const unitPoint = (x: number, y: number): Point => ({
        x: Math.max(0, Math.min(1, x)) * unit.width,
        y: Math.max(0, Math.min(1, y)) * unit.height,
      });
      if (action.action === 'tap' || action.action === 'drag') {
        const from = action.action === 'tap'
          ? unitPoint(action.x, action.y)
          : unitPoint(action.fromX, action.fromY);
        const to = action.action === 'tap'
          ? from
          : unitPoint(action.toX, action.toY);
        const duration = action.action === 'tap'
          ? 45
          : Math.round(Math.max(80, Math.min(1500, action.durationMs ?? 260)));
        this.invalidate();
        const touch = await this.acquireScreenTouch(signal);
        try {
          await touch.gesture(from, to, unit, duration, signal);
        } catch (error) {
          await this.closeScreenTouch();
          throw error;
        }
        return;
      }
      if (action.action === 'home') {
        this.invalidate();
        const touch = await this.acquireScreenTouch(signal);
        const keyboard = await touch.keyboard(signal);
        try {
          await keyboard.press(0x0b, [0xe3]);
        } finally {
          await keyboard.close().catch(() => {});
        }
        return;
      }
      return;
    }

    const clampPoint = (ratio: number, limit: number) =>
      Math.max(1, Math.min(limit - 1, ratio * limit));
    if (action.action === 'tap') {
      await this.gesture(signal, screen => {
        const point = { x: clampPoint(action.x, screen.width), y: clampPoint(action.y, screen.height) };
        return { from: point, to: point };
      }, 55);
      return;
    }
    if (action.action === 'drag') {
      const duration = Math.round(Math.max(80, Math.min(2000, action.durationMs ?? 350)));
      await this.gesture(signal, screen => ({
        from: { x: clampPoint(action.fromX, screen.width), y: clampPoint(action.fromY, screen.height) },
        to: { x: clampPoint(action.toX, screen.width), y: clampPoint(action.toY, screen.height) },
      }), duration);
      return;
    }
    if (action.action === 'home') {
      await this.gesture(signal, screen => ({
        from: { x: screen.width / 2, y: Math.max(1, screen.height - 2) },
        to: { x: screen.width / 2, y: screen.height * 0.55 },
      }), 180);
    }
  }

  async invoke({ action, data, deadline }: ProviderActionContext) {
    if (action === 'browser_release') {
      this.invalidate();
      return { released: true };
    }
    if (action === 'tab_list') return { tabs: [{ id: 1, tabId: 1, title: this.title, url: '', kind: 'screen', appId: this.appId, active: true }] };
    if (data.tabId !== 1) throw new PageActionPreconditionError('Run tab_list to obtain the iOS screen tabId.');
    const signal = withinDeadline(deadline, undefined, action === 'page_wait' ? 300_000 : 15_000);
    if (action === 'page_snapshot') {
      validate(action, data, ['mode', 'depth', 'maxNodes', 'maxChars', 'ocr']);
      if (data.mode !== undefined && data.mode !== 'full') throw new PageActionPreconditionError('Native iOS snapshots support mode full.');
      if (data.ocr !== undefined && data.ocr !== 'auto' && data.ocr !== 'always' && data.ocr !== 'off')
        throw new PageActionPreconditionError('Native iOS snapshots support ocr of auto, always, or off.');
      return this.snapshot(data, signal);
    }
    if (action === 'get_logs') {
      validate(action, data, ['limit', 'level', 'filter']);
      const limit = nativeNumber(data.limit, 'limit', 100, 1000);
      const level = typeof data.level === 'string' ? data.level.toLowerCase() : 'all';
      if (!['all', 'log', 'info', 'warn', 'error'].includes(level))
        throw new PageActionPreconditionError('get_logs level must be all, log, info, warn, or error.');
      const filter = typeof data.filter === 'string' && data.filter ? data.filter : undefined;
      return this.device.readLogs({ limit, level, filter, bundleId: this.appId }, signal);
    }
    if (action === 'page_screenshot') {
      validate(action, data, ['format']);
      if (!this.canScreenshot) throw new PageActionPreconditionError('The iPhone does not offer its screenshot service.');
      if (data.format !== undefined && data.format !== 'png') throw new PageActionPreconditionError('Native iOS screenshots use PNG.');
      if (this.appPid !== undefined) await this.screen(signal);
      const screenshot = nativePng(await this.device.apps.screenshot(signal), this.title);
      if (this.appPid !== undefined) await this.screen(signal);
      this.screenshotSize = screenshot.meta;
      return screenshot;
    }
    if (action === 'page_type' && this.device.canType) {
      validate(action, data, ['selector', 'text', 'clearFirst']);
      if (typeof data.selector !== 'string' || typeof data.text !== 'string' ||
          (data.clearFirst !== undefined && typeof data.clearFirst !== 'boolean'))
        throw new PageActionPreconditionError('Supply text and a current input @eN or :focus.');
      const reference = data.selector === ':focus' ? undefined : this.refs.get(data.selector);
      if (data.selector !== ':focus' && !reference)
        throw new PageActionPreconditionError('Use a current input @eN or :focus to type.');
      return this.typeIntoFocus(data.text, data.clearFirst === true, reference, signal);
    }
    if (action === 'page_press') {
      validate(action, data, ['key', 'modifiers', 'pressMode']);
      if (data.pressMode !== undefined && !['auto', 'keyboard'].includes(String(data.pressMode)))
        throw new PageActionPreconditionError('Use pressMode auto or keyboard for an iOS native target.');
      const allowAxFallback = this.appPid === undefined && this.phone.connection !== 'simulator';
      return this.pressKeyboard(data.key, data.modifiers, signal, allowAxFallback ? async () => {
        try {
          await this.screen(AbortSignal.any([signal, AbortSignal.timeout(2500)]));
        } catch (error) {
          if (isPageActionPreconditionError(error) || signal.aborted) throw error;
        }
      } : undefined);
    }
    if (action === 'page_wait') {
      validate(action, data, ['time', 'selector', 'state', 'text', 'exact', 'timeout', 'interval']);
      const previous = typeof data.selector === 'string' ? this.refs.get(data.selector) : undefined;
      if (typeof data.selector === 'string' && !previous)
        throw new PageActionPreconditionError('Use a current @eN from page_snapshot.');
      return waitForNative(data, signal, async () => {
        this.device.ax.close();
        const screen = await this.screen(signal);
        const nodes = appNodes(screen);
        const tabBarTop = bottomTabBarTop(nodes, screen);
        const selected = previous && uniqueNode(previous, nodes, sameField);
        return nodes.map(node => ({ text: [node.label, node.value ?? ''], visible: !!visibleCenter(node, screen, tabBarTop), referenced: node === selected }));
      });
    }
    if (action === 'page_click') {
      validate(action, data, ['selector', 'point', 'clickMode', 'longPress', 'durationMs', 'clickCount']);
      if (data.clickMode !== undefined && !['auto', 'touch'].includes(String(data.clickMode)))
        throw new PageActionPreconditionError('Native iOS clicks use touch input.');
      if (data.longPress !== undefined && typeof data.longPress !== 'boolean')
        throw new PageActionPreconditionError('longPress must be a boolean.');
      const longPress = data.longPress === true;
      const clickCount = data.clickCount === undefined ? 1 : nativeNumber(data.clickCount, 'clickCount', 1, 2);
      if (longPress && clickCount > 1)
        throw new PageActionPreconditionError('longPress cannot be combined with clickCount > 1.');
      const duration = longPress ? nativeNumber(data.durationMs, 'durationMs', 800, 5000) : 55;
      if (typeof data.selector === 'string' && data.point === undefined) {
        const ocr = this.ocrRefs.get(data.selector);
        if (ocr) {
          await this.gesture(signal, screen => {
            const pt = { x: ocr.cx * screen.width, y: ocr.cy * screen.height };
            return { from: pt, to: pt };
          }, duration, undefined, undefined, clickCount);
        } else {
          const previous = this.refs.get(data.selector);
          if (!previous) throw new PageActionPreconditionError('Use a current @eN from page_snapshot.');
          await this.tapReference(previous, signal, undefined, false, duration, clickCount, data.selector);
        }
      } else {
        if (data.selector !== undefined || data.point === undefined)
          throw new PageActionPreconditionError('Supply a snapshot ref or a screen point.');
        await this.gesture(signal,
          screen => this.scalePoints(data.point, data.point, screen, this.screenshotSize),
          duration,
          undefined,
          screenshot => {
            if (!screenshot) return undefined;
            if (!inside(data.point, screenshot))
              throw new PageActionPreconditionError('Supply points inside the current iPhone viewport.');
            return { from: data.point, to: data.point, size: screenshot };
          },
          clickCount);
      }
      return {
        clicked: true,
        ...(longPress ? { longPress: true, durationMs: duration } : {}),
        ...(clickCount === 2 ? { clickCount: 2 } : {}),
      };
    }
    if (action === 'page_drag') {
      validate(action, data, ['from', 'to', 'fingers', 'dragMode', 'durationMs']);
      if (data.dragMode !== undefined && !['auto', 'touch'].includes(String(data.dragMode)))
        throw new PageActionPreconditionError('Native iOS drags use touch input.');
      const duration = data.durationMs ?? 600;
      if (typeof duration !== 'number' || !Number.isFinite(duration) || duration < 100 || duration > 2000)
        throw new PageActionPreconditionError('Native iOS drag duration must be 100–2000 ms.');
      if (data.fingers !== undefined) {
        if (!Array.isArray(data.fingers) || data.fingers.length < 2 || data.fingers.length > 5)
          throw new PageActionPreconditionError('Multi-touch page_drag requires fingers with 2 to 5 { from, to } paths.');
        await this.closeScreenTouch();
        const touch = await this.device.touch(signal).catch(error => {
          throw new PageActionPreconditionError('Could not prepare the iPhone touch service.', { cause: error });
        });
        try {
          const screen = await this.screen(signal);
          if (screen.width > screen.height && this.phone.connection !== 'simulator')
            throw new PageActionPreconditionError('Keep the iPhone in portrait orientation before sending input.');
          const nodes = appNodes(screen);
          const tabBarTop = bottomTabBarTop(nodes, screen);
          const resolveEndpoint = (target: unknown) => {
            if (typeof target !== 'string') return this.scalePoints(target, target, screen, this.screenshotSize).from;
            const ocr = this.ocrRefs.get(target);
            if (ocr) return { x: ocr.cx * screen.width, y: ocr.cy * screen.height };
            const ref = this.refs.get(target);
            const node = ref && uniqueNode(ref, nodes, sameNode);
            const point = node && visibleCenter(node, screen, tabBarTop);
            if (!point) throw new PageActionPreconditionError('Use a current visible @eN for the multi-touch endpoint.');
            return point;
          };
          const paths = data.fingers.map(entry => {
            if (!entry || typeof entry !== 'object' || !('from' in entry) || !('to' in entry))
              throw new PageActionPreconditionError('Each fingers entry must include from and to.');
            return { from: resolveEndpoint(entry.from), to: resolveEndpoint(entry.to) };
          });
          this.invalidate();
          await touch.multiGesture(paths, screen, duration, signal);
          await delay(250, undefined, { signal });
        } finally {
          this.device.ax.close();
          await touch.close();
        }
        return { dragged: true, fingers: data.fingers.length };
      }
      const pointDrag = typeof data.from !== 'string' && typeof data.to !== 'string';
      await this.gesture(signal, screen => {
        const nodes = appNodes(screen);
        const tabBarTop = bottomTabBarTop(nodes, screen);
        const endpoint = (target: unknown) => {
          if (typeof target !== 'string') return this.scalePoints(target, target, screen, this.screenshotSize).from;
          const ocr = this.ocrRefs.get(target);
          if (ocr) return { x: ocr.cx * screen.width, y: ocr.cy * screen.height };
          const ref = this.refs.get(target);
          const node = ref && uniqueNode(ref, nodes, sameNode);
          const point = node && visibleCenter(node, screen, tabBarTop);
          if (!point) throw new PageActionPreconditionError('Use a current visible @eN for the drag endpoint.');
          return point;
        };
        return { from: endpoint(data.from), to: endpoint(data.to) };
      }, duration, undefined, pointDrag ? screenshot => {
        if (!screenshot) return undefined;
        if (!inside(data.from, screenshot) || !inside(data.to, screenshot))
          throw new PageActionPreconditionError('Supply points inside the current iPhone viewport.');
        return { from: data.from, to: data.to, size: screenshot };
      } : undefined);
      return { dragged: true };
    }
    if (action === 'page_scroll') {
      validate(action, data, ['direction', 'distance', 'selector']);
      if (!['up', 'down', 'left', 'right'].includes(String(data.direction)))
        throw new PageActionPreconditionError('Native iOS scroll supports direction up, down, left, or right.');
      const horizontal = data.direction === 'left' || data.direction === 'right';
      const distance = data.distance === undefined ? undefined : nativeNumber(data.distance, 'distance', 400, 10_000);
      await this.gesture(signal, screen => {
        const ref = typeof data.selector === 'string' ? this.refs.get(data.selector) : undefined;
        const area = ref && uniqueNode(ref, appNodes(screen), sameNode);
        if (data.selector !== undefined && !area?.rect)
          throw new PageActionPreconditionError('Use a current @eN inside the foreground scroll area.');
        const rect = area?.rect ?? { x: 0, y: 0, width: screen.width, height: screen.height };
        if (horizontal) {
          const x = Math.max(rect.x, 0);
          const width = Math.min(rect.x + rect.width, screen.width) - x;
          const y = (Math.max(rect.y, 0) + Math.min(rect.y + rect.height, screen.height)) / 2;
          const endX = distance === undefined ? x + width * 0.25 : x + Math.max(width * 0.15, width * 0.75 - distance);
          if (width < 8 || y <= 0 || y >= screen.height)
            throw new PageActionPreconditionError('The iOS scroll area is outside the viewport.');
          const left = { x: endX, y };
          const right = { x: x + width * 0.75, y };
          return data.direction === 'right' ? { from: right, to: left } : { from: left, to: right };
        }
        const x = (Math.max(rect.x, 0) + Math.min(rect.x + rect.width, screen.width)) / 2;
        const y = Math.max(rect.y, 0);
        const height = Math.min(rect.y + rect.height, screen.height) - y;
        const end = distance === undefined ? y + height * 0.29 : y + Math.max(height * 0.15, height * 0.75 - distance);
        if (height < 8 || x <= 0 || x >= screen.width)
          throw new PageActionPreconditionError('The iOS scroll area is outside the viewport.');
        const top = { x, y: end };
        const bottom = { x, y: y + height * 0.75 };
        return data.direction === 'down' ? { from: bottom, to: top, scroll: distance === undefined }
          : { from: top, to: bottom, scroll: distance === undefined };
      }, 420, undefined, data.selector === undefined ? screenshot => {
        const size = screenshot ?? (distance === undefined ? { width: 1000, height: 1000 } : undefined);
        if (!size) return undefined;
        if (horizontal) {
          const y = size.height / 2;
          const endX = distance === undefined ? size.width * 0.25 : Math.max(size.width * 0.15, size.width * 0.75 - distance);
          const left = { x: endX, y };
          const right = { x: size.width * 0.75, y };
          return data.direction === 'right' ? { from: right, to: left, size } : { from: left, to: right, size };
        }
        const x = size.width / 2;
        const end = distance === undefined ? size.height * 0.29 : Math.max(size.height * 0.15, size.height * 0.75 - distance);
        const top = { x, y: end };
        const bottom = { x, y: size.height * 0.75 };
        return data.direction === 'down' ? { from: bottom, to: top, size } : { from: top, to: bottom, size };
      } : undefined);
      return { scrolled: true, direction: data.direction };
    }
    throw new PageActionPreconditionError(`${action} is unavailable for native iOS App targets.`);
  }
}
