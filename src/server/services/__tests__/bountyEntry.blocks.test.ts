import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import '~/__tests__/mocks/redis.mock';
import {
  awardBountyEntryHandler,
  upsertBountyEntryHandler,
} from '~/server/controllers/bountyEntry.controller';
import type { ProtectedContext } from '~/server/createContext';

const BOUNTY_ID = 10;
const ENTRY_ID = 20;
const HOST_ID = 1;
const ENTRANT_ID = 2;

loggingMock.logToAxiom.mockImplementation(() => Promise.resolve());

// Block rows as [blocker, blocked]; the block caches miss in redis and read these through SQL.
let blocks: [number, number][];

const sqlText = (strings: unknown) =>
  Array.isArray(strings) ? (strings as string[]).join('?') : String(strings);

// The primary the write gate confirms on when the cache says "not blocked".
function installPrimary(rows: [number, number][]) {
  dbMock.dbWrite.userEngagement.findFirst.mockImplementation((async ({
    where,
  }: {
    where: { userId: number; targetUserId: number };
  }) =>
    rows.some(([by, to]) => by === where.userId && to === where.targetUserId)
      ? { userId: where.userId }
      : null) as never);
}

function installQueryRaw() {
  dbMock.dbWrite.$queryRaw.mockImplementation((async (strings: unknown, ...values: unknown[]) => {
    const sql = sqlText(strings);
    if (sql.includes('"UserEngagement"')) {
      const userId = values[0] as number;
      // BlockedUsers: who this user blocked. BlockedByUsers: who blocked this user.
      if (sql.includes('WHERE ue."userId"'))
        return blocks.filter(([by]) => by === userId).map(([, id]) => ({ id, username: null }));
      if (sql.includes('WHERE ue."targetUserId"'))
        return blocks.filter(([, to]) => to === userId).map(([id]) => ({ id, username: null }));
    }
    // The award's locked Bounty row.
    return [
      {
        userId: HOST_ID,
        complete: false,
        refunded: false,
        poi: false,
        availability: 'Public',
        meta: {},
      },
    ];
  }) as never);
}

const ctxFor = (userId: number) =>
  ({
    user: { id: userId },
    features: { canViewNsfw: true },
    track: { bountyEntry: vi.fn(() => Promise.resolve()) },
  } as unknown as ProtectedContext);

const directions = [
  ['the host blocked the entrant', [HOST_ID, ENTRANT_ID]],
  ['the entrant blocked the host', [ENTRANT_ID, HOST_ID]],
] as const;

// Bounty entry, like crucible entry, is refused across a block either way; moderators are exempt
// (decided in civitai/civitai#10775).
describe('bounty entry submit across a block', () => {
  const input = { bountyId: BOUNTY_ID, files: [] } as unknown as Parameters<
    typeof upsertBountyEntryHandler
  >[0]['input'];

  beforeEach(() => {
    vi.clearAllMocks();
    blocks = [];
    installQueryRaw();
    installPrimary([]);
    dbMock.dbRead.bounty.findUnique.mockResolvedValue({
      userId: HOST_ID,
      complete: false,
      entryLimit: 1,
      entries: [{ userId: ENTRANT_ID }],
    });
  });

  it.each(directions)('reads as a missing bounty when %s', async (_, block) => {
    blocks = [[...block]];
    await expect(upsertBountyEntryHandler({ input, ctx: ctxFor(ENTRANT_ID) })).rejects.toThrow(
      'Could not find entity'
    );
    expect(dbMock.dbWrite.$transaction).not.toHaveBeenCalled();
  });

  it('refuses a block the cache has not caught up with', async () => {
    installPrimary([[HOST_ID, ENTRANT_ID]]);
    await expect(upsertBountyEntryHandler({ input, ctx: ctxFor(ENTRANT_ID) })).rejects.toThrow(
      'Could not find entity'
    );
    expect(dbMock.dbWrite.$transaction).not.toHaveBeenCalled();
  });

  it('lets a moderator through a block', async () => {
    blocks = [[HOST_ID, ENTRANT_ID]];
    const ctx = ctxFor(ENTRANT_ID);
    (ctx.user as { isModerator?: boolean }).isModerator = true;
    await expect(upsertBountyEntryHandler({ input, ctx })).rejects.toThrow(
      'You have reached the maximum number of entries for this bounty'
    );
  });

  it('reaches the later checks with no block', async () => {
    await expect(upsertBountyEntryHandler({ input, ctx: ctxFor(ENTRANT_ID) })).rejects.toThrow(
      'You have reached the maximum number of entries for this bounty'
    );
  });
});

describe('bounty entry award across a block', () => {
  const input = { id: ENTRY_ID };

  beforeEach(() => {
    vi.clearAllMocks();
    blocks = [];
    installQueryRaw();
    installPrimary([]);
    dbMock.dbRead.bountyEntry.findUnique.mockResolvedValue({ userId: ENTRANT_ID });
    dbMock.dbWrite.bountyEntry.findUniqueOrThrow.mockResolvedValue({
      id: ENTRY_ID,
      bountyId: BOUNTY_ID,
      userId: ENTRANT_ID,
    });
    dbMock.dbWrite.bountyBenefactor.findUniqueOrThrow.mockResolvedValue({
      bountyId: BOUNTY_ID,
      userId: HOST_ID,
      unitAmount: 100,
      currency: 'BUZZ',
      awardedToId: 999,
    });
  });

  it.each(directions)('reads as a missing entry when %s', async (_, block) => {
    blocks = [[...block]];
    await expect(awardBountyEntryHandler({ input, ctx: ctxFor(HOST_ID) })).rejects.toThrow(
      'Could not find entity'
    );
    expect(dbMock.dbWrite.bountyBenefactor.update).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.bounty.update).not.toHaveBeenCalled();
  });

  it('refuses a block the cache has not caught up with', async () => {
    installPrimary([[ENTRANT_ID, HOST_ID]]);
    await expect(awardBountyEntryHandler({ input, ctx: ctxFor(HOST_ID) })).rejects.toThrow(
      'Could not find entity'
    );
    expect(dbMock.dbWrite.bountyBenefactor.update).not.toHaveBeenCalled();
  });

  it('lets a moderator through a block', async () => {
    blocks = [[ENTRANT_ID, HOST_ID]];
    const ctx = ctxFor(HOST_ID);
    (ctx.user as { isModerator?: boolean }).isModerator = true;
    await expect(awardBountyEntryHandler({ input, ctx })).rejects.toThrow(
      'Supporters have already awarded an entry.'
    );
  });

  it('reaches the benefactor check with no block', async () => {
    await expect(awardBountyEntryHandler({ input, ctx: ctxFor(HOST_ID) })).rejects.toThrow(
      'Supporters have already awarded an entry.'
    );
  });
});
