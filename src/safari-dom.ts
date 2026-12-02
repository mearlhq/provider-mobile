/// <reference lib="dom" />

import type { DOMSnapshotCapture } from '@mearl/browser-core';

export interface SafariRef {
  captureId: string;
  index: number;
}

export interface SafariCapture {
  capture: DOMSnapshotCapture;
  viewportIds: number[];
  truncated: boolean;
  error?: string;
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
    if (!root?.isConnected || root.getRootNode() !== document) return failed('Snapshot ref is stale. Run page_snapshot again.');
    for (let step = 0; step < ancestorDepth && root.parentNode; step++) root = root.parentNode;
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

  function visit(node: Node, parent: number, depth: number): void {
    if (++visited > maxVisitedNodes || depth > 80) { truncated = true; return; }
    if (![1, 3, 9].includes(node.nodeType)) return;
    const element = node.nodeType === 1 ? node as Element : null;
    if (element) {
      if (element.matches('head, script, style, template, noscript, [hidden], [inert]')) return;
      const style = getComputedStyle(element);
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' || style.opacity === '0') return;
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
      const labelledBy = element.getAttribute('aria-labelledby')?.trim().split(/\s+/)
        .map(id => document.getElementById(id)?.textContent?.trim()).filter(Boolean).join(' ');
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
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (visited >= maxVisitedNodes) { truncated = true; break; }
      visit(child, index, depth + 1);
    }
  }

  visit(root, -1, 0);
  registry.set(captureId, refs);
  if (registry.size > 2) registry.delete(registry.keys().next().value!);
  return { capture: { strings, documents: [{ nodes, layout }] }, viewportIds, truncated };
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
  if (!node?.isConnected || node.getRootNode() !== document) {
    return { error: 'Snapshot ref is stale. Run page_snapshot again.' };
  }
  return run(node, ...args);
}
