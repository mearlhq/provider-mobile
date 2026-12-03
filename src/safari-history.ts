import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import type { PageHistoryDirection } from '@mearl/browser-core';
import type { SafariEvaluate } from './safari-actions.js';

interface HistoryEntry { key: string; index: number }
interface PageNavigation {
  currentEntry: HistoryEntry | null;
  entries(): HistoryEntry[];
  traverseTo(key: string): { committed: Promise<unknown>; finished: Promise<unknown> };
}

type TraversalProbe = { traversed: boolean };
type TraversalStart = { key: string; url?: never; timeOrigin?: never } |
  { key?: never; url: string; timeOrigin: number };

function startHistoryTraversal(direction: PageHistoryDirection, probe: string): TraversalStart {
  const navigation = (window as Window & { navigation?: PageNavigation }).navigation;
  const current = navigation?.currentEntry;
  if (navigation && typeof navigation.traverseTo === 'function' && current) {
    const target = navigation.entries()[current.index + (direction === 'back' ? -1 : 1)];
    if (target?.key) {
      const key = target.key;
      // The inspector must send the receipt before the traversal can replace this document.
      window.setTimeout(() => {
        const { committed, finished } = navigation.traverseTo(key);
        void committed.catch(() => {});
        void finished.catch(() => {});
      }, 50);
      return { key };
    }
  }

  const page = window as unknown as Record<symbol, TraversalProbe | undefined>;
  const slot = Symbol.for(probe);
  const state = { traversed: false };
  page[slot] = state;
  const onPop = (event: PopStateEvent) => { if (event.isTrusted) state.traversed = true; };
  window.addEventListener('popstate', onPop);
  window.setTimeout(() => {
    window.removeEventListener('popstate', onPop);
    delete page[slot];
  }, 32_000);
  window.setTimeout(() => window.history[direction](), 50);
  return { url: location.href, timeOrigin: performance.timeOrigin };
}

function readHistoryTraversal(probe: string) {
  const marker = (window as unknown as Record<symbol, TraversalProbe | undefined>)[Symbol.for(probe)];
  return {
    key: (window as Window & { navigation?: PageNavigation }).navigation?.currentEntry?.key,
    ready: document.readyState !== 'loading',
    url: location.href,
    title: document.title,
    hasMarker: Boolean(marker),
    traversed: marker?.traversed === true,
    timeOrigin: performance.timeOrigin,
  };
}

export async function traverseSafariHistory(
  evaluate: SafariEvaluate,
  history: PageHistoryDirection,
  deadline?: number,
): Promise<{ success: true; url: string; title: string; history: PageHistoryDirection }> {
  const until = Math.min(deadline ?? Infinity, Date.now() + 30_000);
  if (until <= Date.now() + 50) throw new Error('page_navigate: the Safari history deadline has expired.');
  const probe = `mearl.mobile.history.${randomUUID()}`;
  const { result: started } = await evaluate<TraversalStart>(startHistoryTraversal.toString(), [history, probe], until);
  if (!started) throw new Error('page_navigate: could not start Safari history traversal');
  while (Date.now() < until) {
    try {
      const { result } = await evaluate<ReturnType<typeof readHistoryTraversal>>(readHistoryTraversal.toString(), [probe], until);
      const changed = started.key
        ? result?.key === started.key
        : result && (result.traversed || (!result.hasMarker &&
          (result.url !== started.url || result.timeOrigin !== started.timeOrigin)));
      if (result?.ready && changed) {
        return { success: true, url: result.url, title: result.title, history };
      }
    } catch (error) {
      if (Date.now() >= until) break;
      if (!(error instanceof Error) || !/execution context|context.*(?:destroyed|not found)|target.*(?:swap|closed|not found)/i.test(error.message)) throw error;
    }
    await delay(Math.min(100, Math.max(0, until - Date.now())));
  }
  throw new Error(`page_navigate: Safari did not confirm ${history} before the deadline. The history entry may be unavailable. Check the current page before retrying.`);
}
