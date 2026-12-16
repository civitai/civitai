import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import type * as FliptClient from '~/server/flipt/client';
import { MAX_UNSCORED_ATTEMPTS } from '~/server/services/crucible-theme-review-config';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

// Flipt and the notifications service are network services.
const isFlipt = vi.fn();
const readFliptBoolean = vi.fn();
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  isFlipt,
  readFliptBoolean,
}));
// setup.ts stands in a stub client for every file; answer its createNotification here.
const { notifications } = await import('~/server/notifications/client');
const createNotification = vi.mocked(notifications.createNotification);

const {
  getFlaggedEntries,
  getReviewQueueRemovals,
  handBackUnreviewedFlags,
  PROMPT_ECHO_WITHHELD,
  reviewFlaggedEntry,
  setEntryFlag,
} = await import('~/server/services/crucible-check-review');
const { writeVerdict } = await import('~/server/services/crucible-starting-image-review');
const { startingImagePassedSql } = await import('~/server/services/crucible-entry-accepted');
const { writeModeratorBlock } = await import('~/server/services/image.service');
const { withdrawCrucibleEntry } = await import('~/server/services/crucible.service');
const { getFlaggedCrucibleEntriesHandler } = await import(
  '~/server/controllers/crucible.controller'
);
const { calledHybridNodes } = await import('~/__tests__/mocks/hybrid');
const { buzzService } = await import('~/server/services/buzz-client');
const refundMultiTransaction = vi.spyOn(buzzService, 'refundMultiTransaction');

const PG = 1;
const R = 4;
const OWNER = 5; // a creator, not a moderator
const OTHER_OWNER = 6;
const MODERATOR = 3;
const AT = '2026-12-08T00:00:00.000Z';
const REFUNDED = {
  refundedTransactions: [
    {
      originalTransactionId: 'leg',
      refundTransactionId: 'refund-leg',
      accountType: 'user',
      amount: 50,
      originalExternalTransactionId: 'crucible-entry-7-43-x-User',
    },
  ],
  totalRefunded: 50,
  externalTransactionIdPrefix: 'crucible-entry-7-43-x',
};

const SCHEMA = `
  CREATE TYPE "ImageIngestionStatus" AS ENUM ('Pending', 'Scanned', 'Error', 'Blocked', 'NotFound', 'PendingManualAssignment', 'Rescan');
  CREATE TYPE "CrucibleStatus" AS ENUM ('Pending', 'Active', 'Completed', 'Cancelled');
  CREATE TYPE "CrucibleIngestionStatus" AS ENUM ('Pending', 'Scanned', 'Blocked', 'Error');
  CREATE TYPE "MediaType" AS ENUM ('image', 'video', 'audio');
  CREATE TABLE "User" (id int PRIMARY KEY, username text);
  CREATE TABLE "Post" (id int PRIMARY KEY, "userId" int NOT NULL DEFAULT 1, "publishedAt" timestamp(3), metadata jsonb);
  CREATE TABLE "Image" (
    id int PRIMARY KEY, "userId" int NOT NULL DEFAULT 1, url text NOT NULL DEFAULT 'u',
    type "MediaType" NOT NULL DEFAULT 'image', width int, height int, "postId" int,
    "nsfwLevel" int NOT NULL, ingestion "ImageIngestionStatus" NOT NULL DEFAULT 'Scanned',
    "needsReview" text, "tosViolation" boolean NOT NULL DEFAULT false, "blockedFor" text,
    minor boolean NOT NULL DEFAULT false, "acceptableMinor" boolean NOT NULL DEFAULT false,
    poi boolean NOT NULL DEFAULT false, "modelRestricted" boolean NOT NULL DEFAULT false,
    "pHash" bigint, metadata jsonb DEFAULT '{}', "updatedAt" timestamp(3)
  );
  CREATE TABLE "CsamQueueSetAside" ("imageId" int, outcome text);
  CREATE TABLE "Report" (id SERIAL PRIMARY KEY, "userId" int, reason text, status text, details jsonb);
  CREATE TABLE "ImageReport" ("reportId" int, "imageId" int);
  CREATE TABLE "ModActivity" (
    id SERIAL PRIMARY KEY, "userId" int, "entityType" text, activity text, "entityId" int, details jsonb
  );
  CREATE TABLE "Crucible" (
    id int PRIMARY KEY, "userId" int NOT NULL, name text NOT NULL DEFAULT 'c',
    "nsfwLevel" int NOT NULL DEFAULT 7, status "CrucibleStatus" NOT NULL DEFAULT 'Active',
    "endAt" timestamp(3), "startingImageMode" text, "entryFee" int NOT NULL DEFAULT 0,
    "prizePool" int NOT NULL DEFAULT 0, ingestion "CrucibleIngestionStatus" NOT NULL DEFAULT 'Scanned',
    "textNsfw" boolean NOT NULL DEFAULT false, "ownerRemovalCount" int NOT NULL DEFAULT 0,
    "takenDownAt" timestamp(3)
  );
  CREATE TABLE "CrucibleEntry" (
    id int PRIMARY KEY, "crucibleId" int NOT NULL REFERENCES "Crucible"(id), "userId" int NOT NULL,
    "imageId" int, "buzzTransactionId" text, "referenceVerdict" text,
    "referenceAttempts" int NOT NULL DEFAULT 0, "referenceDetail" jsonb, "referenceCheckedAt" timestamp(3),
    score int NOT NULL DEFAULT 1500, "voteCount" int NOT NULL DEFAULT 0, position int,
    "createdAt" timestamp(3) NOT NULL DEFAULT now()
  );
  CREATE TABLE "CrucibleEntryRemoval" (
    id SERIAL PRIMARY KEY, "crucibleId" int NOT NULL, "entryId" int NOT NULL, "entrantId" int NOT NULL,
    "removerId" int NOT NULL, role text NOT NULL, "checkFlagged" boolean NOT NULL DEFAULT false,
    "check" text, reason text, "refundedAmount" int NOT NULL DEFAULT 0,
    "createdAt" timestamp(3) NOT NULL DEFAULT now()
  );
`;

const startingFlag = (verdict: string, matchedImageId: number | null = null) => ({
  verdict,
  mode: 'flag',
  at: AT,
  judges: [{ verdict, reason: 'does not edit S1', matchedImageId }],
});
const themeFlag = {
  verdict: 'fail',
  mode: 'flag',
  at: AT,
  theme: 'Hats',
  score: 2,
  summary: 'no hat',
};

let h: Awaited<ReturnType<typeof startPglitePrisma>>;

async function seed() {
  await h.pg.exec(`
    TRUNCATE "Report", "ImageReport", "ModActivity", "CrucibleEntryRemoval", "CrucibleEntry", "Crucible", "Image", "Post", "User" CASCADE;
    INSERT INTO "User" (id, username) VALUES (5, 'owner'), (6, 'other'), (3, 'mod'), (42, 'a'), (43, 'b'), (44, 'c');
    INSERT INTO "Post" (id, "publishedAt") VALUES (1, now() - interval '1 day');
    INSERT INTO "Image" (id, url, "postId", "nsfwLevel", "needsReview") VALUES
      (101, 'pg-entry', 1, ${PG}, NULL), (102, 'r-entry', 1, ${R}, NULL),
      (103, 'held-entry', 1, ${PG}, 'poi'), (201, 'starting', NULL, ${PG}, NULL);
    INSERT INTO "Crucible" (id, "userId", "endAt", "ownerRemovalCount") VALUES
      (7, ${OWNER}, now() + interval '1 day', 10), (8, ${OTHER_OWNER}, now() + interval '1 day', 0);
  `);
  const entry = (
    id: number,
    crucibleId: number,
    userId: number,
    imageId: number,
    verdict: string | null,
    attempts: number,
    detail: object | null
  ) => h.prisma.$executeRaw`
    INSERT INTO "CrucibleEntry" (id, "crucibleId", "userId", "imageId", "referenceVerdict", "referenceAttempts", "referenceDetail")
    VALUES (${id}, ${crucibleId}, ${userId}, ${imageId}, ${verdict}, ${attempts},
      ${detail ? JSON.stringify(detail) : null}::jsonb)`;
  await entry(11, 7, 42, 101, 'fail', 1, { reason: 'x', flag: startingFlag('fail', 201) });
  await entry(12, 7, 43, 102, 'disputed', 1, { flag: startingFlag('disputed') });
  await entry(13, 7, 44, 103, 'fail', 1, { flag: startingFlag('fail') });
  await entry(14, 7, 42, 101, 'unscored', 1, { reason: 'retrying' });
  await entry(15, 8, 42, 101, 'fail', 1, { flag: startingFlag('fail') });
  // Stranded under enforce: out of tries with no verdict, flagged by both checks.
  await entry(16, 7, 44, 101, null, MAX_UNSCORED_ATTEMPTS, {
    flag: startingFlag('unscored'),
    themeFlag,
  });
  await h.pg.exec(`UPDATE "Crucible" SET "startingImageMode" = 'enforce' WHERE id = 7`);
}

beforeAll(async () => {
  h = await startPglitePrisma(SCHEMA);
  const wire = (target: Record<string, any>, source: Record<string, any>, names: string[]) => {
    for (const name of names)
      target[name].mockImplementation((...args: unknown[]) => source[name](...args));
  };
  for (const db of [dbMock.dbRead, dbMock.dbWrite]) {
    wire(db, h.prisma, ['$queryRaw', '$executeRaw', '$transaction']);
    wire(db.crucible, h.prisma.crucible, ['findMany', 'findUnique']);
    wire(db.crucibleEntry, h.prisma.crucibleEntry, ['findUnique']);
    wire(db.image, h.prisma.image, ['findMany']);
    wire(db.user, h.prisma.user, ['findMany']);
    wire(db.crucibleEntryRemoval, h.prisma.crucibleEntryRemoval, ['findMany']);
  }
});

afterAll(async () => {
  await h?.stop();
});

beforeEach(async () => {
  isFlipt.mockResolvedValue(true);
  readFliptBoolean.mockResolvedValue(true);
  createNotification.mockResolvedValue(undefined);
  refundMultiTransaction.mockReset();
  refundMultiTransaction.mockResolvedValue(REFUNDED as never);
  await seed();
});

const list = (userId: number, extra: Partial<Parameters<typeof getFlaggedEntries>[0]> = {}) =>
  getFlaggedEntries({
    limit: 50,
    browsingLevel: PG,
    userId,
    isModerator: false,
    isGreen: false,
    ...extra,
  });
const rowsOf = (items: { entryId: number; check: string }[]) =>
  items.map((item) => `${item.entryId}:${item.check}`);
const detailOf = async (id: number) =>
  (
    await h.prisma.$queryRaw<{ detail: any }[]>`
      SELECT "referenceDetail" AS detail FROM "CrucibleEntry" WHERE id = ${id}`
  )[0]?.detail;
const passed = async (id: number) =>
  (
    await h.prisma.$queryRaw<{ ok: boolean }[]>`
      SELECT COALESCE(${startingImagePassedSql}, false) AS ok
      FROM "CrucibleEntry" ce JOIN "Crucible" c ON c.id = ce."crucibleId" WHERE ce.id = ${id}`
  )[0].ok;

describe('getFlaggedEntries', () => {
  it("lists each open flag of the owner's own crucibles, and leaves out held and unflagged entries", async () => {
    const { items } = await list(OWNER);
    // 13's image is held for review; 14 has no flag (still retrying); 15 is another owner's.
    expect(rowsOf(items)).toEqual([
      '11:starting-image',
      '12:starting-image',
      '16:starting-image',
      '16:theme',
    ]);
    const first = items[0];
    expect(first.judges).toEqual([{ verdict: 'fail', reason: 'does not edit S1' }]);
    expect(first.startingImage).toMatchObject({ id: 201, url: 'starting', hidden: false });
  });

  it('returns an R entry hidden, with no URL, to an owner whose browsing level excludes R', async () => {
    const hidden = (await list(OWNER)).items.find((item) => item.entryId === 12)!;
    expect(hidden.image).toEqual({ id: 102, nsfwLevel: R, url: null, hidden: true });
    // Control: with R enabled the same owner gets the URL.
    const shown = (await list(OWNER, { browsingLevel: PG | R })).items.find(
      (item) => item.entryId === 12
    )!;
    expect(shown.image).toEqual({ id: 102, nsfwLevel: R, url: 'r-entry', hidden: false });
  });

  it('hides who entered from the owner while judging is blind, and shows a moderator', async () => {
    const owners = (await list(OWNER, { crucibleId: 7 })).items.find((i) => i.entryId === 11);
    expect(owners).toMatchObject({ entrantId: null, entrantUsername: null });
    const mods = (await list(MODERATOR, { crucibleId: 7, isModerator: true })).items.find(
      (i) => i.entryId === 11
    );
    expect(mods).toMatchObject({ entrantId: 42, entrantUsername: 'a' });
  });

  it('withholds from the owner a theme summary that names the entrant, and shows it to a moderator', async () => {
    await h.prisma.$executeRaw`UPDATE "User" SET username = 'wildcat' WHERE id = 44`;
    await h.prisma.$executeRaw`
      UPDATE "CrucibleEntry"
      SET "referenceDetail" = jsonb_set("referenceDetail", '{themeFlag,summary}', '"Wildcat drew no hat"')
      WHERE id = 16`;
    const summaryFor = async (userId: number, isModerator = false) =>
      (await list(userId, { crucibleId: 7, isModerator })).items.find(
        (i) => i.entryId === 16 && i.check === 'theme'
      )?.themeSummary;
    expect(await summaryFor(OWNER)).toBe(PROMPT_ECHO_WITHHELD);
    expect(await summaryFor(MODERATOR, true)).toBe('Wildcat drew no hat');
    // Control: a summary that only contains the name inside another word reaches the owner.
    await h.prisma.$executeRaw`
      UPDATE "CrucibleEntry"
      SET "referenceDetail" = jsonb_set("referenceDetail", '{themeFlag,summary}', '"wildcats, no hat"')
      WHERE id = 16`;
    expect(await summaryFor(OWNER)).toBe('wildcats, no hat');
  });

  it('lists nothing for a crucible whose queue is off', async () => {
    isFlipt.mockImplementation(async (_flag: string, entityId: string) => entityId !== '7');
    expect((await list(OWNER)).items).toEqual([]);
    // Every check is asked with the crucible id as the entity.
    expect(isFlipt).toHaveBeenCalledWith('crucible-check-review-queue', '7');
  });

  it("refuses anyone but the owner or a moderator, and every crucible's list to non-moderators", async () => {
    await expect(list(OTHER_OWNER, { crucibleId: 7 })).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
    await expect(list(OWNER, { scope: 'all' })).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    const all = await list(MODERATOR, { scope: 'all', isModerator: true });
    expect(rowsOf(all.items)).toContain('15:starting-image');
  });
});

describe('reviewFlaggedEntry', () => {
  const review = (
    entryId: number,
    decision: 'keep' | 'remove',
    userId = OWNER,
    check: 'starting-image' | 'theme' = 'starting-image',
    isModerator = false
  ) => reviewFlaggedEntry({ entryId, check, decision, userId, isModerator });

  it('refuses a non-owner, non-moderator', async () => {
    await expect(review(11, 'keep', OTHER_OWNER)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('refuses an entry no check flagged, for the owner and a moderator alike', async () => {
    await expect(review(14, 'remove')).rejects.toThrow("didn't flag this entry");
    await expect(review(14, 'remove', MODERATOR, 'starting-image', true)).rejects.toThrow(
      "didn't flag this entry"
    );
  });

  it('a second decision is refused', async () => {
    const results = await Promise.allSettled([review(11, 'keep'), review(11, 'keep')]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect((await detailOf(11)).flag.review).toMatchObject({ decision: 'keep', by: OWNER });
  });

  it('refuses to remove a flagged entry its entrant has withdrawn, so the forfeited fee stays in the pool', async () => {
    await h.prisma.$executeRaw`UPDATE "CrucibleEntry" SET "imageId" = NULL WHERE id = 12`;
    await expect(review(12, 'remove')).rejects.toThrow('withdrawn');
    expect((await detailOf(12)).flag.review).toBeUndefined();
    expect(await getReviewQueueRemovals(7)).toEqual([]);
  });

  it.each(['flag', 'themeFlag'])(
    'refuses a withdrawal while the queue is removing the entry (%s), and keeps its image',
    async (key) => {
      await h.prisma.$executeRaw`
      UPDATE "CrucibleEntry"
      SET "referenceDetail" = "referenceDetail" || jsonb_build_object(${key}::text, '{"review": {"decision": "remove", "state": "removing"}}'::jsonb)
      WHERE id = 12`;
      await expect(withdrawCrucibleEntry({ entryId: 12, userId: 43 })).rejects.toThrow(
        'Entry not found'
      );
      const [row] = await h.prisma.$queryRaw<{ imageId: number | null }[]>`
      SELECT "imageId" FROM "CrucibleEntry" WHERE id = 12`;
      expect(row.imageId).toBe(102);
    }
  );

  it('refuses a withdrawal that read the entry before a concurrent withdrawal detached its image', async () => {
    dbMock.dbWrite.crucibleEntry.findUnique.mockResolvedValueOnce({
      crucibleId: 7,
      userId: 43,
      imageId: 102,
    } as never);
    await h.prisma.$executeRaw`UPDATE "CrucibleEntry" SET "imageId" = NULL WHERE id = 12`;
    await expect(withdrawCrucibleEntry({ entryId: 12, userId: 43 })).rejects.toThrow(
      'Entry not found'
    );
  });

  describe('a Remove that fails part-way, on an entry with a fee', () => {
    const setEnd = (interval: string) =>
      h.pg.exec(`UPDATE "Crucible" SET "endAt" = now() + interval '${interval}' WHERE id = 7`);
    const poolOf7 = async () =>
      (
        await h.prisma.$queryRaw<{ prizePool: number }[]>`
        SELECT "prizePool" FROM "Crucible" WHERE id = 7`
      )[0].prizePool;

    beforeEach(async () => {
      await h.pg.exec(`
        UPDATE "Crucible" SET "entryFee" = 50, "prizePool" = 100 WHERE id = 7;
        UPDATE "CrucibleEntry" SET "buzzTransactionId" = 'crucible-entry-7-43-x' WHERE id = 12;
      `);
    });

    it('keeps a Remove that failed after its refund claimed, so neither a Keep nor a withdrawal leaves the refunded fee in the pool', async () => {
      // The crucible ends while the fee is being refunded, so the removal fails after paying it.
      refundMultiTransaction.mockImplementationOnce(async () => {
        await setEnd('-1 minute');
        return REFUNDED as never;
      });
      await expect(review(12, 'remove')).rejects.toThrow();
      await setEnd('1 day');

      expect(refundMultiTransaction).toHaveBeenCalledTimes(1);
      expect((await detailOf(12)).flag.review).toMatchObject({
        decision: 'remove',
        state: 'removing',
      });
      await expect(review(12, 'keep')).rejects.toThrow('Already reviewed');
      await expect(withdrawCrucibleEntry({ entryId: 12, userId: 43 })).rejects.toThrow(
        'Entry not found'
      );
      await review(12, 'remove');
      expect(await poolOf7()).toBe(50);
      expect(await detailOf(12)).toBeUndefined();
    });

    it('finishes a refunded Remove after the entrant deletes the image, so the fee leaves the pool', async () => {
      refundMultiTransaction.mockImplementationOnce(async () => {
        await setEnd('-1 minute');
        return REFUNDED as never;
      });
      await expect(review(12, 'remove')).rejects.toThrow();
      await setEnd('1 day');
      await h.prisma.$executeRaw`UPDATE "CrucibleEntry" SET "imageId" = NULL WHERE id = 12`;

      await review(12, 'remove');
      expect(await poolOf7()).toBe(50);
      expect(await detailOf(12)).toBeUndefined();
      expect(await getReviewQueueRemovals(7)).toEqual([
        expect.objectContaining({ entryId: 12, refundedAmount: 50 }),
      ]);
    });

    it('keeps a Remove whose refund call failed, and a retry finishes it', async () => {
      refundMultiTransaction.mockRejectedValueOnce(new Error('ledger down'));
      await expect(review(12, 'remove')).rejects.toThrow('will finish');

      expect((await detailOf(12)).flag.review).toMatchObject({ state: 'removing' });
      await expect(review(12, 'keep')).rejects.toThrow('Already reviewed');
      await review(12, 'remove');
      expect(await poolOf7()).toBe(50);
      expect(await detailOf(12)).toBeUndefined();
    });

    it('keeps the claim of a resumed Remove that fails again before its refund', async () => {
      await h.prisma.$executeRaw`
        UPDATE "CrucibleEntry"
        SET "referenceDetail" = jsonb_set("referenceDetail", '{flag,review}', ${JSON.stringify({
          decision: 'remove',
          state: 'removing',
          by: OWNER,
          role: 'owner',
          reason: 'Off-topic',
          at: new Date(),
        })}::jsonb)
        WHERE id = 12`;
      await setEnd('-1 minute');
      await expect(review(12, 'remove')).rejects.toThrow();
      await setEnd('1 day');

      expect(refundMultiTransaction).not.toHaveBeenCalled();
      expect((await detailOf(12)).flag.review).toMatchObject({ state: 'removing' });
    });

    it('puts a Remove that failed before its refund back in the queue', async () => {
      await setEnd('-1 minute');
      await expect(review(12, 'remove')).rejects.toThrow();
      await setEnd('1 day');

      expect(refundMultiTransaction).not.toHaveBeenCalled();
      expect((await detailOf(12)).flag.review).toBeUndefined();
      await review(12, 'keep');
      expect((await detailOf(12)).flag.review).toMatchObject({ decision: 'keep' });
      expect(await poolOf7()).toBe(100);
    });
  });

  it("refuses a moderator's decision on their own flagged entry", async () => {
    await h.prisma.$executeRaw`UPDATE "CrucibleEntry" SET "userId" = ${MODERATOR} WHERE id = 12`;
    await expect(review(12, 'keep', MODERATOR, 'starting-image', true)).rejects.toThrow(
      "can't review your own entry"
    );
    expect((await detailOf(12)).flag.review).toBeUndefined();
  });

  it('a theme Keep leaves a stranded enforce entry unaccepted and its other flag listed; a starting-image Keep accepts it', async () => {
    expect(await passed(16)).toBe(false);
    await review(16, 'keep', OWNER, 'theme');
    expect(await passed(16)).toBe(false);
    expect(rowsOf((await list(OWNER)).items)).toContain('16:starting-image');
    await review(16, 'keep');
    expect(await passed(16)).toBe(true);
  });

  it('an owner at the removal cap removes a flagged entry without using a slot, logged for moderators even with the queue off', async () => {
    await review(12, 'remove');
    const [crucible] = await h.prisma.$queryRaw<{ ownerRemovalCount: number }[]>`
      SELECT "ownerRemovalCount" FROM "Crucible" WHERE id = 7`;
    expect(crucible.ownerRemovalCount).toBe(10);
    expect(await detailOf(12)).toBeUndefined();
    // Moderators still read the log once the queue is turned off.
    isFlipt.mockResolvedValue(false);
    const { removals } = await getFlaggedCrucibleEntriesHandler({
      input: { crucibleId: 7, limit: 50 },
      ctx: { user: { id: MODERATOR, isModerator: true }, features: {} },
    } as never);
    expect(removals).toEqual([
      expect.objectContaining({
        entryId: 12,
        entrantId: 43,
        removerId: OWNER,
        role: 'owner',
        checkFlagged: true,
        check: 'starting-image',
        removerUsername: 'owner',
      }),
    ]);
    expect(createNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 43,
        type: 'crucible-entry-removed',
        details: expect.objectContaining({ removedBy: 'owner' }),
      })
    );
  });
});

// An owner's decision changes the entry only: not the image, nor a user's report on it. Owners may
// decide R+ starting-image fails (no longer moderators, as #11830 had it) only while this holds.
describe('an owner decision on a flagged R entry', () => {
  const ENTRY_TABLES = /^db(Read|Write)\.(crucible|crucibleEntry|crucibleEntryRemoval|user)\./;
  const moderationState = async () => ({
    image: await h.prisma.$queryRaw`SELECT * FROM "Image" WHERE id = 102`,
    reports: await h.prisma.$queryRaw`
      SELECT r.*, ir."imageId" FROM "Report" r LEFT JOIN "ImageReport" ir ON ir."reportId" = r.id
      ORDER BY r.id`,
    modActivity: await h.prisma.$queryRaw`SELECT * FROM "ModActivity" ORDER BY id`,
    // Prisma writes on any other model reach the db mock, not PGlite, so list them too.
    otherWrites: calledHybridNodes(['dbRead', 'dbWrite']).filter(
      (path) =>
        /\.(create|createMany|update|updateMany|upsert|delete|deleteMany)$/.test(path) &&
        !ENTRY_TABLES.test(path)
    ),
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    await h.pg.exec(`
      INSERT INTO "Report" (id, "userId", reason, status) VALUES (1, 44, 'TOSViolation', 'Pending');
      INSERT INTO "ImageReport" ("reportId", "imageId") VALUES (1, 102);
    `);
  });

  it.each(['keep', 'remove'] as const)(
    "%s leaves the image, and a user's pending report on it, as they were",
    async (decision) => {
      const before = await moderationState();
      await reviewFlaggedEntry({
        entryId: 12,
        check: 'starting-image',
        decision,
        userId: OWNER,
        isModerator: false,
      });
      expect(await moderationState()).toEqual(before);
    }
  );

  it("control: a moderator's image Remove changes what the owner's decision may not", async () => {
    const before = await moderationState();
    await writeModeratorBlock([102], undefined, { moderatorId: MODERATOR });
    // Its home-block eviction reads tables this schema leaves out, which drops the connection.
    await h.recover();
    expect(await moderationState()).not.toEqual(before);
  });
});

describe('flag writes', () => {
  it('flags an entry with no detail yet, and never replaces a flag already there', async () => {
    await h.pg.exec(`UPDATE "CrucibleEntry" SET "referenceDetail" = NULL WHERE id = 14`);
    await setEntryFlag(14, 'theme', themeFlag);
    expect(await detailOf(14)).toEqual({ themeFlag });
    await setEntryFlag(14, 'theme', { ...themeFlag, score: 9 });
    expect((await detailOf(14)).themeFlag.score).toBe(2);
  });

  it("a re-run's verdict replaces the detail but keeps both flags and their reviews", async () => {
    await reviewFlaggedEntry({
      entryId: 16,
      check: 'theme',
      decision: 'keep',
      userId: OWNER,
      isModerator: false,
    });
    const before = await detailOf(16);
    await writeVerdict(16, { verdict: 'pass', attempts: 1, detail: { reason: 'rescored' } });
    expect(await detailOf(16)).toEqual({
      reason: 'rescored',
      flag: before.flag,
      themeFlag: before.themeFlag,
    });
    expect(before.themeFlag.review).toMatchObject({ decision: 'keep' });
    await h.pg.exec(`UPDATE "CrucibleEntry" SET "referenceDetail" = NULL WHERE id = 14`);
    await writeVerdict(14, { verdict: 'pass', attempts: 1, detail: { reason: 'fresh' } });
    expect(await detailOf(14)).toEqual({ reason: 'fresh' });
  });
});

describe('handBackUnreviewedFlags', () => {
  const report = vi.fn();
  beforeEach(() => report.mockReset().mockResolvedValue(undefined));

  it('reports nothing while the flag cannot be read', async () => {
    readFliptBoolean.mockResolvedValue(null);
    expect(await handBackUnreviewedFlags('starting-image', report)).toBe(0);
    expect(report).not.toHaveBeenCalled();
    expect((await detailOf(11)).flag.review).toBeUndefined();
  });

  it('finishes a Remove abandoned over 15 minutes ago, even with its image since deleted, and leaves one still in progress', async () => {
    readFliptBoolean.mockResolvedValue(null);
    const removing = (at: Date) =>
      JSON.stringify({
        decision: 'remove',
        state: 'removing',
        by: OWNER,
        role: 'owner',
        reason: 'Off-topic',
        at,
      });
    await h.prisma.$executeRaw`
      UPDATE "CrucibleEntry" SET "referenceDetail" = jsonb_set("referenceDetail", '{flag,review}', ${removing(
        new Date(Date.now() - 60 * 60 * 1000)
      )}::jsonb), "imageId" = NULL WHERE id = 12`;
    await h.prisma.$executeRaw`
      UPDATE "CrucibleEntry" SET "referenceDetail" = jsonb_set("referenceDetail", '{flag,review}', ${removing(
        new Date()
      )}::jsonb) WHERE id = 11`;
    await handBackUnreviewedFlags('starting-image', report);
    expect(await detailOf(12)).toBeUndefined();
    expect(await getReviewQueueRemovals(7)).toEqual([
      expect.objectContaining({ entryId: 12, removerId: OWNER, role: 'owner', checkFlagged: true }),
    ]);
    expect((await detailOf(11)).flag.review).toMatchObject({ state: 'removing' });
  });

  it('reports the open flags of a crucible whose queue is off, once, and turning it back on does not list them', async () => {
    readFliptBoolean.mockImplementation(
      async (_flag: string, entityId: string) => entityId !== '7'
    );
    await handBackUnreviewedFlags('starting-image', report);
    expect(report.mock.calls.map(([row]) => row.entryId)).toEqual([11, 12, 13, 16]);
    expect((await detailOf(11)).flag.review).toMatchObject({ decision: 'reported' });
    expect((await detailOf(15)).flag.review).toBeUndefined();
    await handBackUnreviewedFlags('starting-image', report);
    expect(report).toHaveBeenCalledTimes(4);
    expect(rowsOf((await list(OWNER)).items)).toEqual(['16:theme']);
  });

  it('puts a flag back in the queue when its report fails', async () => {
    readFliptBoolean.mockResolvedValue(false);
    let calls = 0;
    const failing = async () => {
      calls++;
      throw new Error('reports down');
    };
    expect(await handBackUnreviewedFlags('starting-image', failing)).toBe(0);
    expect(calls).toBe(5);
    expect((await detailOf(11)).flag.review).toBeUndefined();
  });
});
