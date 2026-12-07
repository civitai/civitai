// The six ways a model earns, as separate columns on /analytics/models and the per-model page. `licenseFee`,
// `compensation` and `tip` come from resourceCompensations; the other three are buyer-funded and only exist in
// buzzTransactions. Client-safe so the server read and both pages share one list.
export const PERFORMANCE_CHANNELS = [
  'licenseFee',
  'compensation',
  'tip',
  'earlyAccess',
  'permanentAccess',
  'donation',
] as const;
export type PerformanceChannel = (typeof PERFORMANCE_CHANNELS)[number];

// Short headers: eight columns at full width push the last one past the container's right edge and behind the
// horizontal scroll, where it reads as missing. `tip` says "Generation" because the /earnings Tips card means
// user-to-user tips, a different thing.
export const CHANNEL_HEAD: Record<PerformanceChannel, string> = {
  licenseFee: 'License Fees',
  compensation: 'Compensation',
  tip: 'Generation Tips',
  earlyAccess: 'Early Access',
  permanentAccess: 'Perm. Access',
  donation: 'Donations',
};

// Namespaced so a channel key can never collide with `generations` / `downloads` in a table's sort key.
export const CHANNEL_SORT_PREFIX = 'channel:';

type ChannelRow = { channels: Record<PerformanceChannel, { received: { total: number }[] }> };

// A channel column appears only when some row earned through it in the range, as the main app's creator
// dashboard shows its Tips tab: most creators use two or three channels, and always-empty columns push the
// table past its container. A column stays while the table is sorted by it, so a stored sort never points at a
// missing column.
export function shownChannels(rows: ChannelRow[], sortKey: string): PerformanceChannel[] {
  return PERFORMANCE_CHANNELS.filter(
    (c) =>
      sortKey === CHANNEL_SORT_PREFIX + c ||
      rows.some((r) => r.channels[c].received.some((x) => x.total > 0))
  );
}
