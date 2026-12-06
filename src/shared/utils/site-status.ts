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
  /** Epoch ms of the last successful read. */
  checkedAt: number;
};

/** A single degraded read is usually one blackbox timeout on the Website row. */
export const SITE_STATUS_YELLOW_READS = 2;
/** Past this, the poller has stopped reporting and the dot is no longer trusted. */
export const SITE_STATUS_STALE_MS = 10 * 60 * 1000;

const isYellow = (overall: SiteStatusOverall) =>
  overall === 'degraded' || overall === 'maintenance';

export function nextSiteStatus(
  prev: SiteStatusState | null,
  overall: SiteStatusOverall,
  now: number
): SiteStatusState {
  const yellowStreak = isYellow(overall)
    ? (prev && !isStale(prev, now) ? prev.yellowStreak : 0) + 1
    : 0;
  let dot: SiteStatusDot = null;
  if (overall === 'down') dot = 'red';
  // Stepping down from red is a confirmed incident easing, not a blip, so it needs no second read.
  else if (
    isYellow(overall) &&
    (yellowStreak >= SITE_STATUS_YELLOW_READS || currentDot(prev, now) === 'red')
  )
    dot = 'yellow';
  return { dot, overall, yellowStreak, checkedAt: now };
}

function isStale(state: SiteStatusState, now: number) {
  return now - state.checkedAt > SITE_STATUS_STALE_MS;
}

/** The dot to show now: none once the last read is older than the stale window. */
export function currentDot(state: SiteStatusState | null, now: number): SiteStatusDot {
  if (!state || isStale(state, now)) return null;
  return state.dot;
}
