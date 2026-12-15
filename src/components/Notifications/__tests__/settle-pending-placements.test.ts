import { describe, expect, it } from 'vitest';
import { settlePendingPlacements } from '~/components/Notifications/notifications.utils';

const counts = {
  all: 4,
  pendingPlacements: 3,
  pendingStickerPlacements: 1,
  pendingRemixSubmissions: 2,
};

describe('settlePendingPlacements', () => {
  it('takes an accepted remix off the remix segment and the menu badge', () => {
    expect(settlePendingPlacements(counts, 'remix', 1)).toEqual({
      ...counts,
      pendingPlacements: 2,
      pendingRemixSubmissions: 1,
    });
  });

  it('takes accepted stickers off the sticker segment and the menu badge', () => {
    expect(settlePendingPlacements(counts, 'sticker', 1)).toEqual({
      ...counts,
      pendingPlacements: 2,
      pendingStickerPlacements: 0,
    });
  });

  it('clears both queues to zero after one sticker and one remix', () => {
    const afterSticker = settlePendingPlacements(counts, 'sticker', 1);
    const afterRemix = settlePendingPlacements(afterSticker, 'remix', 2);
    expect(afterRemix).toMatchObject({
      pendingPlacements: 0,
      pendingStickerPlacements: 0,
      pendingRemixSubmissions: 0,
    });
  });

  it('never counts below zero when more settle than the cache knew of', () => {
    expect(settlePendingPlacements(counts, 'remix', 5)).toMatchObject({
      pendingPlacements: 1,
      pendingRemixSubmissions: 0,
    });
  });

  it('leaves the unread counts alone', () => {
    expect(settlePendingPlacements(counts, 'remix', 1)?.all).toBe(4);
  });
});
