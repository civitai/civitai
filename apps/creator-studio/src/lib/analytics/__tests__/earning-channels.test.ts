import { describe, expect, it } from 'vitest';
import { PERFORMANCE_CHANNELS, shownChannels, type PerformanceChannel } from '../earning-channels';

const row = (earned: Partial<Record<PerformanceChannel, number>> = {}) => ({
  channels: Object.fromEntries(
    PERFORMANCE_CHANNELS.map((c) => [c, { received: [{ total: earned[c] ?? 0 }] }])
  ) as Record<PerformanceChannel, { received: { total: number }[] }>,
});

describe('shownChannels', () => {
  it('hides every channel no row earned through', () => {
    expect(shownChannels([row(), row()], 'generations')).toEqual([]);
  });

  it('shows a channel once any row earned through it, in the fixed column order', () => {
    expect(
      shownChannels([row({ donation: 5 }), row({ licenseFee: 2, tip: 3 })], 'generations')
    ).toEqual(['licenseFee', 'tip', 'donation']);
  });

  // Both tables build their sort keys as `channel:<channel>`; a stored sort must keep its column.
  it('keeps an empty channel while the table is sorted by it', () => {
    expect(shownChannels([row()], 'channel:compensation')).toEqual(['compensation']);
  });
});
