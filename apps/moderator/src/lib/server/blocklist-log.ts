import { logToAxiom } from './axiom';

/** Lists whose edits, and edits refused for a missing permission or a protected entry, go to Axiom. */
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
