import { NsfwLevel } from '@civitai/shared';

/** How the feed picks what to serve. Product rules, kept in one place. */
export const FEED = {
  /** Candidates read per level bucket per stage (escalated items: this times the bucket count, in one read); the pick is made among these. */
  bucketWindowSize: 10,
  /** After moving up a stage an item is served ahead of normal priority for this long, then ordered normally. */
  escalationPriorityHours: 24,
  /** How many of the player's latest judged items the next pick tries to differ from. */
  recentJudged: 3,
  /** Only judgments this recent count toward `recentJudged`; the bound also keeps the read on the newest ledger partitions. */
  recentJudgedHours: 24,
  /** Share of picks that take the oldest candidate of the chosen bucket instead of its lead, so no item waits forever. */
  starvationShare: 0.1,
  /**
   * Share of picks that go to priority 1 while it has candidates and no `PRIORITY_SERVED_FIRST` item is left; the other
   * priorities (2 and 3) split the rest. Priority 1 holds the images our own system rated SFW (and owners' own ratings),
   * where a player catching a missed NSFW rating matters most.
   */
  priorityOneShare: 0.7,
} as const;

/**
 * The priority served on every pick while it has candidates, with no draw (escalated items still go first): restricted-review
 * items, images hidden only by a base-model mature restriction. Lower priorities are best, so it is also the first scanned.
 */
export const PRIORITY_SERVED_FIRST = 0;

/**
 * Source priority, best first: escalated items while their priority lasts, then the item's own priority
 * (`PRIORITY_SERVED_FIRST`, then 1 to 3 by `FEED.priorityOneShare`).
 */
export const TIER_ESCALATED = 0;
export const TIER_NORMAL = 1;

export type LevelBucket = 'PG' | 'PG-13' | 'R' | 'X' | 'XXX';

const BUCKETS: [number, LevelBucket][] = [
  [NsfwLevel.PG, 'PG'],
  [NsfwLevel.PG13, 'PG-13'],
  [NsfwLevel.R, 'R'],
  [NsfwLevel.X, 'X'],
  [NsfwLevel.XXX, 'XXX'],
];

/** The level flags that have a bucket, in bucket order. */
export const BUCKET_LEVELS: readonly number[] = BUCKETS.map(([flag]) => flag);

/** The bucket of a level flag; Blocked, unrated and unknown values have none. */
export const levelBucket = (level: number): LevelBucket | null =>
  BUCKETS.find(([flag]) => flag === level)?.[1] ?? null;

/**
 * The bucket an item is mixed by: the level the producing model expects (`prediction.value`, a number or a plain
 * integer string) when it names one, else the image's current level. `bucketLevelSql` in `queue.service.ts` is the
 * same rule for the window read; a test pins the two agreeing.
 */
export function itemBucket(prediction: unknown, imageLevel: number): LevelBucket | null {
  const value =
    prediction && typeof prediction === 'object' && 'value' in prediction
      ? (prediction as { value: unknown }).value
      : undefined;
  const predicted =
    typeof value === 'number'
      ? levelBucket(value)
      : typeof value === 'string' && String(Number(value)) === value
      ? levelBucket(Number(value))
      : null;
  return predicted ?? levelBucket(imageLevel);
}

/** FNV-1a over `playerId:itemId`: a stable order that differs from player to player. */
export function tieBreak(playerId: number, itemId: number): number {
  let hash = 0x811c9dc5;
  for (const char of `${playerId}:${itemId}`) {
    hash = Math.imul(hash ^ char.charCodeAt(0), 0x01000193) >>> 0;
  }
  return hash;
}

/** An item escalated inside the priority window is read by both windows; keep its lowest (best) tier, whatever the row order. */
export function lowestTierPerItem<T extends { id: number; tier: number }>(rows: T[]): T[] {
  const best = new Map<number, T>();
  for (const row of rows) {
    const kept = best.get(row.id);
    if (!kept || row.tier < kept.tier) best.set(row.id, row);
  }
  return [...best.values()];
}

export type FeedCandidate = {
  id: number;
  tier: number;
  priority: number;
  /** Epoch milliseconds. */
  createdAt: number;
  bucket: LevelBucket | null;
};

const byAge = (a: FeedCandidate, b: FeedCandidate) => a.createdAt - b.createdAt || a.id - b.id;

/** Buckets in a fixed order (null last), so the draw does not depend on row order. */
const BUCKET_ORDER: (LevelBucket | null)[] = [...BUCKETS.map(([, bucket]) => bucket), null];

/** `options[floor(draw * length)]`, clamped at both ends. */
const nth = <T>(options: T[], draw: number): T =>
  options[Math.max(0, Math.min(options.length - 1, Math.floor(draw * options.length)))];

/**
 * The priority the next pick serves from, among the normal-tier candidates: `PRIORITY_SERVED_FIRST` while it has any, else
 * priority 1 `FEED.priorityOneShare` of the time while it has candidates, the other priorities splitting the rest equally.
 * With one priority left it is that one, and no draw is made; with none (only escalated candidates left) it is null.
 */
function drawPriority(left: FeedCandidate[], random: () => number): number | null {
  const priorities = [
    ...new Set(left.filter((c) => c.tier !== TIER_ESCALATED).map((c) => c.priority)),
  ].sort((a, b) => a - b);
  if (priorities.length <= 1 || priorities[0] === PRIORITY_SERVED_FIRST) {
    return priorities[0] ?? null;
  }
  const others = priorities.filter((p) => p !== 1);
  const draw = random();
  if (others.length === priorities.length) return nth(others, draw);
  if (draw < FEED.priorityOneShare) return 1;
  return nth(others, (draw - FEED.priorityOneShare) / (1 - FEED.priorityOneShare));
}

/**
 * Orders a stage's window for one player. Candidates must already be in serving order (tier, priority, age). Each pick
 * first draws a priority (`drawPriority`), then a bucket with equal probability among the buckets holding that priority's
 * or escalated candidates, leaving out the player's recent buckets unless that leaves none. Within the bucket it takes the first
 * candidate of the leading tier in the player's own order; about one pick in ten takes the bucket's oldest at any priority
 * instead (only among `PRIORITY_SERVED_FIRST` and escalated items while that priority has candidates).
 */
export function orderFeed<T extends FeedCandidate>(
  candidates: T[],
  input: {
    playerId: number;
    recent: (LevelBucket | null)[];
    random: () => number;
    limit: number;
  }
): T[] {
  const left = [...candidates];
  const recent = [...input.recent];
  const served: T[] = [];

  while (served.length < input.limit && left.length > 0) {
    const priority = drawPriority(left, input.random);
    // Escalated items are served ahead of normal priority, so every draw keeps them.
    const ofPriority = left.filter((c) => c.tier === TIER_ESCALATED || c.priority === priority);
    const open = BUCKET_ORDER.filter((b) => ofPriority.some((c) => c.bucket === b));
    const fresh = open.filter((b) => !recent.includes(b));
    const choices = fresh.length > 0 ? fresh : open;
    const bucket = nth(choices, input.random());
    const pool = ofPriority.filter((c) => c.bucket === bucket);

    let pick: T;
    if (input.random() < FEED.starvationShare) {
      // The oldest of the bucket at any priority, so no item in the window waits forever behind the priority draw; while
      // `PRIORITY_SERVED_FIRST` has candidates it is the oldest of the draw's pool, so nothing goes ahead of them.
      const from = priority === PRIORITY_SERVED_FIRST ? pool : left;
      pick = from.filter((c) => c.bucket === bucket).sort(byAge)[0];
    } else {
      const lead = pool[0];
      pick = pool
        .filter((c) => c.tier === lead.tier)
        .sort((a, b) => tieBreak(input.playerId, a.id) - tieBreak(input.playerId, b.id))[0];
    }
    left.splice(left.indexOf(pick), 1);
    served.push(pick);
    recent.unshift(pick.bucket);
    recent.length = Math.min(recent.length, FEED.recentJudged);
  }
  return served;
}
