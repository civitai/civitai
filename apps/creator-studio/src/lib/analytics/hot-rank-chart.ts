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
