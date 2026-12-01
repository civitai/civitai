import { logToAxiom } from './axiom';

/** Lists whose every edit, and every refused edit, goes to Axiom with its entries. */
const LOGGED_LISTS: Record<string, string> = {
  ProfanityWord: 'profanity-word-list-change',
  ScanMinorReviewTag: 'scan-minor-review-list-change',
};

export type ListChange = {
  userId: number;
  rowId?: number;
  activity: 'add' | 'remove';
  entries?: string[];
  countDelta?: number;
  /** Why the edit was not made; absent when it was. */
  refused?: 'permission' | 'protected';
};

export function logListChange(type: string, change: ListChange) {
  const name = LOGGED_LISTS[type];
  if (!name) return;
  void logToAxiom({
    name,
    type: 'info',
    payload: { ...change, time: new Date().toISOString() },
  });
}
