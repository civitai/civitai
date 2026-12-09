/** The models the Hot rank chart opens on: the `count` best ranked on the latest day that have a history. */
export function defaultHotRankPicks(
  ranks: Record<number, number>,
  history: Record<number, unknown>,
  count = 5
): number[] {
  return Object.entries(ranks)
    .filter(([id]) => id in history)
    .sort((a, b) => a[1] - b[1])
    .slice(0, count)
    .map(([id]) => Number(id));
}

/**
 * The models the chart shows: the creator's saved picks that still have a line, else the defaults.
 * Anything that is not an array (nothing saved, or a value storage handed back malformed) opens on the defaults; an empty array is a creator who cleared the chart, and stays cleared.
 */
export function resolveHotRankPicks(
  saved: unknown,
  ranks: Record<number, number>,
  history: Record<number, unknown>
): number[] {
  if (!Array.isArray(saved)) return defaultHotRankPicks(ranks, history);
  if (saved.length === 0) return [];
  const live = saved.filter((id): id is number => Number.isInteger(id) && id in history);
  return live.length > 0 ? live : defaultHotRankPicks(ranks, history);
}
