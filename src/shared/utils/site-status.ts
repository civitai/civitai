// The footer Status dot, derived from status.civitai.com's `overall` field. Pure so the job,
// the read endpoint and the tests share one rule.

export const SITE_STATUS_OVERALL = ['up', 'degraded', 'down', 'maintenance', 'unknown'] as const;
export type SiteStatusOverall = (typeof SITE_STATUS_OVERALL)[number];
export type SiteStatusDot = 'red' | 'yellow' | null;

export type SiteStatusState = {
  dot: SiteStatusDot;
  overall: SiteStatusOverall;
  /** Consecutive reads, up to and including this one, that would paint yellow. */
  yellowStreak: number;
  /** Consecutive reads, up to and including this one, below the dot shown. */
  easeStreak: number;
  /** Epoch ms of the last successful read. */
  checkedAt: number;
};

/**
 * Reads needed to show yellow, and to lower or clear any dot. A single degraded read is usually
 * one blackbox timeout on the Website row; lowering needs agreement too so a flapping status
 * page cannot broadcast to every signed-in tab each minute.
 */
export const SITE_STATUS_CONFIRM_READS = 2;
/** Past this, the poller has stopped reporting and the dot is no longer trusted. */
export const SITE_STATUS_STALE_MS = 10 * 60 * 1000;

const isYellow = (overall: SiteStatusOverall) =>
  overall === 'degraded' || overall === 'maintenance';
const level = (overall: SiteStatusOverall) => (overall === 'down' ? 2 : isYellow(overall) ? 1 : 0);
const dotLevel = (dot: SiteStatusDot) => (dot === 'red' ? 2 : dot === 'yellow' ? 1 : 0);
const dotFor = (lvl: number): SiteStatusDot => (lvl === 2 ? 'red' : lvl === 1 ? 'yellow' : null);

export function nextSiteStatus(
  prev: SiteStatusState | null,
  overall: SiteStatusOverall,
  now: number
): SiteStatusState {
  const live = prev && !isStale(prev, now) ? prev : null;
  const shown = live?.dot ?? null;
  const read = level(overall);
  const yellowStreak = isYellow(overall) ? (live?.yellowStreak ?? 0) + 1 : 0;
  const easeStreak = read < dotLevel(shown) ? (live?.easeStreak ?? 0) + 1 : 0;

  let dot = shown;
  if (read === 2) dot = 'red';
  else if (read === 1 && !shown && yellowStreak >= SITE_STATUS_CONFIRM_READS) dot = 'yellow';
  else if (easeStreak >= SITE_STATUS_CONFIRM_READS) dot = dotFor(read);

  // A changed dot starts its own count of reads below it.
  return { dot, overall, yellowStreak, easeStreak: dot === shown ? easeStreak : 0, checkedAt: now };
}

function isStale(state: SiteStatusState, now: number) {
  return now - state.checkedAt > SITE_STATUS_STALE_MS;
}

/** The dot to show now: none once the last read is older than the stale window. */
export function currentDot(state: SiteStatusState | null, now: number): SiteStatusDot {
  if (!state || isStale(state, now)) return null;
  return state.dot;
}
