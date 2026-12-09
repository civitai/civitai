import type { NextApiRequest } from 'next';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as FliptClient from '~/server/flipt/client';

// Flipt opens user challenges and crucibles to everyone, so a non-moderator can create both.
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  ensureFliptInitialized: async () => undefined,
  getFliptClientSync: () => ({}),
  isFliptSync: (key: string) => (key === 'user-challenges' || key === 'crucible' ? true : null),
}));

import { dbMock } from '~/__tests__/mocks/db.mock';
import { getUsageLimits } from '~/server/services/usage-limits.service';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import type { SessionUser } from '~/types/session';

/**
 * The `challenges.active` row: challenges and crucibles are each held to the limit on their own,
 * so the row shows the type closest to it (Justin's call, 2026-12-09), at the limit enforcement
 * reads from the subscription, whatever tier the session carries.
 */

const req = { headers: {}, socket: {} } as unknown as NextApiRequest;
const member = {
  id: 990000002,
  tier: 'free',
  isModerator: false,
  createdAt: new Date(2020, 0, 1),
} as unknown as SessionUser;

const subscription = (tier: string) => ({
  userId: member.id,
  status: 'active',
  metadata: null,
  product: { metadata: { tier } },
  price: { unitAmount: 0, interval: 'month' },
});

async function challengesRow(user: SessionUser) {
  const { limits } = await getUsageLimits({
    user,
    req,
    tokenScope: TokenScope.Full,
    ids: ['challenges.active'],
  });
  return limits.find((row) => row.id === 'challenges.active');
}

beforeEach(() => {
  vi.clearAllMocks();
  dbMock.dbRead.keyValue.findUnique.mockResolvedValue(null as never);
  dbMock.dbWrite.customerSubscription.findMany.mockResolvedValue([] as never);
});

describe('challenges.active row', () => {
  it('shows the fuller type against the limit of the tier in the database', async () => {
    // Gold in the database, free on the session: enforcement reads gold's limit of 5.
    dbMock.dbWrite.customerSubscription.findMany.mockResolvedValue([
      subscription('gold'),
    ] as never);
    dbMock.dbRead.challenge.count.mockResolvedValue(1 as never);
    dbMock.dbRead.crucible.count.mockResolvedValue(3 as never);

    expect(await challengesRow(member)).toEqual({
      id: 'challenges.active',
      area: 'challenges',
      label: 'Challenges or crucibles running at once',
      limit: 5,
      used: 3,
      remaining: 2,
      windowSeconds: null,
      window: 'standing',
      nextAt: null,
      resetAt: null,
      display: 'shown',
    });
  });

  it("counts a moderator's challenges, not their crucibles, which are not limited", async () => {
    dbMock.dbRead.challenge.count.mockResolvedValue(1 as never);
    dbMock.dbRead.crucible.count.mockResolvedValue(4 as never);

    expect(await challengesRow({ ...member, isModerator: true })).toMatchObject({
      limit: 1,
      used: 1,
      remaining: 0,
    });
  });
});
