import { describe, expect, it } from 'vitest';
import { listingTextLock } from '~/components/CreatorShop/Review/review.constants';
import { CosmeticShopItemStatus } from '~/shared/utils/prisma/enums';

describe('listingTextLock', () => {
  it('lets moderators rename published and pending items', () => {
    expect(listingTextLock(CosmeticShopItemStatus.Published).editable).toBe(true);
    expect(listingTextLock(CosmeticShopItemStatus.PendingReview).editable).toBe(true);
  });

  // Policy pin: a moderator save on RequestedChanges would move the item to PendingReview
  // (updateCreatorShopItem), resubmitting it for the creator.
  it('locks an item waiting on the creator, and says why', () => {
    const lock = listingTextLock(CosmeticShopItemStatus.RequestedChanges);
    expect(lock.editable).toBe(false);
    expect(lock.reason).toMatch(/waiting on the creator/i);
  });

  it('gives rejected, archived and draft items a reason that fits them', () => {
    expect(listingTextLock(CosmeticShopItemStatus.Rejected).reason).toMatch(
      /rejected and archived/i
    );
    expect(listingTextLock(CosmeticShopItemStatus.Archived).editable).toBe(false);
    const draft = listingTextLock(CosmeticShopItemStatus.Draft);
    expect(draft.editable).toBe(false);
    expect(draft.reason).not.toMatch(/rejected/i);
  });
});
