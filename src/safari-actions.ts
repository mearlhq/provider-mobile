import { randomUUID } from 'node:crypto';
import {
  buildTreesFromDOMSnapshot,
  clickElementViaJS,
  countSnapshotNodes,
  createPageClickResult,
  filterSnapshotTree,
  filterSnapshotTreeByQuery,
  formatSnapshotNode,
  formatSnapshotWithLimits,
  hasInteractiveSnapshotNode,
  limitPageSnapshotQueryMatches,
  resolvePageNavigateInput,
  resolvePageScrollInput,
  resolvePageSnapshotQuery,
  scrollElementInPage,
  splitObservedActionPayload,
  typeIntoElement,
  unwrapPageScrollResult,
  validatePageElementSelector,
  type PageActResult,
  type PageClickDispatchTarget,
  type PageClickParams,
  type PageClickRequestedTarget,
  type PageNavigateParams,
  type PageScrollExecutionResult,
  type PageScrollParams,
  type PageSnapshotParams,
  type PageTypeParams,
} from '@mearl/browser-core';
import type { JsonValue } from '@mearl/provider';
import { captureSafariDom, runOnSafariRef, type SafariCapture, type SafariRef } from './safari-dom.js';
import { traverseSafariHistory } from './safari-history.js';
import type { BrowserConnection } from './transport.js';

type Request = Parameters<BrowserConnection['invoke']>[0];
export type SafariEvaluate = <T>(
  expression: string,
  args?: JsonValue[],
) => Promise<{ result: T } & Record<string, unknown>>;

interface ElementRef extends SafariRef {
  role: string;
  name: string;
}

export class SafariActions {
  private readonly key = `mearl.mobile.${randomUUID()}`;
  private readonly refs = new Map<number, Map<string, ElementRef>>();
  private nextRef = 1;

  constructor(private readonly connection: BrowserConnection) {}

  private evaluate(request: Request): SafariEvaluate {
    return async <T>(expression: string, args: JsonValue[] = []) => {
      return await this.connection.invoke({
        ...request,
        action: 'page_eval',
        data: { tabId: request.data?.tabId, expression, args, observe: false },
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
    rootRef?: SafariRef,
    ancestorDepth = 0,
    depth?: number,
  ) {
    const captureId = randomUUID();
    const { result } = await this.evaluate(request)<SafariCapture>(captureSafariDom.toString(), [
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
        refs.set(ref, { captureId, index: backendNodeId, role, name });
        return ref;
      },
    });
    return { tree: tree?.tree ?? null, refs, viewport: new Set(result.viewportIds), truncated: result.truncated };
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
      ...(captured.truncated ? { truncated: true } : {}),
    };
  }

  private async onRef<T>(
    request: Request & { action: 'page_click' | 'page_type' | 'page_scroll' },
    key: string,
    ref: SafariRef,
    fn: string,
    unwrap: (result: T) => unknown,
    args: JsonValue[] = [],
  ): Promise<unknown> {
    const { observe, diagnostics } = splitObservedActionPayload(request.action, request.data);
    const expression = `(...args) => (${runOnSafariRef.toString()})(args[0], args[1], args[2], (${fn}), ...args.slice(3))`;
    const response = await this.connection.invoke({
      ...request,
      action: 'page_eval',
      data: {
        tabId: request.data?.tabId, expression, args: [key, ref.captureId, ref.index, ...args],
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
    if (frameId !== undefined || coordinateSpace !== undefined) {
      throw new Error('page_click: iOS Safari text and ref clicks target the top-level document. Coordinates require a point target.');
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
      const captured = await this.capture(request, key, scopedRef ? undefined : scope, scopedRef);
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
      case 'page_snapshot': return this.snapshot(request);
      case 'page_click': return this.click(request, data as unknown as PageClickParams);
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
        this.refs.delete(data.tabId as number);
        if (input.mode === 'history') {
          return traverseSafariHistory(this.evaluate(request), input.history, request.deadline);
        }
        break;
      }
    }
    return this.connection.invoke(request);
  }
}
