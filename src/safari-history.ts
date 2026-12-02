import { setTimeout as delay } from 'node:timers/promises';
import type { PageHistoryDirection } from '@mearl/browser-core';
import type { SafariEvaluate } from './safari-actions.js';

interface HistoryEntry { key: string; index: number }
interface PageNavigation {
  currentEntry: HistoryEntry | null;
  entries(): HistoryEntry[];
  traverseTo(key: string): { committed: Promise<unknown>; finished: Promise<unknown> };
}

function startHistoryTraversal(direction: PageHistoryDirection) {
  const navigation = (window as Window & { navigation?: PageNavigation }).navigation;
  if (!navigation || typeof navigation.traverseTo !== 'function') {
    return { error: 'Safari history needs the Navigation API (Safari 26.2 or later). The Web Inspector bridge only exposes the current history entry.' };
  }
  const current = navigation.currentEntry;
  const target = current && navigation.entries()[current.index + (direction === 'back' ? -1 : 1)];
  if (!target?.key) {
    return { error: `No adjacent same-origin ${direction} entry is visible. Safari's Navigation API hides cross-origin history.` };
  }
  const key = target.key;
  // Let the inspector return the target key before a cross-document traversal replaces its context.
  window.setTimeout(() => {
    const { committed, finished } = navigation.traverseTo(key);
    void committed.catch(() => {});
    void finished.catch(() => {});
  }, 50);
  return { key };
}

function readHistoryTraversal() {
  return {
    key: (window as Window & { navigation?: PageNavigation }).navigation?.currentEntry?.key,
    ready: document.readyState !== 'loading',
    url: location.href,
    title: document.title,
  };
}

export async function traverseSafariHistory(
  evaluate: SafariEvaluate,
  history: PageHistoryDirection,
  deadline?: number,
): Promise<{ success: true; url: string; title: string; history: PageHistoryDirection }> {
  const until = Math.min(deadline ?? Infinity, Date.now() + 30_000);
  if (until <= Date.now() + 50) throw new Error('page_navigate: the Safari history deadline has expired.');
  const { result: started } = await evaluate<ReturnType<typeof startHistoryTraversal>>(startHistoryTraversal.toString(), [history]);
  if (!started?.key) throw new Error(`page_navigate: ${started?.error ?? 'could not read Safari history'}`);
  while (Date.now() < until) {
    try {
      const { result } = await evaluate<ReturnType<typeof readHistoryTraversal>>(readHistoryTraversal.toString());
      if (result?.key === started.key && result.ready) {
        return { success: true, url: result.url, title: result.title, history };
      }
    } catch (error) {
      if (!(error instanceof Error) || !/execution context|context.*(?:destroyed|not found)|target.*(?:swap|closed|not found)/i.test(error.message)) throw error;
    }
    await delay(Math.min(100, Math.max(0, until - Date.now())));
  }
  throw new Error('page_navigate: Safari history traversal was not confirmed before the deadline. Check the current page before retrying.');
}
