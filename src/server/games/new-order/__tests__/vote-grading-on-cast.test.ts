import { PGlite } from '@electric-sql/pglite';
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { pgliteKysely } from '~/__tests__/pglite-kysely';
import {
  CSAM_LINK_TABLES_SQL,
  WITHHELD_TABLES_SQL,
} from '../../../../../packages/civitai-shared/src/__tests__/csam-restriction-cases';

// A Knight vote is graded when it is cast only if that vote decided the image. Until then it stays
// Pending and the decision grades it (the settle rewrites only Pending votes); a round that ends
// undecided has its votes voided.

const {
  counter,
  knightPool,
  inquisitorPool,
  ratingsCounter,
  mockCh,
  mockClearRatings,
  mockUpdateLevel,
} = vi.hoisted(() => {
  const counter = () => ({
    increment: vi.fn().mockResolvedValue(0),
    decrement: vi.fn().mockResolvedValue(0),
    reset: vi.fn().mockResolvedValue(undefined),
    getCount: vi.fn().mockResolvedValue(0),
    getCountBatch: vi.fn(),
    getAll: vi.fn().mockResolvedValue([]),
    exists: vi.fn().mockResolvedValue(false),
    key: 'stub',
  });
  return {
    counter: counter(),
    knightPool: counter(),
    inquisitorPool: counter(),
    ratingsCounter: counter(),
    mockCh: { $query: vi.fn(), $exec: vi.fn(), insert: vi.fn() },
    mockClearRatings: vi.fn(),
    mockUpdateLevel: vi.fn(),
  };
});

const holder = vi.hoisted(() => ({ db: null as unknown as PGlite }));
// The withheld rule a down-rating consensus asks runs for real.
vi.mock('~/server/db/kyselyDb', () => {
  const db = pgliteKysely(() => holder.db);
  return { kyselyRead: db, kyselyWrite: db };
});

vi.mock('~/server/games/new-order/utils', () => ({
  // The branch reads this to map a Paladin onto the Templar pools; the real mapping is one line.
  legacyRank: (rank: string) => (rank === 'Paladin' ? 'Templar' : rank),
  acolyteFailedJudgments: counter,
  allJudgmentsCounter: counter,
  blessedBuzzCounter: counter,
  correctJudgmentsCounter: counter,
  expCounter: counter,
  fervorCounter: counter,
  pendingBuzzCounter: counter,
  recentlyGrantedBuzzCounter: counter,
  sanityCheckFailuresCounter: counter,
  smitesCounter: counter,
  poolCounters: {
    Knight: { a: [knightPool], b: [] },
    Inquisitor: { a: [inquisitorPool], b: [] },
  },
  DEFAULT_POOL_QUOTAS: {},
  checkVotingRateLimit: vi.fn().mockResolvedValue({ allowed: true }),
  computePoolTargets: vi.fn(),
  getActiveSlot: vi.fn().mockResolvedValue('a'),
  clearImageRatings: mockClearRatings,
  getImageRatingsCounter: vi.fn(() => ratingsCounter),
  getVotingCooldownUntil: vi.fn().mockResolvedValue(null),
  getVotingRateLimitConfig: vi.fn().mockResolvedValue(null),
}));
vi.mock('~/server/clickhouse/client', () => ({ clickhouse: mockCh }));
vi.mock('~/server/utils/errorHandling', () => ({
  handleLogError: vi.fn(),
  throwBadRequestError: vi.fn(),
  throwInternalServerError: vi.fn(),
  throwNotFoundError: vi.fn(),
  throwRateLimitError: vi.fn(),
  runClickHouseRead: (read: () => unknown) => read(),
}));
vi.mock('~/server/utils/otel-helpers', () => ({ withSpan: (_n: string, fn: any) => fn() }));
vi.mock('~/server/utils/game-helpers', () => ({
  getLevelProgression: vi.fn(() => ({ level: 1 })),
}));
vi.mock('~/server/utils/cache-helpers', () => ({
  fetchThroughCache: vi.fn().mockResolvedValue([{ type: 'Knight', name: 'Knight', minExp: 0 }]),
}));
vi.mock('~/server/utils/distributed-lock', () => ({
  withDistributedLock: (_opts: unknown, fn: () => unknown) => fn(),
}));
vi.mock('~/server/services/image.service', () => ({
  handleBlockImages: vi.fn(),
  updateImageNsfwLevel: mockUpdateLevel,
}));
vi.mock('~/server/services/notification.service', () => ({ createNotification: vi.fn() }));
vi.mock('~/server/services/report.service', () => ({ createReport: vi.fn() }));
vi.mock('~/server/services/user.service', () => ({ awardTrophyCosmetic: vi.fn() }));
vi.mock('~/utils/signal-client', () => ({
  signalClient: {
    topicSend: vi.fn().mockResolvedValue(undefined),
    send: vi.fn().mockResolvedValue(undefined),
  },
}));

import { addImageRating } from '~/server/services/games/new-order.service';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { NsfwLevel, NewOrderImageRatingStatus } from '~/server/common/enums';
import { KNIGHTS_VOTE_NSFW_LEVEL_REASON } from '@civitai/shared/new-order';
import { NewOrderRankType } from '~/shared/utils/prisma/enums';

const CLEAN = 1;
const WITHHELD = 2; // withheld from a moderator without the grant
const PLAYER = 5;

const rows: Record<number, { needsReview: string | null }> = {
  [CLEAN]: { needsReview: null },
  [WITHHELD]: { needsReview: null },
};

beforeAll(async () => {
  holder.db = new PGlite();
  await holder.db.exec(CSAM_LINK_TABLES_SQL);
  await holder.db.exec(`
    CREATE TABLE "Image" (
      id int PRIMARY KEY, url text NOT NULL, ingestion text NOT NULL DEFAULT 'Scanned',
      "needsReview" text, "blockedFor" text, "userId" int NOT NULL, "pHash" bigint, "postId" int
    );
    ${WITHHELD_TABLES_SQL}
    INSERT INTO "Image" (id, url, "userId") VALUES (${CLEAN}, 'key-1', 7);
    INSERT INTO "Image" (id, url, "userId") VALUES (${WITHHELD}, 'key-2', 7);
    INSERT INTO "Image" (id, url, ingestion, "blockedFor", "userId") VALUES (3, 'key-2', 'Blocked', 'CSAM', 8);
  `);
}, 60_000);
const row = (id: number, select: Record<string, boolean>) => {
  const full: Record<string, unknown> = {
    id,
    url: `https://example.test/${id}.jpg`,
    nsfwLevel: NsfwLevel.XXX,
    metadata: {},
    ...rows[id],
  };
  return Object.fromEntries(Object.keys(select).map((key) => [key, full[key]]));
};

beforeEach(() => {
  vi.clearAllMocks();
  dbMock.dbRead.image.findMany.mockImplementation(async (args: any) =>
    (args.where.id.in as number[]).filter((id) => rows[id]).map((id) => row(id, args.select))
  );
  dbMock.dbRead.image.findUnique.mockImplementation(async (args: any) =>
    rows[args.where.id] ? row(args.where.id, args.select) : null
  );
  dbMock.dbWrite.image.findMany.mockImplementation(async (args: any) =>
    (args.where.id.in as number[]).filter((id) => rows[id]).map((id) => row(id, args.select))
  );
  dbMock.dbRead.newOrderPlayer.findUnique.mockResolvedValue({
    user: {},
    rankType: NewOrderRankType.Knight,
    rank: { name: 'Knight' },
    startAt: new Date('2026-01-01T00:00:00Z'),
  });
  redisMock.redis.exists.mockResolvedValue(1);
  redisMock.redis.smIsMember.mockImplementation(async (_key: string, ids: string[]) =>
    ids.map(() => false)
  );
  redisMock.sysRedis.sMembers.mockResolvedValue([]);
  redisMock.sysRedis.sIsMember.mockResolvedValue(false);
  // processFinalRatings is throttled; a recent last run makes it return before touching Redis.
  redisMock.sysRedis.incr.mockResolvedValue(1);
  redisMock.sysRedis.get.mockResolvedValue(String(Date.now()));
  mockCh.insert.mockResolvedValue(undefined);
  const chain: any = { sAdd: () => chain, expire: () => chain, exec: async () => [] };
  redisMock.redis.multi.mockReturnValue(chain);
  knightPool.getAll.mockResolvedValue([]);
  knightPool.reset.mockResolvedValue(undefined);
  // updatePendingImageRatings, run when this vote decides the image
  mockCh.$query.mockResolvedValue([]);
  mockCh.$exec.mockResolvedValue(undefined);
  dbMock.dbWrite.$queryRaw.mockResolvedValue([]);
});

// The image is XXX and the Knight vote limit is 5. `voteNumber` is the vote being cast; `tally` is
// the weighted tally the consensus check reads (a score of 10 000 on one level is a consensus, 100
// is not).
async function castVote({
  voteNumber,
  rating,
  tally,
  imageId = CLEAN,
}: {
  voteNumber: number;
  rating: NsfwLevel;
  tally: { level: NsfwLevel; score: number };
  imageId?: number;
}) {
  knightPool.exists.mockImplementation(async (id: number) => id === imageId);
  knightPool.getCount.mockResolvedValue(voteNumber - 1);
  knightPool.increment.mockResolvedValue(voteNumber);
  ratingsCounter.getAll.mockResolvedValue([{ value: `Knight-${tally.level}`, score: tally.score }]);
  const tracker = { newOrderImageRating: vi.fn().mockResolvedValue(undefined) };
  await addImageRating({ playerId: PLAYER, imageId, rating, chTracker: tracker as any });
  const calls = tracker.newOrderImageRating.mock.calls;
  return calls.length ? (calls[0][0].status as NewOrderImageRatingStatus) : 'not recorded';
}

const voidedIds = () =>
  mockCh.insert.mock.calls
    .filter(([args]) => args.table === 'knights_rating_updates_buffer')
    .flatMap(([args]) => args.values as { imageId: number; rating: null }[])
    .map((v) => {
      expect(v.rating).toBeNull();
      return v.imageId;
    });

const votesGraded = () =>
  mockCh.$query.mock.calls.some(([sql]) =>
    /FROM knights_new_order_image_rating\s+WHERE imageId = /.test((sql as string[]).join(''))
  );

const gradedAgainst = () =>
  mockCh.$exec.mock.calls
    .find(([sql]) => (sql as string[]).join('').includes('knights_rating_updates_buffer'))
    ?.slice(1);

const NO_CONSENSUS = { level: NsfwLevel.X, score: 100 };
const CONSENSUS_X = { level: NsfwLevel.X, score: 10_000 };
const CONSENSUS_XXX = { level: NsfwLevel.XXX, score: 10_000 };

describe('grading a Knight vote when it is cast', () => {
  it('vote 5 with no decision stays Pending', async () => {
    expect(await castVote({ voteNumber: 5, rating: NsfwLevel.XXX, tally: NO_CONSENSUS })).toBe(
      NewOrderImageRatingStatus.Pending
    );
    expect(mockUpdateLevel).not.toHaveBeenCalled();
    expect(voidedIds()).toEqual([]);
  });

  it('vote 5 that decides is graded against the decided level', async () => {
    mockUpdateLevel.mockResolvedValue(NsfwLevel.X);
    expect(await castVote({ voteNumber: 5, rating: NsfwLevel.X, tally: CONSENSUS_X })).toBe(
      NewOrderImageRatingStatus.Correct
    );

    vi.clearAllMocks();
    mockUpdateLevel.mockResolvedValue(NsfwLevel.X);
    expect(await castVote({ voteNumber: 5, rating: NsfwLevel.XXX, tally: CONSENSUS_X })).toBe(
      NewOrderImageRatingStatus.Failed
    );
  });

  it('a vote past the limit is not recorded; it ends the undecided round and voids its votes', async () => {
    expect(await castVote({ voteNumber: 6, rating: NsfwLevel.X, tally: NO_CONSENSUS })).toBe(
      'not recorded'
    );
    expect(knightPool.reset).toHaveBeenCalledWith({ id: CLEAN });
    expect(voidedIds()).toEqual([CLEAN]);
  });

  it('a consensus that would lower a withheld image leaves its level and sends it to a moderator', async () => {
    mockUpdateLevel.mockResolvedValue(NsfwLevel.X);
    expect(
      await castVote({ voteNumber: 5, rating: NsfwLevel.X, tally: CONSENSUS_X, imageId: WITHHELD })
    ).toBe(NewOrderImageRatingStatus.Pending);
    expect(mockUpdateLevel).not.toHaveBeenCalled();
    expect(inquisitorPool.getCount).toHaveBeenCalledWith(WITHHELD);
    expect(voidedIds()).toEqual([]);
  });

  it('a consensus the write refuses (withheld since the check) stays Pending and goes to a moderator', async () => {
    mockUpdateLevel.mockResolvedValue(undefined);
    expect(await castVote({ voteNumber: 5, rating: NsfwLevel.X, tally: CONSENSUS_X })).toBe(
      NewOrderImageRatingStatus.Pending
    );
    expect(mockUpdateLevel).toHaveBeenCalledOnce();
    expect(inquisitorPool.getCount).toHaveBeenCalledWith(CLEAN);
    expect(votesGraded()).toBe(false);
    expect(voidedIds()).toEqual([]);
  });

  // civitai/civitai#11107: a moderator's lock is a ruling, so the round closes against it.
  it.each([
    ['equal to the consensus, Correct', NsfwLevel.X, NewOrderImageRatingStatus.Correct],
    ['different from the consensus, Failed', NsfwLevel.R, NewOrderImageRatingStatus.Failed],
  ])(
    "a consensus a moderator's lock refused is graded against the locked level (%s) and closes",
    async (_, lockedLevel, status) => {
      mockUpdateLevel.mockResolvedValue(undefined);
      dbMock.dbWrite.image.findUnique.mockResolvedValue({
        nsfwLevel: lockedLevel,
        nsfwLevelLocked: true,
        metadata: { nsfwLevelReason: 'moderator' },
        ingestion: 'Scanned',
        blockedFor: null,
      } as never);
      try {
        expect(await castVote({ voteNumber: 5, rating: NsfwLevel.X, tally: CONSENSUS_X })).toBe(
          status
        );
        expect(inquisitorPool.getCount).not.toHaveBeenCalled();
        expect(knightPool.reset).toHaveBeenCalledWith({ id: CLEAN });
        expect(gradedAgainst()).toEqual([CLEAN, lockedLevel]);
      } finally {
        dbMock.dbWrite.image.findUnique.mockReset();
      }
    }
  );

  // The same cases as apps/knights moderatorRuledImageSql / moderatorRuling: only a moderator's lock
  // on a level above 0, with no block marker, is a ruling; change them together. A Blocked level
  // reaches the lookup only under a consensus one step below it (XXX).
  const moderatorLock = {
    nsfwLevel: NsfwLevel.R,
    nsfwLevelLocked: true,
    metadata: { nsfwLevelReason: 'moderator' },
    ingestion: 'Scanned',
    blockedFor: null,
  };
  // The primary is what the lock lookup and the Inquisitor queue's block check both read.
  const onPrimary = (fields: Record<string, unknown>) => {
    dbMock.dbWrite.image.findUnique.mockResolvedValue({ ...moderatorLock, ...fields } as never);
    dbMock.dbWrite.image.findMany.mockImplementation(async (args: any) => [
      { ...row(CLEAN, args.select), ...moderatorLock, ...fields },
    ]);
  };
  const escalationSkipped = () =>
    loggingMock.logToAxiom.mock.calls.some(
      ([e]) => (e as { name?: string })?.name === 'new-order-escalation-skipped'
    );
  it.each([
    ['a moderator lock with no reason', { metadata: null }, NsfwLevel.R, CONSENSUS_X],
    ['an unlocked image', { nsfwLevelLocked: false }, undefined, CONSENSUS_X],
    [
      'a lock an earlier Knights vote set',
      { metadata: { nsfwLevelReason: KNIGHTS_VOTE_NSFW_LEVEL_REASON } },
      undefined,
      CONSENSUS_X,
    ],
    ['a locked level of 0', { nsfwLevel: 0 }, undefined, CONSENSUS_X],
  ])(
    'a refused consensus on %s: closes at the lock or goes to a moderator',
    async (_, fields, ruled, tally) => {
      mockUpdateLevel.mockResolvedValue(undefined);
      onPrimary(fields);
      try {
        await castVote({ voteNumber: 5, rating: NsfwLevel.X, tally });
        expect(gradedAgainst()).toEqual(ruled === undefined ? undefined : [CLEAN, ruled]);
        if (ruled === undefined) expect(inquisitorPool.getCount).toHaveBeenCalledWith(CLEAN);
        else expect(inquisitorPool.getCount).not.toHaveBeenCalled();
        expect(voidedIds()).toEqual([]);
      } finally {
        dbMock.dbWrite.image.findUnique.mockReset();
      }
    }
  );

  // The Inquisitor queue takes no blocked image, so nothing will settle these votes: void them.
  it.each([
    ['a locked Blocked level', { nsfwLevel: NsfwLevel.Blocked }, CONSENSUS_XXX],
    ['Blocked ingestion', { ingestion: 'Blocked' }, CONSENSUS_X],
    ['a block reason', { blockedFor: 'Moderated' }, CONSENSUS_X],
  ])(
    'a consensus refused on a blocked image (%s) voids its votes and grades nothing',
    async (_, fields, tally) => {
      mockUpdateLevel.mockResolvedValue(undefined);
      onPrimary(fields);
      dbMock.dbRead.image.findMany.mockImplementation(async (args: any) => [
        { ...row(CLEAN, args.select), ...moderatorLock, ...fields },
      ]);
      try {
        expect(await castVote({ voteNumber: 5, rating: NsfwLevel.X, tally })).toBe(
          NewOrderImageRatingStatus.Inconclusive
        );
        expect(votesGraded()).toBe(false);
        expect(inquisitorPool.getCount).not.toHaveBeenCalled();
        expect(knightPool.reset).toHaveBeenCalledWith({ id: CLEAN });
        expect(voidedIds()).toEqual([CLEAN]);
        expect(escalationSkipped()).toBe(true);
      } finally {
        dbMock.dbWrite.image.findUnique.mockReset();
      }
    }
  );

  it('a block the replica has not seen yet is still refused by the Inquisitor queue', async () => {
    mockUpdateLevel.mockResolvedValue(undefined);
    onPrimary({ blockedFor: 'Moderated' });
    try {
      expect(await castVote({ voteNumber: 5, rating: NsfwLevel.X, tally: CONSENSUS_X })).toBe(
        NewOrderImageRatingStatus.Inconclusive
      );
      expect(inquisitorPool.getCount).not.toHaveBeenCalled();
      expect(voidedIds()).toEqual([CLEAN]);
    } finally {
      dbMock.dbWrite.image.findUnique.mockReset();
    }
  });

  it('control: a consensus the write applies grades the votes and sends nothing to a moderator', async () => {
    mockUpdateLevel.mockResolvedValue(NsfwLevel.X);
    expect(await castVote({ voteNumber: 5, rating: NsfwLevel.X, tally: CONSENSUS_X })).toBe(
      NewOrderImageRatingStatus.Correct
    );
    expect(inquisitorPool.getCount).not.toHaveBeenCalled();
    expect(votesGraded()).toBe(true);
  });

  it('judges the loosening against the primary level when the replica still has the old one', async () => {
    dbMock.dbRead.image.findUnique.mockImplementation(async (args: any) => ({
      ...row(args.where.id, args.select),
      ...('nsfwLevel' in args.select && { nsfwLevel: NsfwLevel.X }),
    }));
    dbMock.dbWrite.image.findUnique.mockResolvedValue({ nsfwLevel: NsfwLevel.XXX } as never);
    mockUpdateLevel.mockResolvedValue(NsfwLevel.X);
    expect(
      await castVote({ voteNumber: 5, rating: NsfwLevel.X, tally: CONSENSUS_X, imageId: WITHHELD })
    ).toBe(NewOrderImageRatingStatus.Pending);
    expect(mockUpdateLevel).not.toHaveBeenCalled();
  });

  // A moderator's own rating writes at once, under the moderator's own grant. It is a vote, so a
  // blocked image is skipped, not refused (the write's `skipBlocked`).
  it.each([false, true])(
    "forwards a moderator's grant (%s) to the rating write, as a vote that skips a blocked image",
    async (csamReview) => {
      knightPool.exists.mockImplementation(async (id: number) => id === WITHHELD);
      knightPool.getCount.mockResolvedValue(0);
      const tracker = { newOrderImageRating: vi.fn().mockResolvedValue(undefined) };
      await addImageRating({
        playerId: PLAYER,
        imageId: WITHHELD,
        rating: NsfwLevel.X,
        chTracker: tracker as any,
        isModerator: true,
        csamReview,
      }).catch(() => undefined);
      expect(mockUpdateLevel).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ id: WITHHELD, isModerator: true, csamReview, skipBlocked: true })
      );
    }
  );

  it('control: a vote below the limit voids nothing', async () => {
    expect(await castVote({ voteNumber: 3, rating: NsfwLevel.X, tally: NO_CONSENSUS })).toBe(
      NewOrderImageRatingStatus.Pending
    );
    expect(knightPool.reset).not.toHaveBeenCalled();
    expect(voidedIds()).toEqual([]);
  });
});
