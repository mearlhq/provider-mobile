/// <reference lib="dom" />

import type { DOMSnapshotCapture, PageDragElementCoords, PageDragEndpoint, PageDragPoint } from '@mearl/browser-core';

export interface SafariRef {
  captureId: string;
  index: number;
}

export interface SafariCapture {
  capture: DOMSnapshotCapture;
  viewportIds: number[];
  truncated: boolean;
  hasFrames?: boolean;
  visible?: boolean;
  error?: string;
}

export type SafariDragTarget = SafariRef | PageDragEndpoint;

export function resolveSafariDragTargets(
  key: string,
  from: SafariDragTarget,
  to: SafariDragTarget,
  coordinates: (this: Node) => PageDragElementCoords | null,
) {
  const page = globalThis as unknown as Record<symbol, Map<string, Node[]> | undefined>;
  function position(target: SafariDragTarget, scroll: boolean): PageDragPoint | PageDragElementCoords | { error: string } {
    if (typeof target !== 'string' && 'x' in target) return target;
    let node: Node | null | undefined;
    if (typeof target === 'string') {
      try { node = document.querySelector(target); }
      catch { return { error: `Invalid CSS selector: ${target}` }; }
      if (!node) return { error: `Element not found: ${target}` };
    } else {
      node = page[Symbol.for(key)]?.get(target.captureId)?.[target.index];
      if (!node?.isConnected || node.getRootNode({ composed: true }) !== document) {
        return { error: 'Snapshot ref is stale. Run page_snapshot again.' };
      }
    }
    if (scroll) {
      const element = node.nodeType === Node.TEXT_NODE ? node.parentElement : node as Element;
      element?.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    }
    const result = coordinates.call(node);
    if (!result || result.error) return { error: result?.error ?? 'Cannot resolve element coordinates' };
    return result;
  }
  const start = position(from, true);
  if (!('x' in start)) return start;
  const end = position(to, false);
  if (!('x' in end)) return end;
  return { start, end };
}

/** Serialized into the inspected document. Only the two most recent captures per key are retained. */
export function captureSafariDom(
  key: string,
  captureId: string,
  rootSelector: string | null,
  rootRef: (SafariRef & { key: string }) | null,
  ancestorDepth: number,
): SafariCapture {
  type CaptureRegistry = Map<string, Node[]>;
  const page = globalThis as unknown as Record<symbol, CaptureRegistry | undefined>;
  const slot = Symbol.for(key);
  const registry = page[slot] ?? (page[slot] = new Map());
  const failed = (error: string): SafariCapture => ({ capture: {}, viewportIds: [], truncated: false, error });
  let root: Node | null = document;
  if (rootRef) {
    root = page[Symbol.for(rootRef.key)]?.get(rootRef.captureId)?.[rootRef.index] ?? null;
    if (!root?.isConnected || root.getRootNode({ composed: true }) !== document) return failed('Snapshot ref is stale. Run page_snapshot again.');
    for (let step = 0; step < ancestorDepth; step++) {
      const parent: Node | null = root.parentNode;
      if (!parent) break;
      root = parent instanceof ShadowRoot ? parent.host : parent;
    }
  } else if (rootSelector) {
    try { root = document.querySelector(rootSelector); }
    catch { return failed(`Invalid CSS selector: ${rootSelector}`); }
    if (!root) return failed(`Element not found: ${rootSelector}`);
  }

  const strings: string[] = [];
  const stringIds = new Map<string, number>();
  const intern = (text: string): number => {
    const clipped = text.slice(0, 512);
    const index = stringIds.get(clipped);
    if (index !== undefined) return index;
    stringIds.set(clipped, strings.length);
    return strings.push(clipped) - 1;
  };
  const refs: Node[] = [];
  const nodes = {
    parentIndex: [] as number[], nodeType: [] as number[], nodeName: [] as number[],
    nodeValue: [] as number[], backendNodeId: [] as number[], attributes: [] as number[][],
    isClickable: { index: [] as number[] }, inputValue: { index: [] as number[], value: [] as number[] },
    inputChecked: { index: [] as number[] }, optionSelected: { index: [] as number[] },
  };
  const layout = { nodeIndex: [] as number[], bounds: [] as [number, number, number, number][] };
  const viewportIds: number[] = [];
  const allowedAttributes = [
    'role', 'aria-label', 'alt', 'title', 'placeholder', 'name', 'href', 'type', 'multiple',
    'contenteditable', 'disabled', 'required', 'selected', 'aria-disabled', 'aria-required',
    'aria-selected', 'aria-checked', 'aria-expanded',
  ];
  const maxVisitedNodes = 1600;
  let visited = 0;
  let truncated = false;
  let hasFrames = false;

  function visit(node: Node, parent: number, depth: number): void {
    if (++visited > maxVisitedNodes || depth > 80) { truncated = true; return; }
    if (![1, 3, 9].includes(node.nodeType)) return;
    const element = node.nodeType === 1 ? node as Element : null;
    if (element) {
      if (element.matches('head, script, style, template, noscript, [hidden], [inert]')) return;
      const style = getComputedStyle(element);
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' || style.opacity === '0') return;
      hasFrames ||= element.matches('iframe, frame');
    }
    if (node.nodeType === 3 && !node.nodeValue?.trim()) return;
    const index = refs.push(node) - 1;
    nodes.backendNodeId.push(index);
    nodes.parentIndex.push(parent);
    nodes.nodeType.push(node.nodeType);
    nodes.nodeName.push(intern(node.nodeName));
    nodes.nodeValue.push(node.nodeType === 3 ? intern(node.nodeValue ?? '') : -1);
    const attributes: number[] = [];
    nodes.attributes.push(attributes);
    let bounds = element?.getBoundingClientRect();
    if (element) {
      const elementRoot = element.getRootNode() as Document | ShadowRoot;
      const labelledBy = element.getAttribute('aria-labelledby')?.trim().split(/\s+/)
        .map(id => elementRoot.getElementById(id)?.textContent?.trim()).filter(Boolean).join(' ');
      const control = element as HTMLInputElement;
      const label = labelledBy || element.getAttribute('aria-label') ||
        Array.from(control.labels ?? []).map(item => item.textContent?.trim()).filter(Boolean).join(' ');
      for (const attr of allowedAttributes) {
        const value = attr === 'aria-label' && label ? label : element.getAttribute(attr);
        if (value !== null) attributes.push(intern(attr), intern(attr === 'href' ? '' : value));
      }
      if (element.matches('[onclick], [tabindex]:not([tabindex="-1"])')) nodes.isClickable.index.push(index);
      if (element.matches('input:not([type="password"]), textarea, select')) {
        nodes.inputValue.index.push(index);
        nodes.inputValue.value.push(intern(control.value ?? ''));
      }
      if (element.matches('input:checked')) nodes.inputChecked.index.push(index);
      if (element.matches('option:checked')) nodes.optionSelected.index.push(index);
    } else if (node.nodeType === 3) {
      const range = document.createRange();
      range.selectNodeContents(node);
      bounds = range.getBoundingClientRect();
    }
    if (bounds && bounds.width > 0 && bounds.height > 0) {
      layout.nodeIndex.push(index);
      layout.bounds.push([bounds.x, bounds.y, bounds.width, bounds.height]);
      if (bounds.right > 0 && bounds.bottom > 0 && bounds.left < innerWidth && bounds.top < innerHeight) {
        viewportIds.push(index);
      }
    }
    const assigned = element?.tagName === 'SLOT' ? (element as HTMLSlotElement).assignedNodes() : [];
    const children = assigned.length ? assigned : (element?.shadowRoot ?? node).childNodes;
    for (const child of Array.from(children)) {
      if (visited >= maxVisitedNodes) { truncated = true; break; }
      visit(child, index, depth + 1);
    }
  }

  visit(root, -1, 0);
  registry.set(captureId, refs);
  if (registry.size > 2) registry.delete(registry.keys().next().value!);
  return { capture: { strings, documents: [{ nodes, layout }] }, viewportIds, truncated, hasFrames, visible: document.visibilityState === 'visible' };
}

/** Serialized alongside a shared Mearl DOM action to bind it to the original live node. */
export function runOnSafariRef(
  key: string,
  captureId: string,
  index: number,
  run: (node: Node, ...args: never[]) => unknown,
  ...args: never[]
): unknown {
  const page = globalThis as unknown as Record<symbol, Map<string, Node[]> | undefined>;
  const node = page[Symbol.for(key)]?.get(captureId)?.[index];
  if (!node?.isConnected || node.getRootNode({ composed: true }) !== document) {
    return { error: 'Snapshot ref is stale. Run page_snapshot again.' };
  }
  return run(node, ...args);
}

export function hoverOnSafariNode(node: Node | null, key: string) {
  const element = node?.nodeType === Node.TEXT_NODE ? node.parentElement : node as Element | null;
  if (!element?.isConnected) return { error: 'page_hover: Element is unavailable.' };
  element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  const rect = element.getBoundingClientRect();
  if (!rect.width || !rect.height) return { error: 'page_hover: Element has no visible bounds.' };
  const page = globalThis as unknown as Record<symbol, WeakRef<Element> | undefined>;
  const slot = Symbol.for(key);
  const previous = page[slot]?.deref();
  const position = { clientX: rect.x + rect.width / 2, clientY: rect.y + rect.height / 2 };
  if (previous !== element) {
    previous?.dispatchEvent(new MouseEvent('mouseout', { ...position, bubbles: true, relatedTarget: element }));
    previous?.dispatchEvent(new MouseEvent('mouseleave', { ...position, relatedTarget: element }));
    element.dispatchEvent(new MouseEvent('mouseover', { ...position, bubbles: true, relatedTarget: previous }));
    element.dispatchEvent(new MouseEvent('mouseenter', { ...position, relatedTarget: previous }));
  }
  element.dispatchEvent(new MouseEvent('mousemove', { ...position, bubbles: true }));
  page[slot] = new WeakRef(element);
  return { hovered: true, tag: element.tagName.toLowerCase(), text: (element.textContent ?? '').trim().slice(0, 100) };
}
