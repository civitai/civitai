import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';

import { getPaginatedPurchasableRewards } from '~/server/services/purchasable-reward.service';

const cover = {
  id: 1,
  url: 'cover.png',
  nsfwLevel: 1,
  userId: 999,
  modelRestricted: false,
  ingestion: 'Scanned',
  needsReview: null,
  blockedFor: null,
  meta: null,
  metadata: { width: 1, ruleId: 'rule-1', ruleReason: 'reason', blockPublishedAppId: 7 },
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe('purchasable reward covers', () => {
  // Which covers pass is the database's answer (stranger-cover-picker.pglite.test.ts).
  it('the reward list sends a servable cover without its block provenance', async () => {
    dbMock.dbRead.$queryRaw.mockResolvedValue([{ id: 1 }]);
    dbMock.dbRead.purchasableReward.findMany.mockResolvedValue([
      { id: 5, title: 'Reward', coverImage: cover },
    ] as never);
    dbMock.dbRead.purchasableReward.count.mockResolvedValue(1 as never);

    const { items } = await getPaginatedPurchasableRewards({ page: 1, limit: 10 } as never);

    expect(items[0].coverImage).toMatchObject({ id: 1, metadata: { width: 1 } });
    expect(JSON.stringify(items[0])).not.toMatch(/ruleId|ruleReason|blockPublishedAppId/i);
  });
});
