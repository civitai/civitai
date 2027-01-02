import { PGlite } from '@electric-sql/pglite';
import { Prisma } from '@prisma/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';

/** Which badges `endBuzzMembership({ removeBadges })` takes off: the real SQL against PGlite. */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const refreshUserCosmeticCacheForRemoved = vi.hoisted(() => vi.fn());
vi.mock('~/server/redis/caches', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  refreshUserCosmeticCacheForRemoved,
}));

const { endBuzzMembership } = await import('~/server/services/subscriptions.service');
const { usersSearchIndex } = await import('~/server/search-index/users.search-index');
const queueUpdate = vi.spyOn(usersSearchIndex, 'queueUpdate');

let db: PGlite;
const bridge = (kind: 'execute' | 'query') =>
  (async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const flat = Prisma.sql(strings, ...(values as never[]));
    const result = await db.query(flat.text, flat.values as unknown[]);
    return kind === 'execute' ? result.affectedRows ?? 0 : result.rows;
  }) as never;

const MEMBER = 1;
const OTHER_MEMBER = 2;
const MODERATOR = 5;
// A silver month bought on December 20th, ended on January 10th.
const PERIOD_START = '2026-12-20T10:00:00.000Z';
const NOW = new Date('2027-01-10T12:00:00Z');

const DEC_BRONZE = 121;
const DEC_SILVER = 122;
const JAN_BRONZE = 11;
const JAN_SILVER = 12;
const JAN_GOLD = 13;
const JAN_CARD_SILVER = 14;
const NAMEPLATE = 20;

beforeAll(async () => {
  db = new PGlite();
  const dec = `'2026-12-01', '2026-12-31 23:59:59'`;
  const jan = `'2027-01-01', '2027-01-31 23:59:59'`;
  await db.exec(`
    CREATE TABLE "Product" (id text PRIMARY KEY, provider text NOT NULL, metadata jsonb NOT NULL);
    CREATE TABLE "User" (id int PRIMARY KEY);
    CREATE TABLE "CustomerSubscriptionHistory" (
      "userId" int NOT NULL, "buzzType" text NOT NULL, "productId" text NOT NULL, status text NOT NULL,
      "startedAt" timestamp(3) NOT NULL, "currentPeriodEnd" timestamp(3) NOT NULL,
      "endedAt" timestamp(3), "closedAt" timestamp(3)
    );
    CREATE TABLE "Cosmetic" (
      id int PRIMARY KEY, name text NOT NULL, "productId" text, type text NOT NULL, source text NOT NULL,
      "availableStart" timestamp(3), "availableEnd" timestamp(3)
    );
    CREATE TABLE "UserCosmetic" (
      "userId" int NOT NULL, "cosmeticId" int NOT NULL, "obtainedAt" timestamp(3) NOT NULL,
      "claimKey" text NOT NULL DEFAULT 'claimed', "equippedAt" timestamp(3), "equippedToId" int,
      PRIMARY KEY ("userId", "cosmeticId", "claimKey")
    );
    CREATE TABLE "ModActivity" ("userId" int, "entityType" text, activity text, "entityId" int);
    INSERT INTO "Product" VALUES
      ('bronze', 'Civitai', '{"level": "1"}'), ('silver', 'Civitai', '{"level": "2"}'),
      ('gold', 'Civitai', '{"level": "3"}'), ('buzz-silver', 'Civitai', '{"level": "2"}'),
      ('card-silver', 'Stripe', '{"level": 2}');
    INSERT INTO "Cosmetic" VALUES
      (${DEC_BRONZE}, 'Dec Bronze', 'bronze', 'Badge', 'Membership', ${dec}),
      (${DEC_SILVER}, 'Dec Silver', 'silver', 'Badge', 'Membership', ${dec}),
      (${JAN_BRONZE}, 'Jan Bronze', 'bronze', 'Badge', 'Membership', ${jan}),
      (${JAN_SILVER}, 'Jan Silver', 'silver', 'Badge', 'Membership', ${jan}),
      (${JAN_GOLD}, 'Jan Gold', 'gold', 'Badge', 'Membership', ${jan}),
      (${JAN_CARD_SILVER}, 'Jan Card Silver', 'card-silver', 'Badge', 'Membership', ${jan}),
      (${NAMEPLATE}, 'Nameplate', 'bronze', 'NamePlate', 'Membership', NULL, NULL);
  `);
});

const give = (userId: number, obtainedAt: string, ...ids: number[]) =>
  db.exec(
    `INSERT INTO "UserCosmetic" ("userId", "cosmeticId", "obtainedAt") VALUES ${ids
      .map((id) => `(${userId}, ${id}, '${obtainedAt}')`)
      .join(', ')}`
  );
const held = async (userId = MEMBER) =>
  (
    await db.query<{ id: number }>(
      `SELECT "cosmeticId" id FROM "UserCosmetic" WHERE "userId" = ${userId} ORDER BY 1`
    )
  ).rows.map((r) => r.id);
const end = (removeBadges?: boolean) =>
  endBuzzMembership({ userId: MEMBER, moderatorId: MODERATOR, removeBadges });

beforeEach(async () => {
  vi.clearAllMocks();
  queueUpdate.mockResolvedValue(undefined);
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
  await db.exec(`
    TRUNCATE "CustomerSubscriptionHistory", "UserCosmetic", "ModActivity";
    INSERT INTO "CustomerSubscriptionHistory" VALUES
      (${MEMBER}, 'buzzPurchase', 'buzz-silver', 'active', '${PERIOD_START}', '2027-01-20T10:00:00Z');
  `);
  dbMock.dbWrite.$executeRaw.mockImplementation(bridge('execute'));
  dbMock.dbWrite.$queryRaw.mockImplementation(bridge('query'));
  dbMock.dbWrite.customerSubscription.findFirst.mockResolvedValue({
    id: 'buzz',
    status: 'active',
    productId: 'buzz-silver',
    currentPeriodStart: new Date(PERIOD_START),
    currentPeriodEnd: new Date('2027-01-20T10:00:00Z'),
  } as never);
});
afterEach(() => vi.useRealTimers());

describe('endBuzzMembership badges', () => {
  // Support's case: bought again on December 20th after an earlier month had earned December's badge.
  it('removes what the period delivered and keeps everything else', async () => {
    await give(MEMBER, '2026-12-01T01:00:00Z', DEC_BRONZE, DEC_SILVER);
    await give(MEMBER, '2027-01-01T01:00:00Z', JAN_BRONZE, JAN_SILVER);
    await give(MEMBER, '2027-01-02T01:00:00Z', JAN_GOLD, JAN_CARD_SILVER, NAMEPLATE);
    await give(OTHER_MEMBER, '2027-01-01T01:00:00Z', JAN_BRONZE, JAN_SILVER);

    const result = await end(true);

    expect(await held()).toEqual([JAN_GOLD, JAN_CARD_SILVER, NAMEPLATE, DEC_BRONZE, DEC_SILVER]);
    expect(await held(OTHER_MEMBER)).toEqual([JAN_BRONZE, JAN_SILVER]);
    expect(result.removedBadges).toHaveLength(2);
    expect(result.removedBadges).toEqual(
      expect.arrayContaining([
        { id: JAN_BRONZE, name: 'Jan Bronze' },
        { id: JAN_SILVER, name: 'Jan Silver' },
      ])
    );
    const activity = await db.query<{ activity: string }>(`SELECT activity FROM "ModActivity"`);
    expect(activity.rows.map((r) => r.activity).sort()).toEqual([
      'endBuzzMembership:buzz-silver',
      `removeCosmetic:${JAN_BRONZE}`,
      `removeCosmetic:${JAN_SILVER}`,
    ]);
  });

  it("removes the badge given at purchase, also when the database's clock runs behind", async () => {
    await give(MEMBER, '2026-12-20T09:59:59.999Z', DEC_BRONZE);
    await give(MEMBER, '2026-12-20T10:00:00.050Z', DEC_SILVER);
    await end(true);
    expect(await held()).toEqual([]);
  });

  it('keeps a badge a code membership also earned, up to its own tier', async () => {
    await db.exec(`INSERT INTO "CustomerSubscriptionHistory" VALUES
      (${MEMBER}, 'yellow', 'bronze', 'active', '2026-12-28', '2027-01-28')`);
    await give(MEMBER, '2027-01-01T01:00:00Z', JAN_BRONZE, JAN_SILVER);
    await end(true);
    expect(await held()).toEqual([JAN_BRONZE]);
  });

  it('does not keep a badge for a code membership that stopped before its month', async () => {
    await db.exec(`INSERT INTO "CustomerSubscriptionHistory" VALUES
      (${MEMBER}, 'yellow', 'silver', 'canceled', '2026-12-05', '2027-01-05', '2026-12-19')`);
    await give(MEMBER, '2027-01-01T01:00:00Z', JAN_SILVER);
    await end(true);
    expect(await held()).toEqual([]);
  });

  it('keeps badges a reactivated referral earned, whatever end date its earlier run left', async () => {
    await db.exec(`INSERT INTO "CustomerSubscriptionHistory" VALUES
      (${MEMBER}, 'referral', 'silver', 'active', '2026-12-22', '2027-01-21', '2026-11-15')`);
    await give(MEMBER, '2026-12-22T01:00:00Z', DEC_SILVER);
    await give(MEMBER, '2027-01-01T01:00:00Z', JAN_SILVER);
    await end(true);
    expect(await held()).toEqual([JAN_SILVER, DEC_SILVER]);
  });

  it("keeps badges from a referral's earlier, higher tier", async () => {
    await db.exec(`INSERT INTO "CustomerSubscriptionHistory" VALUES
      (${MEMBER}, 'referral', 'gold', 'canceled', '2026-12-24', '2027-01-07', '2026-11-15', '2027-01-07'),
      (${MEMBER}, 'referral', 'bronze', 'active', '2027-01-07', '2027-02-07', '2026-11-15', NULL)`);
    await give(MEMBER, '2026-12-24T01:00:00Z', DEC_BRONZE);
    await give(MEMBER, '2027-01-01T01:00:00Z', JAN_SILVER);
    await end(true);
    expect(await held()).toEqual([JAN_SILVER, DEC_BRONZE]);
  });

  // The earlier month's own badges are told apart by when they were obtained.
  it('does not keep a badge for an earlier Buzz month', async () => {
    await db.exec(`INSERT INTO "CustomerSubscriptionHistory" VALUES
      (${MEMBER}, 'buzzPurchase', 'buzz-silver', 'canceled', '2026-12-02', '2027-01-02', '2026-12-19', '2026-12-20')`);
    await give(MEMBER, PERIOD_START, DEC_SILVER);
    await end(true);
    expect(await held()).toEqual([]);
  });

  // Ending a membership is not always a refund: never make removal the default.
  it('leaves badges alone unless asked', async () => {
    await give(MEMBER, '2027-01-01T01:00:00Z', JAN_BRONZE, JAN_SILVER);
    const result = await end();
    expect(await held()).toEqual([JAN_BRONZE, JAN_SILVER]);
    expect(result).not.toHaveProperty('removedBadges');
  });

  it('refreshes what the site shows when a removed badge was worn', async () => {
    await give(MEMBER, '2027-01-01T01:00:00Z', JAN_SILVER);
    await db.exec(`UPDATE "UserCosmetic" SET "equippedAt" = '2027-01-02'`);
    await end(true);
    expect(refreshUserCosmeticCacheForRemoved).toHaveBeenCalledWith([
      expect.objectContaining({ userId: MEMBER }),
    ]);
    expect(queueUpdate).toHaveBeenCalledWith([expect.objectContaining({ id: MEMBER })]);
  });
});
