import { randomUUID } from 'node:crypto';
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
  type PageInspectExecutionResult,
  type PageInspectParams,
  type PageNavigateParams,
  type PageScrollExecutionResult,
  type PageScrollParams,
  type PageSnapshotParams,
  type PageTypeParams,
} from '@mearl/browser-core';
import type { JsonValue } from '@mearl/provider';
import { captureSafariDom, hoverOnSafariNode, resolveSafariDragTargets, runOnSafariRef, type SafariCapture, type SafariDragTarget, type SafariRef } from './safari-dom.js';
import { traverseSafariHistory } from './safari-history.js';
import type { SafariBridge } from './safari-bridge.js';
import { SafariTabs } from './safari-tabs.js';
import { assignSafariFiles, withStagedSafariFiles } from './safari-upload.js';
import type { BrowserConnection } from './transport.js';

type Request = Parameters<BrowserConnection['invoke']>[0];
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
  private readonly historyInProgress = new Set<number>();
  private readonly tabs: SafariTabs;
  private nextRef = 1;

  constructor(private readonly connection: BrowserConnection, bridge?: SafariBridge) {
    this.tabs = new SafariTabs(connection, bridge);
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
    return { tree: tree?.tree ?? null, refs, viewport: new Set(result.viewportIds), truncated: result.truncated, hasFrames: result.hasFrames };
  }

  private async snapshot(request: Request): Promise<unknown> {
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

  private async drag(request: Request, data: PageDragParams): Promise<unknown> {
    const input = checkPageActionPrecondition(() => resolvePageDragInput(data));
    if (input.dragMode !== 'auto' && input.dragMode !== 'dom') {
      throw new PageActionPreconditionError('page_drag: iOS Web Inspector only provides DOM input. Use dragMode auto or dom.');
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
    if (clickMode !== 'auto' && clickMode !== 'dom') {
      throw new Error('page_click: iOS Web Inspector only provides DOM input. Use clickMode auto or dom.');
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

  async invoke(request: Request): Promise<unknown> {
    const data = request.data ?? {};
    switch (request.action) {
      case 'tab_list': return this.tabs.list(request);
      case 'tab_open': return this.tabs.open(request);
      case 'tab_close': return this.tabs.close(request);
      case 'page_upload': return this.upload({ ...request, action: 'page_upload' });
      case 'page_hover': return this.hover({ ...request, action: 'page_hover' });
      case 'get_cookie':
      case 'set_cookie': return this.tabs.cookie(request);
      case 'page_snapshot': return this.snapshot(request);
      case 'page_inspect': return this.inspect(request, data as unknown as PageInspectParams);
      case 'page_click': return this.click(request, data as unknown as PageClickParams);
      case 'page_drag': return this.drag(request, data as unknown as PageDragParams);
      case 'page_press': {
        if (data.pressMode !== undefined && data.pressMode !== 'auto' && data.pressMode !== 'dom') {
          throw new Error('page_press: iOS Web Inspector only provides DOM input. Use pressMode auto or dom.');
        }
        if (data.dialogId !== undefined) {
          throw new Error('page_press: iOS Web Inspector cannot control native browser dialogs. Dismiss the dialog on the phone.');
        }
        return this.connection.invoke({ ...request, data: { ...data, pressMode: 'dom' } });
      }
      case 'page_type': {
        if (typeof data.selector !== 'string' || !data.selector.startsWith('@e')) break;
        const { selector, tabId, text, clearFirst = true } = data as unknown as PageTypeParams;
        if (typeof text !== 'string') throw new Error('page_type: text must be a string');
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
