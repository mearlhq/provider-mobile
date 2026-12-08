import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  buildPageDragDomExpression,
  buildPageDragPath,
  buildTreesFromDOMSnapshot,
  checkPageActionPrecondition,
  clickElementViaJS,
  countSnapshotNodes,
  createPageClickResult,
  filterSnapshotTree,
  filterSnapshotTreeByQuery,
  formatSnapshotNode,
  formatSnapshotWithLimits,
  getDragCoordsFromNode,
  hasInteractiveSnapshotNode,
  inspectElementsInPage,
  INVALID_NATIVE_SELECTOR_HINT,
  limitPageSnapshotQueryMatches,
  PageActionDispatchUncertainError,
  PageActionPreconditionError,
  resolvePageDragInput,
  resolvePageNavigateInput,
  resolvePageInspectInput,
  resolvePageScrollInput,
  resolvePageSnapshotQuery,
  scrollElementInPage,
  splitObservedActionPayload,
  typeIntoElement,
  unwrapPageDragDomResult,
  unwrapPageInspectResult,
  unwrapPageScrollResult,
  validatePageElementSelector,
  type PageActResult,
  type PageClickDispatchTarget,
  type PageClickParams,
  type PageClickRequestedTarget,
  type PageDragDomExecutionResult,
  type PageDragEndpoint,
  type PageDragParams,
  type PageDownloadParams,
  type PageInspectExecutionResult,
  type PageInspectParams,
  type PageNavigateParams,
  type PageScrollExecutionResult,
  type PageScrollParams,
  type PageSnapshotParams,
  type PageTypeParams,
  type SetRuleParams,
} from '@mearl/browser-core';
import type { JsonObject, JsonValue } from '@mearl/provider';
import { captureSafariDom, hoverOnSafariNode, resolveSafariDragTargets, runOnSafariRef, type SafariCapture, type SafariDragTarget, type SafariRef } from './safari-dom.js';
import {
  prepareSafariSyncDirectory, readSafariDownload, readSafariDownloadRequest, resolveSafariDownload,
  safariSystemDownloadLimit, safariSystemFilename, SafariDownloads,
} from './safari-download.js';
import { inspectSafariLocalSelection, readSafariLocalSlice, showSafariLocalFilePicker, type SafariLocalSelection } from './safari-local-file.js';
import { markSafariInputTarget, removeSafariInputTarget } from './safari-native-input.js';
import { SafariDownloadHandoff, SafariDownloadUnobserved, type SafariCaptureDownload } from './ios/download-capture.js';
import type { SafariHeaderRuleControl } from './ios/web-cdp.js';
import type { IosHostedInput, IosNative } from './ios-native.js';
import type { OpenSafariPickerSession } from './ios/web-cdp.js';
import type { AxNode } from './ios/accessibility.js';
import { traverseSafariHistory } from './safari-history.js';
import type { SafariBridge } from './safari-bridge.js';
import { SafariTabs } from './safari-tabs.js';
import { assignSafariFiles, withStagedSafariFiles } from './safari-upload.js';
import type { BrowserConnection } from './transport.js';

type Request = Parameters<BrowserConnection['invoke']>[0];
export type SafariNativeDispatch = (
  bundleId: string, input: IosHostedInput, verifyPage: () => Promise<void>, deadline?: number,
) => Promise<unknown>;

export type SafariNativeAccess = <T>(
  bundleId: string, deadline: number | undefined, run: (native: IosNative) => Promise<T>,
) => Promise<T>;

function canReadNativeSnapshot(data: Request['data']) {
  return (data.mode === undefined || data.mode === 'full') && data.rootSelector === undefined &&
    data.rootRef === undefined && data.query === undefined && data.includeWebMcp === undefined &&
    (data.ancestorDepth === undefined || data.ancestorDepth === 0);
}

function couldBeBlockedWebPage(error: unknown) {
  return error instanceof Error && /(?:timed out|deadline exceeded|did not respond|disconnected before returning|did not attach the Web Inspector page)/i.test(error.message);
}

export function usesNativeSafariInput({ action, data }: Request) {
  return (action === 'page_click' && data?.clickMode === 'touch') ||
    (action === 'page_drag' && data?.dragMode === 'touch') ||
    (action === 'page_press' && data?.pressMode === 'keyboard') ||
    (action === 'page_download' && (data?.trigger as { clickMode?: unknown } | undefined)?.clickMode === 'touch');
}

type RefAction = 'page_click' | 'page_type' | 'page_scroll' | 'page_upload' | 'page_hover';
export type SafariEvaluate = <T>(
  expression: string,
  args?: JsonValue[],
  deadline?: number,
) => Promise<{ result: T } & Record<string, unknown>>;

interface ElementRef extends SafariRef {
  role: string;
  name: string;
  frameId?: string;
}

export class SafariActions {
  private readonly key = `mearl.mobile.${randomUUID()}`;
  private readonly refs = new Map<number, Map<string, ElementRef>>();
  private readonly nativeRefs = new Map<number, { bundleId: string; refs: Map<string, AxNode> }>();
  private lastVisibleTab?: number;
  private readonly historyInProgress = new Set<number>();
  private readonly timezones = new Set<number>();
  private readonly tabs: SafariTabs;
  private readonly downloads = new SafariDownloads();
  private nextRef = 1;

  constructor(
    private readonly connection: BrowserConnection, bridge?: SafariBridge, private readonly nativeDispatch?: SafariNativeDispatch,
    private readonly captureDownload?: SafariCaptureDownload,
    private readonly nativeAccess?: SafariNativeAccess,
    private readonly systemDownloads?: { directory?: string; picker?: OpenSafariPickerSession },
    private readonly headerRules?: SafariHeaderRuleControl,
    private readonly simulator = false,
  ) {
    this.tabs = new SafariTabs(connection, bridge, simulator);
  }

  usesNative(request: Request) {
    if (usesNativeSafariInput(request) || (request.action === 'page_download' && this.systemDownloads?.picker)) return true;
    if (!this.nativeAccess) return false;
    return (request.action === 'page_snapshot' && canReadNativeSnapshot(request.data)) ||
      ((request.action === 'page_click' || request.action === 'page_type') &&
       this.nativeRefs.has(request.data.tabId as number));
  }

  private evaluate(request: Request): SafariEvaluate {
    return async <T>(expression: string, args: JsonValue[] = [], deadline = request.deadline) => {
      return await this.connection.invoke({
        ...request,
        deadline,
        action: 'page_eval',
        data: {
          tabId: request.data?.tabId, expression, args, observe: false,
          ...(request.data?.frameId !== undefined ? { frameId: request.data.frameId } : {}),
        },
      }) as { result: T } & Record<string, unknown>;
    };
  }

  private ref(tabId: number, selector: string): ElementRef {
    const found = this.refs.get(tabId)?.get(selector);
    if (!found) throw new Error(`Ref ${selector} not found. Run page_snapshot again.`);
    return found;
  }

  private async capture(
    request: Request,
    key: string,
    rootSelector?: string,
    rootRef?: ElementRef,
    ancestorDepth = 0,
    depth?: number,
    frameId = rootRef?.frameId,
  ) {
    const captureId = randomUUID();
    const scoped = frameId ? { ...request, data: { ...request.data, frameId } } : request;
    const { result } = await this.evaluate(scoped)<SafariCapture>(captureSafariDom.toString(), [
      key, captureId, rootSelector ?? null,
      rootRef ? { captureId: rootRef.captureId, index: rootRef.index, key: this.key } : null, ancestorDepth,
    ]);
    if (!result) throw new Error('Safari DOM capture returned no result.');
    if (result.error) throw new Error(result.error);
    const refs = new Map<string, ElementRef>();
    const [tree] = buildTreesFromDOMSnapshot(result.capture, {
      depth,
      registerRef: ({ backendNodeId, role, name }) => {
        const ref = `@e${this.nextRef++}`;
        refs.set(ref, { captureId, index: backendNodeId, role, name, frameId });
        return ref;
      },
    });
    return { tree: tree?.tree ?? null, refs, viewport: new Set(result.viewportIds), truncated: result.truncated, hasFrames: result.hasFrames, visible: result.visible };
  }

  private async domSnapshot(request: Request): Promise<unknown> {
    const { tabId, mode = 'full', rootSelector, rootRef, ancestorDepth = 0, depth, maxChars, maxNodes, includeWebMcp, query: input } = (request.data ?? {}) as unknown as PageSnapshotParams;
    if (!['full', 'interactive', 'viewport', 'dom'].includes(mode)) {
      throw new Error('page_snapshot: mode must be one of full, interactive, viewport, dom');
    }
    if (includeWebMcp !== undefined) throw new Error('page_snapshot: iOS Safari DOM snapshots cannot include WebMCP tools.');
    if (rootSelector !== undefined && (typeof rootSelector !== 'string' || !rootSelector.trim())) {
      throw new Error('page_snapshot: rootSelector must be a non-empty CSS selector');
    }
    if (rootRef !== undefined && (typeof rootRef !== 'string' || !/^@e\d+$/.test(rootRef))) {
      throw new Error('page_snapshot: rootRef must be a snapshot ref like "@e3"');
    }
    if (rootRef && rootSelector) throw new Error('page_snapshot: rootSelector and rootRef are mutually exclusive');
    if (!Number.isInteger(ancestorDepth) || ancestorDepth < 0 || ancestorDepth > 20) {
      throw new Error('page_snapshot: ancestorDepth must be an integer between 0 and 20');
    }
    if (ancestorDepth && !rootRef) throw new Error('page_snapshot: ancestorDepth requires rootRef');
    const query = resolvePageSnapshotQuery(input);
    const captured = await this.capture(request, this.key, rootSelector, rootRef ? this.ref(tabId, rootRef) : undefined, ancestorDepth, depth);
    if (captured.visible) this.lastVisibleTab = tabId;
    else if (this.lastVisibleTab === tabId) this.lastVisibleTab = undefined;
    let omittedFrames = 0;
    if (!rootSelector && !rootRef && captured.tree && captured.hasFrames && (mode === 'full' || mode === 'dom')) {
      const frameDeadline = Math.min(request.deadline ?? Infinity, Date.now() + 6_000);
      try {
        const { frames } = await this.connection.invoke({
          ...request, deadline: frameDeadline, action: 'page_frames', data: { tabId },
        }) as { frames: Array<{ frameId: string; name?: string; url?: string; isMainFrame: boolean }> };
        const childFrames = frames.filter(frame => !frame.isMainFrame);
        omittedFrames = Math.max(0, childFrames.length - 6);
        for (const frame of childFrames.slice(0, 6)) {
          try {
            const child = await this.capture({ ...request, deadline: frameDeadline }, this.key, undefined, undefined, 0, depth, frame.frameId);
            if (!child.tree) continue;
            (captured.tree.children ??= []).push({ role: 'iframe', name: frame.name || frame.url || '', children: [child.tree] });
            for (const [ref, entry] of child.refs) captured.refs.set(ref, entry);
            captured.truncated ||= child.truncated;
          } catch {
            omittedFrames++;
          }
        }
      } catch {
        omittedFrames++;
      }
    }
    const inViewport = filterSnapshotTree(captured.tree, 'viewport', captured.viewport);
    const effectiveMode = mode === 'interactive' && !hasInteractiveSnapshotNode(inViewport) ? 'viewport' : mode;
    const rawTree = effectiveMode === 'interactive'
      ? filterSnapshotTree(inViewport, 'interactive')
      : effectiveMode === 'viewport' ? inViewport : captured.tree;
    const { tree, matches: allMatches } = query ? filterSnapshotTreeByQuery(rawTree, query) : { tree: rawTree, matches: [] };
    const limited = limitPageSnapshotQueryMatches(allMatches);
    const lines: string[] = [];
    if (tree) formatSnapshotNode(tree, 0, lines);
    const formatted = formatSnapshotWithLimits(lines.length ? lines : [query ? '(no matches)' : '(empty page)'], { maxChars, maxNodes });
    const visibleRefs = new Set(Array.from(formatted.snapshot.matchAll(/(?:^|\n)\s*(@e\d+)\s/g), match => match[1]));
    for (const match of limited.matches) if (match.ref) visibleRefs.add(match.ref);
    this.refs.set(tabId, new Map([...captured.refs].filter(([ref]) => visibleRefs.has(ref))));
    return {
      ...formatted,
      elementCount: countSnapshotNodes(tree),
      mode,
      ...(effectiveMode !== mode ? { fallbackMode: effectiveMode } : {}),
      source: 'dom',
      ...(rootSelector ? { rootSelector } : {}),
      ...(rootRef ? { rootRef, ancestorDepth } : {}),
      ...(query ? { query, matches: limited.matches, matchCount: allMatches.length, ...(limited.truncated ? { matchesTruncated: true } : {}) } : {}),
      ...(captured.truncated || omittedFrames ? { truncated: true } : {}),
      ...(omittedFrames ? { omittedFrames } : {}),
    };
  }

  private async snapshot(request: Request) {
    const tabId = request.data.tabId as number;
    this.nativeRefs.delete(tabId);
    try { return await this.domSnapshot(request); }
    catch (error) {
      if (!this.nativeAccess || !canReadNativeSnapshot(request.data) || !couldBeBlockedWebPage(error))
        throw error;
      const listing = await this.tabs.list(request).catch(() => undefined);
      const bundleId = listing?.tabs?.find(tab => tab.tabId === tabId)?.bundleId;
      if (!bundleId || (this.lastVisibleTab !== tabId &&
          listing?.tabs.filter(tab => tab.bundleId === bundleId).length !== 1)) throw error;
      const { result, refs } = await this.nativeAccess(bundleId, request.deadline, native =>
        native.hostedSnapshot(bundleId, request.data, () => `@e${this.nextRef++}`, request.deadline));
      this.refs.delete(tabId);
      this.nativeRefs.set(tabId, { bundleId, refs });
      return { ...result, hint: 'Web Inspector is not responding. This snapshot shows the foreground iOS App, including native dialogs.' };
    }
  }

  private nativeRef(tabId: number, selector: unknown) {
    const target = this.nativeRefs.get(tabId);
    const ref = typeof selector === 'string' ? target?.refs.get(selector) : undefined;
    if (target && ref) return { bundleId: target.bundleId, ref };
  }

  private async evaluateAction<T>(
    request: Request & { action: RefAction | 'page_drag' },
    expression: string,
    args: JsonValue[],
    unwrap: (result: T) => unknown,
  ): Promise<unknown> {
    const { observe, diagnostics } = splitObservedActionPayload(request.action, request.data);
    const response = await this.connection.invoke({
      ...request,
      action: 'page_eval',
      data: {
        tabId: request.data?.tabId, expression, args,
        ...(request.data?.frameId !== undefined ? { frameId: request.data.frameId } : {}),
        observe: observe === false ? false : { ...observe },
        ...(diagnostics ? { diagnostics: { ...diagnostics } } : {}),
      },
    }) as { result: T } | PageActResult;
    if (!('action' in response)) return unwrap(response.result);

    // Keep the Native Host's observation envelope under the action the caller invoked.
    const { data, ...action } = response.action;
    const receipt = { ...action, name: request.action };
    if (!receipt.success || data === undefined) return { ...response, action: receipt };
    try {
      return { ...response, action: { ...receipt, data: unwrap(data.result) } };
    } catch (error) {
      return { ...response, action: { ...receipt, success: false, error: (error as Error).message, stage: 'precondition' } };
    }
  }

  private onRef<T>(
    request: Request & { action: RefAction },
    key: string,
    ref: ElementRef,
    fn: string,
    unwrap: (result: T) => unknown,
    args: JsonValue[] = [],
  ): Promise<unknown> {
    const expression = `(...args) => (${runOnSafariRef.toString()})(args[0], args[1], args[2], (${fn}), ...args.slice(3))`;
    const scoped = ref.frameId ? { ...request, data: { ...request.data, frameId: ref.frameId } } : request;
    return this.evaluateAction(scoped, expression, [key, ref.captureId, ref.index, ...args], unwrap);
  }

  private async nativePage(request: Request, keyboard: boolean) {
    const tabId = request.data?.tabId;
    const listing = await this.tabs.list(request);
    const bundleId = listing.tabs?.find(tab => tab.tabId === tabId)?.bundleId;
    if (!bundleId)
      throw new PageActionPreconditionError('The selected Safari/WebView tab could not be linked to an iOS App.');
    const evaluate = this.evaluate({ ...request, data: { tabId } });
    const verify = async () => {
      const { result: active } = await evaluate<boolean>(
        '(keyboard) => document.visibilityState === "visible" && (!keyboard || document.hasFocus())', [keyboard]);
      if (!active) throw new PageActionPreconditionError('Select this page on the iPhone before sending native input.');
    };
    await verify();
    return { bundleId, verify };
  }

  private async nativeTouch(
    request: Request, endpoints: readonly [string] | readonly [string, string], duration: number, frameId?: string,
  ) {
    const dispatch = this.nativeDispatch;
    if (!dispatch)
      throw new PageActionPreconditionError('iOS Web Inspector only provides DOM input without an iPhone native connection.');
    if (endpoints.length === 2 && endpoints[0] === endpoints[1])
      throw new PageActionPreconditionError('Use two distinct controls for trusted iOS drag.');
    const tabId = request.data?.tabId as number;
    const targets = endpoints.map(selector => {
      const ref = selector.startsWith('@e') ? this.ref(tabId, selector) : undefined;
      if (ref && frameId && ref.frameId !== frameId)
        throw new PageActionPreconditionError('The Safari snapshot reference identifies its own frame.');
      return { selector, ref, frameId: ref?.frameId ?? frameId, marker: `Mearl touch ${randomUUID()}` };
    });
    const now = Date.now();
    const deadline = Math.min(now + (this.simulator ? 45_000 : 15_000), request.deadline ?? Infinity);
    if (deadline <= now) throw new PageActionPreconditionError('The Safari touch deadline passed before dispatch.');
    const scopedRequest = { ...request, deadline };
    const { bundleId, verify } = await this.nativePage(scopedRequest, false);
    const cleanup: Array<() => Promise<unknown>> = [];
    try {
      for (const target of targets) {
        const scoped = { ...scopedRequest, data: { tabId, ...(target.frameId ? { frameId: target.frameId } : {}) } };
        const evaluate = this.evaluate(scoped);
        const expression = target.ref
          ? `(key, capture, index, marker, time) => (${runOnSafariRef.toString()})(key, capture, index, (${markSafariInputTarget.toString()}), marker, time)`
          : `(selector, marker, time) => (${markSafariInputTarget.toString()})(document.querySelector(selector), marker, time)`;
        const args = target.ref ? [this.key, target.ref.captureId, target.ref.index] : [target.selector];
        cleanup.push(() => evaluate(removeSafariInputTarget.toString(), [target.marker], Date.now() + 1500));
        const { result } = await evaluate<ReturnType<typeof markSafariInputTarget>>(expression,
          [...args, target.marker, Math.max(1, deadline - Date.now() + 1500)]);
        if (!result?.marked)
          throw new PageActionPreconditionError(result?.error ?? 'Safari could not mark the selected control for native touch.');
      }
      const markers = targets.length === 1 ? [targets[0].marker] as const : [targets[0].marker, targets[1].marker] as const;
      await dispatch(bundleId, { kind: 'touch', markers, duration }, verify, deadline);
    } finally {
      await Promise.allSettled(cleanup.map(restore => restore()));
    }
  }

  private async drag(request: Request, data: PageDragParams): Promise<unknown> {
    const input = checkPageActionPrecondition(() => resolvePageDragInput(data));
    if (input.dragMode === 'touch' && this.nativeDispatch) {
      if (typeof input.from !== 'string' || typeof input.to !== 'string')
        throw new PageActionPreconditionError('Trusted iOS drags require two CSS selectors or snapshot refs.');
      await this.nativeTouch(request, [input.from, input.to], Math.max(100, Math.min(2000, input.durationMs)));
      return { dragged: true, dispatchMode: 'touch', pointerType: 'touch' };
    }
    if (input.dragMode !== 'auto' && input.dragMode !== 'dom') {
      throw new PageActionPreconditionError('page_drag: iOS Web Inspector only provides DOM input. Use dragMode auto or dom, or send the gesture on the iPhone native target.');
    }
    const frameIds = [input.from, input.to].filter(endpoint => typeof endpoint === 'string' && endpoint.startsWith('@e'))
      .map(endpoint => this.ref(data.tabId, endpoint as string).frameId);
    if (new Set(frameIds).size > 1) throw new PageActionPreconditionError('page_drag: iOS Safari drag endpoints must be in the same frame');
    if (frameIds[0]) request = { ...request, data: { ...request.data, frameId: frameIds[0] } };
    const target = (endpoint: PageDragEndpoint): JsonValue => {
      const resolved: SafariDragTarget = typeof endpoint === 'string' && endpoint.startsWith('@e')
        ? checkPageActionPrecondition(() => this.ref(data.tabId, endpoint))
        : endpoint;
      return typeof resolved === 'string' ? resolved : { ...resolved };
    };
    const expression = `(key, from, to) => (${resolveSafariDragTargets.toString()})(key, from, to, (${getDragCoordsFromNode.toString()}))`;
    const { result } = await this.evaluate(request)<ReturnType<typeof resolveSafariDragTargets>>(
      expression, [this.key, target(input.from), target(input.to)],
    );
    if (!result) throw new PageActionPreconditionError('page_drag: Cannot resolve drag endpoints');
    if ('error' in result) throw new PageActionPreconditionError(`page_drag: ${result.error}`);
    const { start, end } = result;
    const from = { requested: input.from, point: { x: start.x, y: start.y }, ...('tag' in start ? { tag: start.tag, text: start.text } : {}) };
    const to = { requested: input.to, point: { x: end.x, y: end.y }, ...('tag' in end ? { tag: end.tag, text: end.text } : {}) };
    if (Math.hypot(to.point.x - from.point.x, to.point.y - from.point.y) < 1) {
      throw new PageActionPreconditionError('page_drag: resolved endpoints must be at least 1 viewport pixel apart');
    }
    const path = buildPageDragPath(from.point, to.point, input.durationMs);
    return this.evaluateAction<PageDragDomExecutionResult>(
      { ...request, action: 'page_drag' },
      `() => ${buildPageDragDomExpression(from.point, path.points, 'touch')}`,
      [],
      result => ({
        ...unwrapPageDragDomResult(result),
        from, to, dispatchMode: 'dom', pointerType: 'touch', durationMs: input.durationMs,
      }),
    );
  }

  private async inspect(request: Request, data: PageInspectParams) {
    const input = checkPageActionPrecondition(() => resolvePageInspectInput(data));
    const selector = input.selector;
    if (!selector?.startsWith('@e')) return this.connection.invoke(request);

    const ref = checkPageActionPrecondition(() => this.ref(data.tabId, selector));
    const expression = `(...args) => (${runOnSafariRef.toString()})(args[0], args[1], args[2], (node, ...options) =>
      (${inspectElementsInPage.toString()}).call(node, undefined, ...options), ...args.slice(3))`;
    const scoped = ref.frameId ? { ...request, data: { ...request.data, frameId: ref.frameId } } : request;
    const { result } = await this.evaluate(scoped)<PageInspectExecutionResult>(expression, [
      this.key, ref.captureId, ref.index, input.filter, input.styles, input.maxResults,
      INVALID_NATIVE_SELECTOR_HINT, input.includeOuterHTML,
    ]);
    return unwrapPageInspectResult(result, `Cannot inspect element for ref ${selector}`);
  }

  private async upload(request: Request & { action: 'page_upload' }) {
    const data = request.data ?? {};
    const selector = data.selector;
    if (typeof selector !== 'string' || !selector.trim())
      throw new PageActionPreconditionError('page_upload: Provide a CSS selector or snapshot ref.');
    checkPageActionPrecondition(() => validatePageElementSelector(selector, 'page_upload'));
    const ref = selector.startsWith('@e') ? this.ref(data.tabId as number, selector) : undefined;
    const scoped = ref?.frameId ? { ...request, data: { ...data, frameId: ref.frameId } } : request;
    const key = `${this.key}:upload:${randomUUID()}`;
    const unwrap = (result: ReturnType<typeof assignSafariFiles>) => {
      if (!result || result.error) throw new PageActionPreconditionError(result?.error ?? 'Safari did not select files.');
      return result;
    };
    return withStagedSafariFiles(data.filePaths, key, this.evaluate(scoped), () => ref
      ? this.onRef(request, this.key, ref, assignSafariFiles.toString(), unwrap, [key])
      : this.evaluateAction(
        request, `(selector, key) => (${assignSafariFiles.toString()})(document.querySelector(selector), key)`,
        [selector, key], unwrap,
      ));
  }

  private hover(request: Request & { action: 'page_hover' }) {
    const { tabId, selector } = request.data ?? {};
    if (typeof selector !== 'string' || !selector.trim())
      throw new PageActionPreconditionError('page_hover: Provide a CSS selector or snapshot ref.');
    checkPageActionPrecondition(() => validatePageElementSelector(selector, 'page_hover'));
    const key = `${this.key}:hover`;
    const unwrap = (result: ReturnType<typeof hoverOnSafariNode>) => {
      if (!result || result.error) throw new PageActionPreconditionError(result?.error ?? 'Safari hover returned no result.');
      return result;
    };
    return selector.startsWith('@e')
      ? this.onRef(request, this.key, this.ref(tabId as number, selector), hoverOnSafariNode.toString(), unwrap, [key])
      : this.evaluateAction(
        request, `(selector, key) => (${hoverOnSafariNode.toString()})(document.querySelector(selector), key)`,
        [selector, key], unwrap,
      );
  }

  private async click(request: Request, data: PageClickParams): Promise<unknown> {
    const { tabId, selector, text, role, exact, scope, point, frameId, coordinateSpace, clickMode = 'auto' } = data;
    const native = this.nativeRef(tabId, selector);
    if (native && this.nativeAccess) {
      if (!['auto', 'touch'].includes(clickMode) || text !== undefined || frameId !== undefined ||
          point !== undefined || scope !== undefined || role !== undefined || exact !== undefined || coordinateSpace !== undefined)
        throw new PageActionPreconditionError('Click the native iOS control by its snapshot ref with clickMode auto or touch.');
      this.nativeRefs.delete(tabId);
      return this.nativeAccess(native.bundleId, request.deadline, target =>
        target.hostedClick(native.bundleId, native.ref, request.deadline));
    }
    if (clickMode === 'touch' && this.nativeDispatch) {
      if (typeof selector !== 'string' || !selector || text !== undefined || point !== undefined || scope !== undefined ||
          role !== undefined || exact !== undefined || coordinateSpace !== undefined)
        throw new PageActionPreconditionError('Trusted iOS clicks require one CSS selector or snapshot ref.');
      await this.nativeTouch(request, [selector], 55, frameId);
      return { clicked: true, dispatchMode: 'touch', target: selector };
    }
    if (clickMode !== 'auto' && clickMode !== 'dom') {
      throw new PageActionPreconditionError('page_click: iOS Web Inspector only provides DOM input. Use clickMode auto or dom, or select the control on the iPhone native target.');
    }
    const refSelector = typeof selector === 'string' && selector.startsWith('@e');
    if (!refSelector && typeof text !== 'string') {
      return this.connection.invoke({ ...request, data: { ...request.data, clickMode: 'dom' } });
    }
    if ((refSelector ? Boolean(text) : Boolean(selector)) || point) {
      throw new Error('page_click: provide exactly one of selector, text, or point');
    }
    if (coordinateSpace !== undefined || (frameId !== undefined && refSelector)) {
      throw new Error('page_click: snapshot refs already identify their frame. Coordinates require a point target.');
    }

    let ref: ElementRef;
    let target: PageClickRequestedTarget;
    let key = this.key;
    if (refSelector) {
      if (scope !== undefined) throw new Error('page_click: scope is only supported with the text target');
      ref = this.ref(tabId, selector);
      target = { kind: 'ref', selector, name: ref.name, role: ref.role };
    } else {
      const query = resolvePageSnapshotQuery({ text, role, exact })!;
      if (scope !== undefined) validatePageElementSelector(scope, 'page_click scope');
      const scopedRef = scope?.startsWith('@e') ? this.ref(tabId, scope) : undefined;
      key = `${this.key}:text`;
      const captureFrame = scopedRef?.frameId ?? (typeof frameId === 'string' ? frameId : undefined);
      const captured = await this.capture(request, key, scopedRef ? undefined : scope, scopedRef, 0, undefined, captureFrame);
      if (captured.truncated) {
        throw new Error('page_click: Safari reached the DOM scan limit. Narrow the scope or use a CSS selector or snapshot ref.');
      }
      const { matches } = filterSnapshotTreeByQuery(captured.tree, query);
      const eligible = matches.filter(match => match.ref && captured.refs.has(match.ref));
      if (eligible.length !== 1) {
        const detail = eligible.length ? `matched ${eligible.length} elements` : 'was not found in the captured DOM';
        throw new Error(`page_click: text ${JSON.stringify(text)} ${detail}. Use a more specific role, CSS selector, or snapshot ref.`);
      }
      ref = captured.refs.get(eligible[0].ref!)!;
      target = { kind: 'text', name: ref.name, role: ref.role, ...(scope ? { scope } : {}) };
    }

    return this.onRef<PageClickDispatchTarget & { error?: string }>(
      { ...request, action: 'page_click' }, key, ref, `(node) => (${clickElementViaJS.toString()}).call(node)`,
      result => {
        if (!result || result.error) throw new Error(result?.error ?? 'page_click: cannot resolve the element');
        return createPageClickResult(target, { ...result, dispatchMode: 'dom' });
      },
    );
  }

  private async pickLocalDownload(request: Request, handoff: SafariDownloadHandoff, deadline: number) {
    const openPicker = this.systemDownloads?.picker;
    const filename = safariSystemFilename(handoff);
    const expectedBytes = handoff.attachment.expectedBytes ?? null;
    if (!openPicker || !filename || Date.now() >= deadline || (expectedBytes !== null && expectedBytes > safariSystemDownloadLimit))
      throw handoff;

    const { picker, page } = await (async () => {
      const picker = await this.tabs.openLocalPicker(request, deadline);
      return { picker, page: await openPicker(picker.targetId, picker.url, deadline) };
    })().catch(cause => {
      throw new PageActionDispatchUncertainError('Safari saved the download but could not open a separate file picker tab.', { cause });
    });
    const key = `mearl.local-file.${randomUUID()}`;
    try {
      const ready = await page.evaluate<boolean>(showSafariLocalFilePicker.toString(), [picker.url, key, filename]);
      if (!ready)
        throw new PageActionDispatchUncertainError('Safari could not verify that the file picker tab was isolated. Check Downloads on the device.', { cause: handoff });
      while (Date.now() < deadline) {
        const result: SafariLocalSelection = await page.evaluate<SafariLocalSelection>(
          inspectSafariLocalSelection.toString(), [picker.url, key, filename, expectedBytes, safariSystemDownloadLimit]);
        if (!result || result.changed || result.cancelled)
          throw new PageActionDispatchUncertainError('The Safari file selection closed. The original download remains on the device.', { cause: handoff });
        if (result.name === filename && typeof result.size === 'number') {
          return await this.downloads.storeSelection(filename, result.size, async (offset, length) => {
            return page.evaluate<string | undefined>(readSafariLocalSlice.toString(),
              [picker.url, key, offset, length], true);
          }, handoff, deadline);
        }
        await delay(Math.min(400, Math.max(1, deadline - Date.now())));
      }
      throw new PageActionDispatchUncertainError('The Safari file picker timed out. The original download remains on the device.', { cause: handoff });
    } finally {
      await page.close().catch(() => {});
    }
  }

  private async download(request: Request) {
    const input = readSafariDownloadRequest(request.data as unknown as PageDownloadParams, request.deadline);
    const tabId = request.data.tabId as number;
    if (input.selector) {
      const ref = input.selector.startsWith('@e') ? this.ref(tabId, input.selector) : undefined;
      if (ref?.frameId && input.frameId && ref.frameId !== input.frameId)
        throw new PageActionPreconditionError('The Safari download ref belongs to another frame.');
      const scoped = { ...request, deadline: input.deadline,
        data: { tabId, ...(ref?.frameId || input.frameId ? { frameId: ref?.frameId ?? input.frameId! } : {}) } };
      const evaluate = this.evaluate(scoped);
      const expression = ref
        ? `(key, id, index, expected) => (${runOnSafariRef.toString()})(key, id, index, (${resolveSafariDownload.toString()}), expected)`
        : `(selector, expected) => (${resolveSafariDownload.toString()})(document.querySelector(selector), expected)`;
      const { result: link } = await evaluate<ReturnType<typeof resolveSafariDownload>>(expression,
        ref ? [this.key, ref.captureId, ref.index, input.expected] : [input.selector, input.expected]);
      if (link?.error) throw new PageActionPreconditionError(link.error);
      if (link?.url) {
        const remaining = input.deadline - Date.now();
        if (remaining <= 0) throw new PageActionPreconditionError('The Safari download deadline passed before fetching.');
        const { result } = await evaluate<Awaited<ReturnType<typeof readSafariDownload>>>(
          readSafariDownload.toString(), [{ url: link.url, name: link.name, requiresAttachment: link.requiresAttachment }, input.limit, remaining]);
        if (!result) throw new Error('Safari did not return the download content.');
        return this.downloads.store(result, link.url);
      }
    }
    const targetId = this.captureDownload && await this.tabs.targetId(request);
    if (!targetId || !this.captureDownload)
      throw new PageActionPreconditionError('This Safari connection needs a direct same-origin link to return a file.');
    const click = { ...request, action: 'page_click' as const, deadline: input.deadline,
      data: { ...(input.trigger as JsonObject), tabId } };
    const directory = await prepareSafariSyncDirectory(this.systemDownloads?.directory);
    const captureDeadline = this.systemDownloads?.picker && input.expected && !directory
      ? Math.min(input.deadline, Date.now() + 12_000)
      : input.deadline;
    try {
      const { file, action } = await this.captureDownload(targetId, input.expected ?? undefined, captureDeadline,
        () => this.click(click, { ...input.trigger, tabId }));
      return this.downloads.store({ base64: file.bytes.toString('base64'), bytes: file.bytes.length,
        disposition: file.disposition }, file.url, action);
    } catch (error) {
      if (this.systemDownloads?.picker && input.expected && /^https?:\/\//i.test(input.expected) &&
          error instanceof SafariDownloadUnobserved && error.action !== undefined && Date.now() < input.deadline) {
        const selection = new SafariDownloadHandoff(error.message, { url: input.expected, disposition: '' });
        selection.action = error.action;
        return this.pickLocalDownload(request, selection, input.deadline);
      }
      if (!(error instanceof SafariDownloadHandoff)) throw error;
      if (directory) {
        try { return await this.downloads.storeSynced(directory, error, input.deadline); }
        catch (syncError) {
          if (syncError !== error || !this.systemDownloads?.picker || Date.now() >= input.deadline) throw syncError;
        }
      }
      if (this.systemDownloads?.picker) return this.pickLocalDownload(request, error, input.deadline);
      throw error;
    }
  }

  dispose() { return this.downloads.dispose(); }

  invalidate() {
    this.refs.clear();
    this.nativeRefs.clear();
    this.lastVisibleTab = undefined;
  }

  async invoke(request: Request): Promise<unknown> {
    const data = request.data ?? {};
    switch (request.action) {
      case 'tab_list': {
        const listing = await this.tabs.list(request);
        if (Array.isArray(listing.tabs)) {
          const ids = new Set(listing.tabs.map(tab => tab.tabId));
          for (const tabId of this.refs.keys()) if (!ids.has(tabId)) this.refs.delete(tabId);
          for (const tabId of this.nativeRefs.keys()) if (!ids.has(tabId)) this.nativeRefs.delete(tabId);
          if (this.lastVisibleTab !== undefined && !ids.has(this.lastVisibleTab)) this.lastVisibleTab = undefined;
          for (const tabId of this.timezones) if (!ids.has(tabId)) this.timezones.delete(tabId);
        }
        return listing;
      }
      case 'browser_release':
        this.invalidate();
        await this.headerRules?.clear();
        await Promise.allSettled([...this.timezones].map(async tabId => {
          await this.connection.invoke({ ...request, action: 'set_timezone', data: { tabId, timezone: '' } });
          this.timezones.delete(tabId);
        }));
        break;
      case 'set_rule':
        if (this.headerRules) {
          const targetId = data.enabled !== false && typeof data.tabId === 'number' ? await this.tabs.targetId(request) : undefined;
          if (data.enabled !== false && typeof data.tabId === 'number' && !targetId)
            throw new PageActionPreconditionError('The Safari tab is no longer attached. Run tab_list again.');
          return this.headerRules.set(data as unknown as SetRuleParams, targetId, request.deadline);
        }
        break;
      case 'get_rules':
        if (this.headerRules) return this.headerRules.list();
        break;
      case 'set_timezone': {
        const result = await this.connection.invoke(request);
        if (typeof data.tabId === 'number' && typeof data.timezone === 'string') {
          if (data.timezone.trim()) this.timezones.add(data.tabId);
          else this.timezones.delete(data.tabId);
        }
        return result;
      }
      case 'tab_open': return this.tabs.open(request);
      case 'tab_close': {
        const result = await this.tabs.close(request);
        this.refs.delete(data.tabId as number);
        this.nativeRefs.delete(data.tabId as number);
        if (this.lastVisibleTab === data.tabId) this.lastVisibleTab = undefined;
        this.timezones.delete(data.tabId as number);
        return result;
      }
      case 'page_download': return this.download(request);
      case 'page_upload': return this.upload({ ...request, action: 'page_upload' });
      case 'page_hover': return this.hover({ ...request, action: 'page_hover' });
      case 'get_cookie':
      case 'set_cookie': return this.tabs.cookie(request);
      case 'page_snapshot': return this.snapshot(request);
      case 'page_inspect': return this.inspect(request, data as unknown as PageInspectParams);
      case 'page_click': return this.click(request, data as unknown as PageClickParams);
      case 'page_drag': return this.drag(request, data as unknown as PageDragParams);
      case 'page_press': {
        if (data.pressMode === 'keyboard' && this.nativeDispatch && data.dialogId === undefined && data.promptText === undefined) {
          const { bundleId, verify } = await this.nativePage(request, true);
          await this.nativeDispatch(bundleId, { kind: 'keyboard', key: data.key, modifiers: data.modifiers }, verify, request.deadline);
          return { pressed: true, dispatchMode: 'keyboard' };
        }
        if (data.pressMode !== undefined && data.pressMode !== 'auto' && data.pressMode !== 'dom') {
          throw new PageActionPreconditionError('page_press: iOS Web Inspector only provides DOM input. Use pressMode auto or dom, or send the key on the iPhone native target.');
        }
        if (data.dialogId !== undefined) {
          throw new PageActionPreconditionError('page_press: iOS Web Inspector cannot control native browser dialogs. Switch to the iPhone native target to handle the dialog.');
        }
        return this.connection.invoke({ ...request, data: { ...data, pressMode: 'dom' } });
      }
      case 'page_type': {
        if (typeof data.selector !== 'string' || !data.selector.startsWith('@e')) break;
        const { selector, tabId, text, clearFirst = true } = data as unknown as PageTypeParams;
        if (typeof text !== 'string') throw new Error('page_type: text must be a string');
        const native = this.nativeRef(tabId, selector);
        if (native && this.nativeAccess) {
          this.nativeRefs.delete(tabId);
          return this.nativeAccess(native.bundleId, request.deadline, target =>
            target.hostedType(native.bundleId, native.ref, text, clearFirst, request.deadline));
        }
        return this.onRef<{ typed: boolean; tag: string; error?: string }>(
          { ...request, action: 'page_type' }, this.key, this.ref(tabId, selector),
          `(node, text, clear) => (${typeIntoElement.toString()})(node, text, clear)`,
          result => {
            if (!result?.typed || result.error) throw new Error(result?.error ?? 'page_type: failed to type');
            return { typed: true, tag: result.tag };
          },
          [text, clearFirst],
        );
      }
      case 'page_scroll': {
        if (typeof data.selector !== 'string' || !data.selector.startsWith('@e')) break;
        const input = resolvePageScrollInput(data as unknown as PageScrollParams);
        return this.onRef<PageScrollExecutionResult>(
          { ...request, action: 'page_scroll' }, this.key, this.ref(data.tabId as number, data.selector),
          `(node, ...args) => (${scrollElementInPage.toString()}).call(node, ...args)`,
          result => unwrapPageScrollResult(result, 'page_scroll: cannot resolve scroll container'),
          [input.direction, input.distance, data.selector, input.containerPolicy],
        );
      }
      case 'page_navigate': {
        const input = resolvePageNavigateInput(data as unknown as PageNavigateParams);
        const tabId = data.tabId as number;
        if (this.historyInProgress.has(tabId)) throw new Error('page_navigate: Safari history traversal is already in progress.');
        this.refs.delete(tabId);
        this.nativeRefs.delete(tabId);
        if (this.lastVisibleTab === tabId) this.lastVisibleTab = undefined;
        if (input.mode === 'history') {
          this.historyInProgress.add(tabId);
          try {
            return await traverseSafariHistory(this.evaluate(request), input.history, request.deadline);
          } finally {
            this.historyInProgress.delete(tabId);
          }
        }
        break;
      }
    }
    return this.connection.invoke(request);
  }
}
