/// <reference lib="dom" />

/** Reserve an accessibility label while Web Inspector and the device AX tree resolve the same element. */
export function markSafariInputTarget(node: Node | null, marker: string, lifetime: number) {
  const element = node?.nodeType === Node.TEXT_NODE ? node.parentElement : node;
  if (!(element instanceof Element) || !element.isConnected)
    return { error: 'The selected Safari control changed. Take a fresh snapshot.' };
  if (element.matches(':disabled, [aria-disabled="true"], [aria-hidden="true"]'))
    return { error: 'The selected Safari control is disabled or hidden.' };
  const bounds = element.getBoundingClientRect();
  if (!(bounds.right > 0 && bounds.bottom > 0 && bounds.left < innerWidth && bounds.top < innerHeight))
    return { error: 'Scroll the selected Safari control into view first.' };
  const x = (Math.max(0, bounds.left) + Math.min(innerWidth, bounds.right)) / 2;
  const y = (Math.max(0, bounds.top) + Math.min(innerHeight, bounds.bottom)) / 2;
  let candidate = element;
  for (let root = candidate.getRootNode(); root instanceof ShadowRoot; root = candidate.getRootNode()) {
    const hit = root.elementFromPoint(x, y);
    if (!hit || !candidate.contains(hit))
      return { error: 'The selected Safari control is obscured.' };
    candidate = root.host;
  }
  const hit = document.elementFromPoint(x, y);
  if (!hit || !candidate.contains(hit))
    return { error: 'The selected Safari control is obscured.' };
  const key = Symbol.for(marker);
  const state = globalThis as unknown as Record<symbol, (() => void) | undefined>;
  if (state[key]) return { error: 'The Safari accessibility label is already reserved.' };
  const original = element.getAttribute('aria-label');
  const restore = () => {
    delete state[key];
    if (element.getAttribute('aria-label') !== marker) return;
    if (original === null) element.removeAttribute('aria-label');
    else element.setAttribute('aria-label', original);
  };
  const timer = setTimeout(restore, lifetime);
  state[key] = () => {
    clearTimeout(timer);
    restore();
  };
  try { element.setAttribute('aria-label', marker); }
  catch (error) { state[key]?.(); throw error; }
  return { marked: true };
}

export function removeSafariInputTarget(marker: string) {
  const state = globalThis as unknown as Record<symbol, (() => void) | undefined>;
  state[Symbol.for(marker)]?.();
}
