import type * as Buzz from '@civitai/buzz';
import type { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'fs';
import path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { pgliteKysely } from '~/__tests__/pglite-kysely';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import { testerFlag } from '~/test-utils/testerFlagFake';

/**
 * Private trees against the real EventTree migrations (plan acceptance checks 1-5): who may hang,
 * what a plant charges and refunds, and that the line never sees a private tree. The Buzz ledger is
 * faked at the client, the process boundary; everything in this repo runs for real.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

vi.mock('~/server/flipt/tester-segment', async () => {
  return (await import('~/test-utils/testerFlagFake')).testerFlagModule;
});
const holder = vi.hoisted(() => ({ pg: null as unknown as PGlite }));
vi.mock('~/server/db/kyselyDb', () => {
  const db = pgliteKysely(() => holder.pg);
  return { kyselyRead: db, kyselyWrite: db };
});
const { ledger } = vi.hoisted(() => {
  type Tx = { transactionId: string; externalTransactionId: string; from: number; amount: number };
  const txs = new Map<string, Tx>();
  const ledger = {
    txs,
    /** Runs inside a charge, after the legs are written: the moment a claim can lose its tree. */
    afterCharge: null as null | (() => Promise<unknown>),
    /** Runs on a held-legs lookup: before a free plant claims its tree. */
    onList: null as null | (() => Promise<unknown>),
    /** The next held-legs lookup sees nothing: the read lagging a committed charge. */
    lagOnce: false,
    charges: 0,
    refunds: 0,
    /** The colours the last new charge was allowed to spend. */
    chargedFrom: null as unknown,
    reset() {
      txs.clear();
      ledger.chargedFrom = null;
      ledger.afterCharge = null;
      ledger.onList = null;
      ledger.lagOnce = false;
      ledger.charges = 0;
      ledger.refunds = 0;
    },
  };
  return { ledger };
});
vi.mock('@civitai/buzz', async (importOriginal) => {
  const { BuzzApiError } = await importOriginal<typeof Buzz>();
  const legs = (prefix: string) =>
    [...ledger.txs.values()].filter((t) => t.externalTransactionId.startsWith(prefix));
  return {
    ...(await importOriginal<object>()),
    createBuzzClient: () => ({
      async createMultiTransaction(input: {
        amount: number;
        fromAccountId: number;
        fromAccountTypes?: unknown[];
        externalTransactionIdPrefix: string;
      }) {
        const held = legs(input.externalTransactionIdPrefix);
        if (held.length)
          return {
            transactionIds: held.map((t) => ({ ...leg(t), duplicate: true })),
            totalAmount: input.amount,
            transactionCount: held.length,
          };
        ledger.charges++;
        ledger.chargedFrom = input.fromAccountTypes;
        // Split over two colours, as a player short of one pays: blue first, the rest yellow. A
        // charge allowed one colour is one leg of it.
        const blue = Math.floor(input.amount / 4);
        const only = input.fromAccountTypes?.length === 1;
        const made = (
          only
            ? [['yellow', input.amount]]
            : [
                ['blue', blue],
                ['yellow', input.amount - blue],
              ]
        ).map(([colour, amount]) => {
          const tx = {
            transactionId: `tx-${ledger.txs.size + 1}`,
            externalTransactionId: `${input.externalTransactionIdPrefix}:${colour}`,
            from: input.fromAccountId,
            amount: amount as number,
          };
          ledger.txs.set(tx.externalTransactionId, tx);
          return tx;
        });
        await ledger.afterCharge?.();
        return { transactionIds: made.map(leg), totalAmount: input.amount, transactionCount: 2 };
      },
      async listMultiTransactions({
        externalTransactionIdPrefix,
      }: {
        externalTransactionIdPrefix: string;
      }) {
        await ledger.onList?.();
        if (ledger.lagOnce) return (ledger.lagOnce = false), [];
        return legs(externalTransactionIdPrefix).map((t) => ({
          ...leg(t),
          externalTransactionId: t.externalTransactionId,
        }));
      },
      async getTransactionByExternalId(id: string) {
        const t = ledger.txs.get(id);
        if (!t) return null;
        return {
          date: new Date().toISOString(),
          type: 'Purchase',
          fromAccountId: t.from,
          toAccountId: 0,
          fromAccountType: 'User',
          toAccountType: 'User',
          amount: t.amount,
          externalTransactionId: t.externalTransactionId,
        };
      },
      // All or nothing, as the ledger: a 409 when any leg is already refunded.
      async refundMultiTransaction({
        externalTransactionIdPrefix,
      }: {
        externalTransactionIdPrefix: string;
      }) {
        const held = legs(externalTransactionIdPrefix);
        if (held.some((t) => ledger.txs.has(`refund-${t.transactionId}`)))
          throw new BuzzApiError(409, 'Conflict');
        const refunded = held.map((t) => {
          refundLeg(t);
          return {
            originalTransactionId: t.transactionId,
            refundTransactionId: `refund-${t.transactionId}`,
            accountType: 'User',
            amount: t.amount,
            originalExternalTransactionId: t.externalTransactionId,
          };
        });
        return {
          refundedTransactions: refunded,
          totalRefunded: refunded.reduce((sum, r) => sum + r.amount, 0),
          externalTransactionIdPrefix,
        };
      },
      async refundTransaction(transactionId: string) {
        const t = [...ledger.txs.values()].find((x) => x.transactionId === transactionId);
        if (!t || ledger.txs.has(`refund-${transactionId}`))
          throw new BuzzApiError(409, 'Conflict');
        refundLeg(t);
        return { transactionId: `refund-${transactionId}` };
      },
    }),
  };
  function refundLeg(t: { transactionId: string; amount: number }) {
    ledger.refunds++;
    ledger.txs.set(`refund-${t.transactionId}`, {
      transactionId: `tx-${ledger.txs.size + 1}`,
      externalTransactionId: `refund-${t.transactionId}`,
      from: 0,
      amount: t.amount,
    });
  }
  function leg(t: { transactionId: string; externalTransactionId: string; amount: number }) {
    const accountType = t.externalTransactionId.endsWith(':blue') ? 'Generation' : 'User';
    return { transactionId: t.transactionId, accountType, amount: t.amount };
  }
});

const { placeOrnament } = await import('~/server/events/tree-farm/tree-farm.service');
const { shipDueTrees } = await import('~/server/events/tree-farm/line.service');
const { treesShippedSql } = await import('~/server/events/tree-farm/boards.service');
const {
  PRIVATE_PLANT_RESERVE,
  PRIVATE_TREE_MEMBER_CAP,
  freePlantKey,
  getPrivateTreePrice,
  isPrivateFarmFullToday,
  joinPrivateTree,
  plantPrivateTree,
  refundPrivatePlants,
} = await import('~/server/events/tree-farm/private-tree.service');
const { getMyPrivateTrees, getPrivateTree, getProfileTree } = await import(
  '~/server/events/tree-farm/private-tree.read'
);
const {
  PRIVATE_PLANTS_PER_DAY,
  PRIVATE_PLANTS_PER_DAY_KEY,
  PRIVATE_PLANTS_PER_DAY_MAX,
  __clearTuningMemosForTests,
  setTreeFarmTuning,
} = await import('~/server/events/tree-farm/tuning');
const { constants } = await import('~/server/common/constants');
const { skyBandAt } = await import('~/shared/utils/north-pole-time');
const {
  PRIVATE_TREE_PRICE,
  TREE_CAPACITY,
  TREE_FARM_2026_ENDS_AT,
  TREE_FARM_2026_EVENT: EVENT,
} = await import('~/shared/constants/treefarm2026.constants');

const MIGRATIONS = path.resolve(
  __dirname,
  '../../../../../packages/civitai-db-schema/prisma/migrations'
);
const migration = (name: string) =>
  readFileSync(path.join(MIGRATIONS, name, 'migration.sql'), 'utf8');

// The parts of the real schema the hang, plant and ship paths touch.
const PREREQUISITES = `
  CREATE TYPE "CosmeticType" AS ENUM ('Sticker');
  CREATE TYPE "CollectionItemStatus" AS ENUM ('ACCEPTED', 'REVIEW', 'REJECTED');
  CREATE TABLE "Post" (id INTEGER PRIMARY KEY, "userId" INTEGER NOT NULL, "publishedAt" TIMESTAMP(3),
    availability TEXT NOT NULL DEFAULT 'Public');
  CREATE TABLE "CollectionItem" (
    id SERIAL PRIMARY KEY, "collectionId" INTEGER NOT NULL, "imageId" INTEGER,
    "addedById" INTEGER, status "CollectionItemStatus" NOT NULL
  );
  CREATE TABLE "User" (
    id INTEGER PRIMARY KEY, "bannedAt" TIMESTAMP(3), "deletedAt" TIMESTAMP(3),
    flags INTEGER NOT NULL DEFAULT 0, meta JSONB NOT NULL DEFAULT '{}', muted BOOLEAN DEFAULT false,
    settings JSONB NOT NULL DEFAULT '{}'
  );
  CREATE TABLE "Cosmetic" (
    id INTEGER PRIMARY KEY, "createdById" INTEGER, data JSONB, flags INTEGER NOT NULL DEFAULT 0,
    type "CosmeticType" NOT NULL, name TEXT
  );
  CREATE TABLE "UserCosmetic" (
    "userId" INTEGER NOT NULL, "cosmeticId" INTEGER NOT NULL, "claimKey" TEXT, data JSONB,
    "obtainedAt" TIMESTAMP(3) NOT NULL DEFAULT now()
  );
  CREATE TYPE "ImageIngestionStatus" AS ENUM ('Pending', 'Scanned', 'Blocked');
  CREATE TABLE "Image" (
    id INTEGER PRIMARY KEY, "userId" INTEGER NOT NULL, url TEXT, width INTEGER, height INTEGER,
    type TEXT NOT NULL DEFAULT 'image', "nsfwLevel" INTEGER NOT NULL DEFAULT 1,
    ingestion "ImageIngestionStatus" NOT NULL DEFAULT 'Scanned',
    "tosViolation" BOOLEAN NOT NULL DEFAULT false, minor BOOLEAN NOT NULL DEFAULT false,
    poi BOOLEAN NOT NULL DEFAULT false, "needsReview" TEXT,
    "acceptableMinor" BOOLEAN NOT NULL DEFAULT false,
    "modelRestricted" BOOLEAN NOT NULL DEFAULT false
  );
  CREATE TABLE "UserEngagement" ("userId" INTEGER NOT NULL, "targetUserId" INTEGER NOT NULL, type TEXT NOT NULL);
  CREATE TABLE "PlacementSuspension" (
    "userId" INTEGER PRIMARY KEY, reason TEXT, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT now(),
    "createdById" INTEGER
  );
  CREATE TABLE "Placement" (
    id SERIAL PRIMARY KEY, surface TEXT NOT NULL, "targetType" TEXT NOT NULL,
    "targetId" INTEGER NOT NULL, "ownerId" INTEGER NOT NULL, "placerId" INTEGER NOT NULL,
    data JSONB NOT NULL DEFAULT '{}', status TEXT NOT NULL, amount INTEGER NOT NULL,
    free BOOLEAN NOT NULL DEFAULT false, "sellerId" INTEGER, track JSONB, "removedBy" TEXT,
    "spendType" TEXT, "feeWaived" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT now(), "expiresAt" TIMESTAMP(3),
    "resolvedAt" TIMESTAMP(3), "resolvedById" INTEGER, "takenDownAt" TIMESTAMP(3),
    "takenDownById" INTEGER, "metricCountedAt" TIMESTAMP(3), "metricClaimedAt" TIMESTAMP(3),
    "metricAttempts" INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE "KeyValue" (key text PRIMARY KEY, value jsonb NOT NULL);
  CREATE TABLE "UserProfile" ("userId" INTEGER PRIMARY KEY, "profileSectionsSettings" JSONB NOT NULL DEFAULT '[]');
`;

const OFFICIAL = constants.system.officialUserId;
const SPONSOR = 1;
const FRIEND = 2;
const STRANGER = 3;
const ORNAMENT = 501;
const pose = { x: 0.5, y: 0.5, scale: 0.1, rotation: 0 };

// Plant, hang and join refuse once the wall clock passes ENDS_AT, so each test runs pinned inside
// the event; without it every run after ENDS_AT (and the +14d clock-shift run from mid-December)
// goes red.
const DURING_EVENT = new Date('2026-12-20T12:00:00Z');

let h: Awaited<ReturnType<typeof startPglitePrisma>>;
beforeAll(async () => {
  h = await startPglitePrisma(PREREQUISITES);
  holder.pg = h.pg;
  for (const name of [
    '20271231181500_event_tree',
    '20280109130000_event_tree_slot_ceiling',
    '20280115130000_event_tree_private',
  ])
    await h.pg.exec(migration(name));
  await h.pg.exec(`
    INSERT INTO "User" (id) VALUES (${SPONSOR}), (${FRIEND}), (${STRANGER});
    INSERT INTO "Cosmetic" (id, data, type)
      VALUES (${ORNAMENT}, '{"event": "${EVENT}", "ornament": true}', 'Sticker');
    INSERT INTO "UserCosmetic" ("userId", "cosmeticId")
      VALUES (${SPONSOR}, ${ORNAMENT}), (${FRIEND}, ${ORNAMENT}), (${STRANGER}, ${ORNAMENT});
  `);
});
afterAll(async () => {
  vi.useRealTimers();
  await h?.stop();
});

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(DURING_EVENT);
  testerFlag.reset({ public: true });
  const w = dbMock.dbWrite;
  // dbRead too: placeOrnament refreshes the ready count from the replica after a hang.
  for (const db of [dbMock.dbRead, w])
    for (const m of ['$queryRaw', '$executeRaw', '$executeRawUnsafe'] as const)
      db[m].mockImplementation(((...args: never[]) =>
        (h.prisma[m] as (...a: never[]) => unknown)(...args)) as never);
  w.$transaction.mockImplementation(((fn: never, opts: never) =>
    h.prisma.$transaction(fn, opts)) as never);
  w.image.findFirst.mockImplementation(((a: never) => h.prisma.image.findFirst(a)) as never);
  w.placementSuspension.findUnique.mockImplementation(((a: never) =>
    h.prisma.placementSuspension.findUnique(a)) as never);
  w.keyValue.findUnique.mockImplementation(((a: never) =>
    h.prisma.keyValue.findUnique(a)) as never);
  ledger.reset();
  __clearTuningMemosForTests();
  await h.pg.exec(
    `TRUNCATE "EventTree", "EventTreeMember", "Placement", "Image", "Post", "CollectionItem", "KeyValue",
       "UserProfile"
     RESTART IDENTITY CASCADE`
  );
});

const rows = async <T>(q: string) => (await h.pg.query<T>(q)).rows;

/** A tree with its OFFICIAL image and draft post, holding `ornaments` hung by other players. */
async function tree(
  fields: Record<string, string | number | null>,
  { ornaments = 0, imageId = 1000 }: { ornaments?: number; imageId?: number } = {}
) {
  await h.pg.exec(`
    INSERT INTO "Image" (id, "userId") VALUES (${imageId}, ${OFFICIAL});
    INSERT INTO "Post" (id, "userId") VALUES (${imageId}, ${OFFICIAL});
  `);
  const cols = { event: EVENT, recipe: 'test', imageId, postId: imageId, ...fields };
  const [{ id }] = await rows<{ id: number }>(
    `INSERT INTO "EventTree" (${Object.keys(cols)
      .map((c) => `"${c}"`)
      .join(', ')})
     VALUES (${Object.values(cols)
       .map((v) => (v === null ? 'NULL' : typeof v === 'number' ? v : `'${v}'`))
       .join(', ')})
     RETURNING id`
  );
  for (let i = 0; i < ornaments; i++)
    await h.pg.exec(
      `INSERT INTO "Placement" (surface, "targetType", "targetId", "ownerId", "placerId", status, amount, free)
       VALUES ('sticker', 'image', ${imageId}, 0, ${9000 + i}, 'approved', 0, true)`
    );
  return { id, imageId };
}

const status = async (id: number) =>
  (await rows<{ status: string }>(`SELECT status FROM "EventTree" WHERE id = ${id}`))[0].status;

const privateTree = (status: string, opts?: Parameters<typeof tree>[1]) =>
  tree(
    { kind: 'private', status, sponsorId: SPONSOR, inviteCode: `CODE${opts?.imageId ?? 1000}` },
    opts
  );

const hang = (placerId: number, imageId: number, profileTreeOn = true) =>
  placeOrnament({
    placerId,
    imageId,
    data: { ...pose, cosmeticId: ORNAMENT },
    hasTrack: false,
    profileTreeOn,
  });

async function readyTrees(n: number) {
  await h.pg.query(
    `INSERT INTO "EventTree" (event, status, recipe, band, "readyAt")
     SELECT $1, 'ready', 'test', $2, now() - make_interval(secs => g) FROM generate_series(1, $3::int) g`,
    [EVENT, skyBandAt(), n]
  );
}

describe('hanging on a private tree (check 1)', () => {
  it('lets a member hang and refuses a player who only has the image id', async () => {
    const { id, imageId } = await privateTree('private_open');
    await h.pg.exec(
      `INSERT INTO "EventTreeMember" ("treeId", "userId") VALUES (${id}, ${SPONSOR}), (${id}, ${FRIEND})`
    );

    await expect(hang(FRIEND, imageId)).resolves.toMatchObject({ status: 'approved' });
    await expect(hang(STRANGER, imageId)).rejects.toThrow(
      'Only friends invited to this tree can hang on it'
    );
    await h.recover();
    expect(await rows(`SELECT "placerId" FROM "Placement" WHERE "targetId" = ${imageId}`)).toEqual([
      { placerId: FRIEND },
    ]);
  });

  // hq:tree_farm_notes_55j4: cutting this note by UTF-16 unit kept half the emoji, and the
  // jsonb write refused it, so the hang failed.
  it('saves a note that reaches the 300 limit on an emoji', async () => {
    const { id, imageId } = await privateTree('private_open');
    await h.pg.exec(`INSERT INTO "EventTreeMember" ("treeId", "userId") VALUES (${id}, ${FRIEND})`);
    const note = 'a'.repeat(299) + '\u{1F384}';

    await expect(
      placeOrnament({
        placerId: FRIEND,
        imageId,
        data: { ...pose, cosmeticId: ORNAMENT, comment: note + 'b' },
        hasTrack: false,
      })
    ).resolves.toMatchObject({ status: 'approved' });
    expect(
      await rows(
        `SELECT data->>'comment' AS comment FROM "Placement" WHERE "targetId" = ${imageId}`
      )
    ).toEqual([{ comment: note }]);
  });

  it('refuses a removed member', async () => {
    const { id, imageId } = await privateTree('private_open');
    await h.pg.exec(
      `INSERT INTO "EventTreeMember" ("treeId", "userId", "removedAt") VALUES (${id}, ${FRIEND}, now())`
    );
    await expect(hang(FRIEND, imageId)).rejects.toThrow('Only friends invited');
    await h.recover();
  });
});

describe("hanging on a tree shown on its planter's profile", () => {
  const showOnProfile = (on: boolean) =>
    h.pg.exec(
      `INSERT INTO "UserProfile" ("userId", "profileSectionsSettings")
       VALUES (${SPONSOR}, '[{"key": "recent", "enabled": true}, {"key": "holiday", "enabled": ${on}}]')`
    );
  const planted = (imageId: number) => privateTree('private_open', { imageId });

  it('lets anyone hang on the shown tree', async () => {
    const { imageId } = await planted(1000);
    await showOnProfile(true);
    await expect(hang(STRANGER, imageId)).resolves.toMatchObject({ status: 'approved' });
  });

  it('refuses with the section off, or the flag off', async () => {
    const { imageId } = await planted(1000);
    await showOnProfile(false);
    await expect(hang(STRANGER, imageId)).rejects.toThrow('Only friends invited');
    await h.recover();

    await h.pg.exec(`TRUNCATE "UserProfile"`);
    await showOnProfile(true);
    await expect(hang(STRANGER, imageId, false)).rejects.toThrow('Only friends invited');
    await h.recover();
  });

  it('refuses on a banned planter’s tree', async () => {
    const { imageId } = await planted(1000);
    await showOnProfile(true);
    await h.pg.exec(`UPDATE "User" SET "bannedAt" = now() WHERE id = ${SPONSOR}`);
    try {
      await expect(hang(STRANGER, imageId)).rejects.toThrow('Only friends invited');
      await h.recover();
    } finally {
      await h.pg.exec(`UPDATE "User" SET "bannedAt" = NULL WHERE id = ${SPONSOR}`);
    }
  });

  // Product decision: a participation ban only takes the leaderboard, so
  // the planter's profile tree still takes strangers.
  it('lets a stranger hang on a participation-banned planter’s tree', async () => {
    const { imageId } = await planted(1000);
    await showOnProfile(true);
    await h.pg.exec(
      `UPDATE "User" SET meta = '{"contestBanDetails": {"bannedAt": "2026-12-01T00:00:00Z"}}' WHERE id = ${SPONSOR}`
    );
    try {
      await expect(hang(STRANGER, imageId)).resolves.toBeDefined();
    } finally {
      await h.pg.exec(`UPDATE "User" SET meta = '{}' WHERE id = ${SPONSOR}`);
    }
  });

  it('shows the tree on the profile only while the section is on and the planter takes part', async () => {
    const { id } = await planted(1000);
    const shown = async () => (await getProfileTree(SPONSOR))?.tree?.treeId ?? null;
    const asPlanter = async (set: string, reset: string) => {
      await h.pg.exec(`UPDATE "User" SET ${set} WHERE id = ${SPONSOR}`);
      try {
        return await shown();
      } finally {
        await h.pg.exec(`UPDATE "User" SET ${reset} WHERE id = ${SPONSOR}`);
      }
    };

    expect(await shown()).toBeNull();
    await showOnProfile(false);
    expect(await shown()).toBeNull();
    await h.pg.exec(`TRUNCATE "UserProfile"`);
    await showOnProfile(true);
    expect(await shown()).toBe(id);

    expect(await asPlanter(`"bannedAt" = now()`, `"bannedAt" = NULL`)).toBeNull();
    expect(await asPlanter(`"deletedAt" = now()`, `"deletedAt" = NULL`)).toBeNull();
    expect(await asPlanter(`muted = true`, `muted = false`)).toBeNull();
    expect(
      await asPlanter(
        `meta = '{"contestBanDetails": {"bannedAt": "2026-12-01T00:00:00Z"}}'`,
        `meta = '{}'`
      )
    ).toBe(id);

    await h.pg.exec(`UPDATE "EventTree" SET status = 'ready' WHERE id = ${id}`);
    expect(await shown()).toBeNull();
  });

  it('refuses a friend the planter removed', async () => {
    const { id, imageId } = await planted(1000);
    await showOnProfile(true);
    await h.pg.exec(
      `INSERT INTO "EventTreeMember" ("treeId", "userId", "removedAt") VALUES (${id}, ${FRIEND}, now())`
    );
    await expect(hang(FRIEND, imageId)).rejects.toThrow('Only friends invited');
    await h.recover();
  });
});

describe('joining by invite', () => {
  const members = async (treeId: number) =>
    rows(
      `SELECT "userId" FROM "EventTreeMember" WHERE "treeId" = ${treeId} AND "removedAt" IS NULL ORDER BY "userId"`
    );

  it('adds a friend once; joining again changes nothing', async () => {
    const { id } = await privateTree('private_open');

    await expect(joinPrivateTree({ userId: FRIEND, code: 'CODE1000' })).resolves.toEqual({
      treeId: id,
    });
    await expect(joinPrivateTree({ userId: FRIEND, code: 'CODE1000' })).resolves.toEqual({
      treeId: id,
    });

    expect(await members(id)).toEqual([{ userId: FRIEND }]);
  });

  it('refuses a removed member while a new friend still joins', async () => {
    const { id } = await privateTree('private_open');
    await h.pg.exec(
      `INSERT INTO "EventTreeMember" ("treeId", "userId", "removedAt") VALUES (${id}, ${FRIEND}, now())`
    );

    await expect(joinPrivateTree({ userId: FRIEND, code: 'CODE1000' })).rejects.toThrow(
      "You can't rejoin this tree"
    );
    await h.recover();
    await joinPrivateTree({ userId: STRANGER, code: 'CODE1000' });

    expect(await members(id)).toEqual([{ userId: STRANGER }]);
  });

  it('refuses a friend past the member cap', async () => {
    const { id } = await privateTree('private_open');
    await h.pg.exec(
      `INSERT INTO "EventTreeMember" ("treeId", "userId")
       SELECT ${id}, 100 + g FROM generate_series(1, ${PRIVATE_TREE_MEMBER_CAP}) g`
    );

    await expect(joinPrivateTree({ userId: FRIEND, code: 'CODE1000' })).rejects.toThrow(
      'all the friends it can take'
    );
    await h.recover();
    expect(await members(id)).toHaveLength(PRIVATE_TREE_MEMBER_CAP);
  });

  it('refuses a player blocked by the sponsor, or suspended from placing, a seat', async () => {
    const { id } = await privateTree('private_open');
    await h.pg.exec(`
      INSERT INTO "UserEngagement" ("userId", "targetUserId", type) VALUES (${SPONSOR}, ${FRIEND}, 'Block');
      INSERT INTO "PlacementSuspension" ("userId") VALUES (${STRANGER});
    `);

    await expect(joinPrivateTree({ userId: FRIEND, code: 'CODE1000' })).rejects.toThrow(
      "You can't join this tree"
    );
    await h.recover();
    await expect(joinPrivateTree({ userId: STRANGER, code: 'CODE1000' })).rejects.toThrow(
      "You can't join this tree"
    );
    await h.recover();
    expect(await members(id)).toEqual([]);
  });

  it('refuses an unknown code and a tree that has shipped', async () => {
    await privateTree('shipped');

    await expect(joinPrivateTree({ userId: FRIEND, code: 'NOPE' })).rejects.toThrow('not valid');
    await h.recover();
    await expect(joinPrivateTree({ userId: FRIEND, code: 'CODE1000' })).rejects.toThrow(
      'no longer taking friends'
    );
    await h.recover();
  });
});

/** A private tree the player planted earlier, so their next plant is a paid one. */
const plantedBefore = (...userIds: number[]) =>
  h.pg.exec(
    `INSERT INTO "EventTree" (event, status, recipe, kind, "sponsorId")
     VALUES ${userIds.map((id) => `('${EVENT}', 'failed', 'test', 'private', ${id})`).join(', ')}`
  );

describe('planting (checks 2 and 3)', () => {
  const plant = (attemptId = 'attempt-1') => plantPrivateTree({ userId: SPONSOR, attemptId });
  beforeEach(() => plantedBefore(SPONSOR, FRIEND));

  it('refuses with no charge at the reserve, and plants at one over it', async () => {
    await readyTrees(PRIVATE_PLANT_RESERVE);
    await expect(plant('a')).rejects.toThrow('No saplings are ready right now');
    expect(ledger.charges).toBe(0);
    expect(
      await rows(`SELECT id FROM "EventTree" WHERE kind = 'private' AND "plantKey" IS NOT NULL`)
    ).toEqual([]);

    await readyTrees(1);
    const planted = await plant('b');
    expect(ledger.charges).toBe(1);
    expect(
      await rows(
        `SELECT t.status, t."sponsorId", m."userId" AS member FROM "EventTree" t
         JOIN "EventTreeMember" m ON m."treeId" = t.id WHERE t.id = ${planted.id}`
      )
    ).toEqual([{ status: 'private_open', sponsorId: SPONSOR, member: SPONSOR }]);
  });

  it('charges only the colour the player picked, and every allowed colour on Auto', async () => {
    await readyTrees(PRIVATE_PLANT_RESERVE + 3);
    await plantPrivateTree({ userId: SPONSOR, attemptId: 'attempt-auto' });
    const auto = ledger.chargedFrom;
    await plantPrivateTree({ userId: FRIEND, attemptId: 'attempt-yellow', accountType: 'yellow' });
    expect({ auto, picked: ledger.chargedFrom }).toEqual({
      auto: ['blue', 'green', 'yellow'],
      picked: ['yellow'],
    });
  });

  // Decision: only the new charge narrows to the picked colour; the held-charge match keeps every
  // allowed colour. Narrowing the match too would refuse a retry that picked another colour as a
  // reused key, and refund a plant that went through.
  it('a retry that picked another colour finds the charge its key holds, not a reused key', async () => {
    await readyTrees(PRIVATE_PLANT_RESERVE + 2);
    // An earlier try was charged in yellow and died before recording its tree, so the client
    // kept its key; the player then picked Blue for the retry.
    const held = `treeFarmPlant:${SPONSOR}:attempt-1:yellow`;
    ledger.txs.set(held, {
      transactionId: 'tx-held',
      externalTransactionId: held,
      from: SPONSOR,
      amount: PRIVATE_TREE_PRICE,
    });
    const retry = await plantPrivateTree({
      userId: SPONSOR,
      attemptId: 'attempt-1',
      accountType: 'blue',
    });
    expect(retry).toMatchObject({ inviteCode: expect.any(String) });
    expect({ charges: ledger.charges, refunds: ledger.refunds }).toEqual({
      charges: 0,
      refunds: 0,
    });
  });

  it('charges once for a retry under the same attempt key and answers with the same tree', async () => {
    await readyTrees(PRIVATE_PLANT_RESERVE + 2);
    const first = await plant();
    const retry = await plant();
    expect(retry).toEqual(first);
    expect(ledger.charges).toBe(1);
    expect(
      await rows(
        `SELECT count(*)::int AS n FROM "EventTree" WHERE kind = 'private' AND "plantKey" IS NOT NULL`
      )
    ).toEqual([{ n: 1 }]);
  });

  it('refunds once when the claim fails after the charge, and a retry neither charges nor refunds again', async () => {
    await readyTrees(PRIVATE_PLANT_RESERVE + 1);
    // Another plant takes a tree between this one's check and its claim.
    ledger.afterCharge = () => h.pg.exec(`DELETE FROM "EventTree" WHERE status = 'ready'`);

    await expect(plant()).rejects.toThrow('No saplings are ready right now');
    await h.recover();
    expect({ charges: ledger.charges, refunds: ledger.refunds }).toEqual({
      charges: 1,
      refunds: 2,
    });

    ledger.afterCharge = null;
    await readyTrees(PRIVATE_PLANT_RESERVE + 1);
    await expect(plant()).rejects.toThrow('The payment for this attempt was refunded');
    await h.recover();
    expect({ charges: ledger.charges, refunds: ledger.refunds }).toEqual({
      charges: 1,
      refunds: 2,
    });
    expect(
      await rows(`SELECT id FROM "EventTree" WHERE kind = 'private' AND "plantKey" IS NOT NULL`)
    ).toEqual([]);
  });

  // A second plant on another attempt key lands between this one's pre-charge check and its claim.
  it('refunds and refuses when the sponsor planted another tree since the check', async () => {
    await readyTrees(PRIVATE_PLANT_RESERVE + 3);
    ledger.afterCharge = () =>
      h.pg.exec(
        `UPDATE "EventTree" SET kind = 'private', status = 'private_open', "sponsorId" = ${SPONSOR},
           "inviteCode" = 'OTHERCODE', "plantKey" = 'other-key', "plantedAt" = now()
         WHERE id = (SELECT id FROM "EventTree" WHERE status = 'ready' ORDER BY id LIMIT 1)`
      );

    await expect(plant()).rejects.toThrow('You already have a tree growing');
    await h.recover();
    expect({ charges: ledger.charges, refunds: ledger.refunds }).toEqual({
      charges: 1,
      refunds: 2,
    });
    expect(
      await rows(
        `SELECT "plantKey" FROM "EventTree" WHERE kind = 'private' AND "plantKey" IS NOT NULL`
      )
    ).toEqual([{ plantKey: 'other-key' }]);
  });

  describe('the daily plant cap', () => {
    const plantedToday = (n: number) =>
      h.pg.exec(
        `INSERT INTO "EventTree" (event, status, recipe, kind, "sponsorId", "plantedAt")
         SELECT '${EVENT}', 'failed', 'test', 'private', 5000 + g, now()
         FROM generate_series(1, ${n}) g`
      );
    const storeCap = (value: unknown) =>
      h.pg.query(`INSERT INTO "KeyValue" (key, value) VALUES ($1, $2::jsonb)`, [
        PRIVATE_PLANTS_PER_DAY_KEY,
        JSON.stringify(value),
      ]);

    it('shows the farm full exactly when a plant would be refused for the day', async () => {
      await readyTrees(PRIVATE_PLANT_RESERVE + 1);
      await storeCap(3);
      await plantedToday(2);
      expect(await isPrivateFarmFullToday()).toBe(false);
      await plantedToday(1);
      expect(await isPrivateFarmFullToday()).toBe(true);
      await expect(plant()).rejects.toThrow('The farm has planted all it can today');
    });

    it('allows the last plant under the default and refuses at it', async () => {
      await readyTrees(PRIVATE_PLANT_RESERVE + 2);
      await plantedToday(PRIVATE_PLANTS_PER_DAY - 1);
      await expect(plant()).resolves.toMatchObject({ inviteCode: expect.any(String) });
      await expect(
        plantPrivateTree({ userId: SPONSOR + 1, attemptId: 'attempt-2' })
      ).rejects.toThrow('The farm has planted all it can today');
    });

    it('refuses at a stored cap below the default', async () => {
      await readyTrees(PRIVATE_PLANT_RESERVE + 1);
      await storeCap(3);
      await plantedToday(3);
      await expect(plant()).rejects.toThrow('The farm has planted all it can today');
    });

    it('allows past the default under a stored cap above it', async () => {
      await readyTrees(PRIVATE_PLANT_RESERVE + 1);
      await storeCap(PRIVATE_PLANTS_PER_DAY + 10);
      await plantedToday(PRIVATE_PLANTS_PER_DAY);
      await expect(plant()).resolves.toMatchObject({ inviteCode: expect.any(String) });
    });

    it('keeps planting under the default when the cap row cannot be read', async () => {
      await readyTrees(PRIVATE_PLANT_RESERVE + 1);
      await plantedToday(3);
      dbMock.dbWrite.keyValue.findUnique.mockRejectedValue(new Error('connection refused'));
      await expect(plant()).resolves.toMatchObject({ inviteCode: expect.any(String) });
    });

    it('applies a cap set through setTuning to the next plant on this pod', async () => {
      await readyTrees(PRIVATE_PLANT_RESERVE + 1);
      await plantedToday(3);
      await expect(
        plantPrivateTree({ userId: SPONSOR + 1, attemptId: 'attempt-2' })
      ).resolves.toMatchObject({ inviteCode: expect.any(String) }); // memo now holds the default
      expect(await setTreeFarmTuning({ privatePlantsPerDay: 4, moderatorId: 9 })).toMatchObject({
        privatePlantsPerDay: 4,
      });
      await expect(plant()).rejects.toThrow('The farm has planted all it can today');
    });

    // Below the default: honoured, these would refuse at 3 planted.
    it.each([0, '3', 2.5])('ignores a stored cap of %j and keeps the default', async (bad) => {
      await readyTrees(PRIVATE_PLANT_RESERVE + 1);
      await storeCap(bad);
      await plantedToday(3);
      await expect(plant()).resolves.toMatchObject({ inviteCode: expect.any(String) });
    });

    // Above the default: honoured, it would allow at the default.
    it('ignores a stored cap over the max and keeps the default', async () => {
      await readyTrees(PRIVATE_PLANT_RESERVE + 1);
      await storeCap(PRIVATE_PLANTS_PER_DAY_MAX + 1);
      await plantedToday(PRIVATE_PLANTS_PER_DAY);
      await expect(plant()).rejects.toThrow('The farm has planted all it can today');
    });
  });

  it('refunds and refuses when the day filled up since the check', async () => {
    await readyTrees(PRIVATE_PLANT_RESERVE + 1);
    ledger.afterCharge = () =>
      h.pg.exec(
        `INSERT INTO "EventTree" (event, status, recipe, kind, "sponsorId", "plantedAt")
         SELECT '${EVENT}', 'failed', 'test', 'private', 5000 + g, now()
         FROM generate_series(1, ${PRIVATE_PLANTS_PER_DAY}) g`
      );

    await expect(plant()).rejects.toThrow('The farm has planted all it can today');
    await h.recover();
    expect({ charges: ledger.charges, refunds: ledger.refunds }).toEqual({
      charges: 1,
      refunds: 2,
    });
  });

  it('refunds a failed private tree once across two refund passes', async () => {
    await readyTrees(PRIVATE_PLANT_RESERVE + 1);
    const { id } = await plant();
    await h.pg.exec(`UPDATE "EventTree" SET status = 'failed' WHERE id = ${id}`);

    await expect(refundPrivatePlants()).resolves.toEqual({ refunded: 1 });
    await expect(refundPrivatePlants()).resolves.toEqual({ refunded: 0 });
    // One refund for each of its two legs, and none again.
    expect(ledger.refunds).toBe(2);
  });

  it('finishes a part-refunded plant: the legs still owed are refunded, once', async () => {
    await readyTrees(PRIVATE_PLANT_RESERVE + 1);
    const { id } = await plant();
    await h.pg.exec(`UPDATE "EventTree" SET status = 'failed' WHERE id = ${id}`);
    // One colour was refunded elsewhere (a hand refund); the other is still owed.
    const [blue] = [...ledger.txs.values()].filter((t) =>
      t.externalTransactionId.endsWith(':blue')
    );
    const { buzzService } = await import('~/server/services/buzz-client');
    await buzzService.refundTransaction(blue.transactionId, {});

    await expect(refundPrivatePlants()).resolves.toEqual({ refunded: 1 });
    const owed = [...ledger.txs.values()].filter(
      (t) =>
        t.externalTransactionId.startsWith('treeFarmPlant:') &&
        !ledger.txs.has(`refund-${t.transactionId}`)
    );
    expect(owed).toEqual([]);
    expect(ledger.refunds).toBe(2);
  });

  // The client drops its attempt key on any BAD_REQUEST (plantErrorSettled), so a refusal must
  // leave nothing charged under the key. These cases fail if a refusal skips settleRefusal.
  describe('a refusal leaves nothing charged under the key', () => {
    /** Two legs held under the key with no tree: an earlier request charged and never recorded. */
    const holdCharge = (attemptId: string) => {
      const prefix = `treeFarmPlant:${SPONSOR}:${attemptId}`;
      const blue = Math.floor(PRIVATE_TREE_PRICE / 4);
      for (const [colour, amount] of [
        ['blue', blue],
        ['yellow', PRIVATE_TREE_PRICE - blue],
      ] as const) {
        const tx = {
          transactionId: `tx-${ledger.txs.size + 1}`,
          externalTransactionId: `${prefix}:${colour}`,
          from: SPONSOR,
          amount,
        };
        ledger.txs.set(tx.externalTransactionId, tx);
      }
      return [...ledger.txs.values()].filter((t) => t.externalTransactionId.startsWith(prefix));
    };
    const owed = () =>
      [...ledger.txs.values()].filter(
        (t) =>
          t.externalTransactionId.startsWith('treeFarmPlant:') &&
          !ledger.txs.has(`refund-${t.transactionId}`)
      );

    it('refunds the rest of a part-refunded held charge before refusing', async () => {
      await readyTrees(PRIVATE_PLANT_RESERVE + 1);
      const [blue] = holdCharge('k');
      const { buzzService } = await import('~/server/services/buzz-client');
      await buzzService.refundTransaction(blue.transactionId, {});

      await expect(plant('k')).rejects.toThrow('refunded');
      expect(owed()).toEqual([]);
      expect(ledger.charges).toBe(0);
    });

    it('refunds a held charge when the player is no longer eligible', async () => {
      await readyTrees(PRIVATE_PLANT_RESERVE + 1);
      holdCharge('k');
      await h.pg.exec(`UPDATE "User" SET muted = true WHERE id = ${SPONSOR}`);

      await expect(plant('k')).rejects.toThrow("can't hang ornaments");
      expect(owed()).toEqual([]);
      expect(
        await rows(`SELECT id FROM "EventTree" WHERE kind = 'private' AND "plantKey" IS NOT NULL`)
      ).toEqual([]);
    });

    it('refunds a held charge when the event has closed (an UNAUTHORIZED refusal)', async () => {
      await readyTrees(PRIVATE_PLANT_RESERVE + 1);
      holdCharge('k');
      testerFlag.reset({ public: false });

      await expect(plant('k')).rejects.toThrow('The Tree Farm is closed');
      expect(owed()).toEqual([]);
    });

    it('refunds a held charge once the clock reaches ENDS_AT, with the flag still on', async () => {
      await readyTrees(PRIVATE_PLANT_RESERVE + 1);
      holdCharge('k');
      vi.setSystemTime(TREE_FARM_2026_ENDS_AT);

      await expect(plant('k')).rejects.toThrow('The Tree Farm is closed');
      expect(owed()).toEqual([]);
    });
  });
});

describe('the first private tree is free', () => {
  const plant = (attemptId: string) => plantPrivateTree({ userId: SPONSOR, attemptId });
  // "User" is not truncated between tests, and an eligibility case above mutes the sponsor.
  beforeEach(() => h.pg.exec(`UPDATE "User" SET muted = false WHERE id = ${SPONSOR}`));
  const charged = () =>
    [...ledger.txs.values()]
      .filter((t) => t.externalTransactionId.startsWith('treeFarmPlant:'))
      .reduce((sum, t) => sum + t.amount, 0);

  it('plants the first tree with no charge, and charges 100 for the next', async () => {
    await readyTrees(PRIVATE_PLANT_RESERVE + 2);
    expect(await getPrivateTreePrice(SPONSOR)).toBe(0);
    const first = await plant('a');
    expect({ charges: ledger.charges, charged: charged() }).toEqual({ charges: 0, charged: 0 });
    expect(await rows(`SELECT "plantKey" FROM "EventTree" WHERE id = ${first.id}`)).toEqual([
      { plantKey: freePlantKey(SPONSOR, 'a') },
    ]);
    // A retry on the same key answers the same tree, still free.
    expect(await plant('a')).toEqual(first);
    expect(ledger.charges).toBe(0);

    // The free tree did not ship: it gives back neither Buzz nor the free slot.
    await h.pg.exec(`UPDATE "EventTree" SET status = 'failed' WHERE id = ${first.id}`);
    await expect(refundPrivatePlants()).resolves.toEqual({ refunded: 0 });
    expect(ledger.refunds).toBe(0);
    expect(await getPrivateTreePrice(SPONSOR)).toBe(PRIVATE_TREE_PRICE);

    const second = await plant('b');
    expect({ charges: ledger.charges, charged: charged() }).toEqual({
      charges: 1,
      charged: PRIVATE_TREE_PRICE,
    });

    // The paid tree did not ship: its 100 comes back.
    await h.pg.exec(`UPDATE "EventTree" SET status = 'failed' WHERE id = ${second.id}`);
    await expect(refundPrivatePlants()).resolves.toEqual({ refunded: 1 });
    const owed = [...ledger.txs.values()].filter(
      (t) =>
        t.externalTransactionId.startsWith('treeFarmPlant:') &&
        !ledger.txs.has(`refund-${t.transactionId}`)
    );
    expect(owed).toEqual([]);
  });

  it('refunds a charge held at the old price, then plants the first tree free on a new key', async () => {
    await readyTrees(PRIVATE_PLANT_RESERVE + 2);
    // Charged at 1000 before the price changed and never planted, so the client kept its key.
    const held = `treeFarmPlant:${SPONSOR}:old:yellow`;
    ledger.txs.set(held, {
      transactionId: 'tx-old',
      externalTransactionId: held,
      from: SPONSOR,
      amount: 1000,
    });
    // A 400, so the client drops the key and the next plant starts fresh.
    await expect(plant('old')).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(ledger.txs.has('refund-tx-old')).toBe(true);

    await plant('new');
    expect(ledger.charges).toBe(0);
  });

  it('refunds a held charge a lagging read missed, once the free tree is planted', async () => {
    await readyTrees(PRIVATE_PLANT_RESERVE + 2);
    const held = `treeFarmPlant:${SPONSOR}:lagged:yellow`;
    ledger.txs.set(held, {
      transactionId: 'tx-lagged',
      externalTransactionId: held,
      from: SPONSOR,
      amount: 1000,
    });
    ledger.lagOnce = true;
    await plant('lagged');
    expect(ledger.txs.has('refund-tx-lagged')).toBe(true);
    expect(ledger.charges).toBe(0);
  });

  it('refuses a muted player their free tree, with nothing planted or charged', async () => {
    await readyTrees(PRIVATE_PLANT_RESERVE + 2);
    await h.pg.exec(`UPDATE "User" SET muted = true WHERE id = ${SPONSOR}`);
    await expect(plant('muted')).rejects.toThrow("can't hang ornaments");
    expect(ledger.charges).toBe(0);
    expect(await rows(`SELECT id FROM "EventTree" WHERE kind = 'private'`)).toEqual([]);
  });

  // The one case the one-active-tree rule can't catch: another request's free tree is planted and
  // already failed between this plant's price read and its claim.
  it('refuses a second free tree when the first was planted and failed mid-flight', async () => {
    await readyTrees(PRIVATE_PLANT_RESERVE + 2);
    ledger.onList = async () => {
      ledger.onList = null;
      await h.pg.exec(
        `INSERT INTO "EventTree" (event, status, recipe, kind, "sponsorId", "plantKey")
         VALUES ('${EVENT}', 'failed', 'test', 'private', ${SPONSOR}, '${freePlantKey(
          SPONSOR,
          'z'
        )}')`
      );
    };
    await expect(plant('x')).rejects.toThrow('Your free tree is already planted');
    expect(ledger.charges).toBe(0);
  });

  it('refuses a plant at a price the player was not shown, before anything moves', async () => {
    await readyTrees(PRIVATE_PLANT_RESERVE + 2);
    await plantedBefore(SPONSOR);
    await expect(
      plantPrivateTree({ userId: SPONSOR, attemptId: 'stale-tab', expectedPrice: 0 })
    ).rejects.toThrow('The price of a tree has changed');
    expect(ledger.charges).toBe(0);
    await plantPrivateTree({ userId: SPONSOR, attemptId: 'fresh', expectedPrice: 100 });
    expect(ledger.charges).toBe(1);
  });

  // Both pass the price read before either claims; the re-check under the player's lock refuses
  // the second, before the one-active-tree rule would.
  it('gives exactly one free tree to two plants at once', async () => {
    await readyTrees(PRIVATE_PLANT_RESERVE + 3);
    const results = await Promise.allSettled([plant('x'), plant('y')]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    const refused = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect((refused.reason as Error).message).toBe(
      'Your free tree is already planted. Try again to plant another'
    );
    expect(ledger.charges).toBe(0);
    expect(await rows(`SELECT count(*)::int AS n FROM "EventTree" WHERE kind = 'private'`)).toEqual(
      [{ n: 1 }]
    );
  });
});

describe('the line and a private tree (check 4)', () => {
  it('stages only line trees, never a private one', async () => {
    const priv = await privateTree('private_open');
    await readyTrees(1);

    await expect(shipDueTrees()).resolves.toMatchObject({ staged: 1 });

    expect(await status(priv.id)).toBe('private_open');
    expect(await rows(`SELECT kind, status, slot FROM "EventTree" WHERE slot IS NOT NULL`)).toEqual(
      [{ kind: 'line', status: 'line', slot: 0 }]
    );
  });

  // hub:decision:2026-12-10-161913-534773b1: a full private tree still in load-in at the end ships.
  it('ships the line and a full private tree at the end of the event, refunding only the unfilled one', async () => {
    const line = await tree({ status: 'line', slot: 0 }, { ornaments: 3, imageId: 1000 });
    const full = await privateTree('private_full', { ornaments: TREE_CAPACITY, imageId: 1001 });
    // Another sponsor: one active private tree per sponsor.
    const open = await tree(
      { kind: 'private', status: 'private_open', sponsorId: FRIEND, inviteCode: 'CODE1002' },
      { ornaments: 4, imageId: 1002 }
    );
    await h.pg.exec(
      `UPDATE "EventTree" SET "plantKey" = 'treeFarmPlant:' || id WHERE kind = 'private'`
    );

    await refundPrivatePlants(TREE_FARM_2026_ENDS_AT);
    await expect(shipDueTrees({ endOfEvent: true })).resolves.toMatchObject({ shipped: 2 });

    expect(await status(line.id)).toBe('shipped');
    expect(await status(full.id)).toBe('shipped');
    expect(await status(open.id)).toBe('failed');
    expect(
      await rows(`SELECT id FROM "EventTree" WHERE "refundedAt" IS NOT NULL ORDER BY id`)
    ).toEqual([{ id: open.id }]);
  });
});

describe('the end of the event with the line switched off', () => {
  it('refunds a full private tree, since nothing ships with the line off', async () => {
    const full = await privateTree('private_full', { ornaments: TREE_CAPACITY });
    await h.pg.exec(`UPDATE "EventTree" SET "plantKey" = 'treeFarmPlant:' || id`);

    await expect(refundPrivatePlants(TREE_FARM_2026_ENDS_AT, { lineOn: true })).resolves.toEqual({
      refunded: 0,
    });
    await expect(refundPrivatePlants(TREE_FARM_2026_ENDS_AT, { lineOn: false })).resolves.toEqual({
      refunded: 1,
    });
    expect(await status(full.id)).toBe('failed');
  });
});

// The publish (Fresh Trees, afterPostPublish as the sponsor) re-reads the image on a second
// connection inside its transaction, which PGlite's one connection cannot serve: that half is in
// tree-farm.concurrency.pg.test.ts. Here the publish fails fast on the uncached collection id.
describe('shipping a private tree (check 5)', () => {
  // Shipping compares a "fullAt" the database stamps with now() against the JS clock, so a pinned
  // clock behind the database's would never see the tree as loaded. Shipping has no open check.
  beforeEach(() => vi.useRealTimers());

  it('moves the post and image to the sponsor and is counted as shipped', async () => {
    const { id, imageId } = await privateTree('private_full', { ornaments: TREE_CAPACITY });
    await h.pg.exec(
      `UPDATE "EventTree" SET "fullAt" = now() - interval '5 minutes' WHERE id = ${id}`
    );

    await expect(shipDueTrees()).resolves.toMatchObject({ shipped: 1 });

    expect(await rows(`SELECT "userId" FROM "Post" WHERE id = ${imageId}`)).toEqual([
      { userId: SPONSOR },
    ]);
    expect(await rows(`SELECT "userId" FROM "Image" WHERE id = ${imageId}`)).toEqual([
      { userId: SPONSOR },
    ]);
    expect(await h.prisma.$queryRaw(treesShippedSql(false))).toEqual([{ shipped: 1 }]);
  });

  it('gives the post and image back to CivitaiOfficial when the image fails the gate at ship', async () => {
    const { id, imageId } = await privateTree('private_full', { ornaments: TREE_CAPACITY });
    await h.pg.exec(
      `UPDATE "EventTree" SET "fullAt" = now() - interval '5 minutes' WHERE id = ${id};
       UPDATE "Image" SET "nsfwLevel" = 4 WHERE id = ${imageId}`
    );

    await expect(shipDueTrees()).resolves.toMatchObject({ shipped: 0 });

    expect(await status(id)).toBe('failed');
    expect(await rows(`SELECT "userId" FROM "Post" WHERE id = ${imageId}`)).toEqual([
      { userId: OFFICIAL },
    ]);
    expect(await rows(`SELECT "userId" FROM "Image" WHERE id = ${imageId}`)).toEqual([
      { userId: OFFICIAL },
    ]);
  });

  it('moves nothing when a private tree is not yet full', async () => {
    const { id, imageId } = await privateTree('private_full', { ornaments: TREE_CAPACITY - 1 });
    await h.pg.exec(
      `UPDATE "EventTree" SET "fullAt" = now() - interval '5 minutes' WHERE id = ${id}`
    );

    await expect(shipDueTrees()).resolves.toMatchObject({ shipped: 0 });

    expect(await status(id)).toBe('private_open');
    expect(await rows(`SELECT "userId" FROM "Post" WHERE id = ${imageId}`)).toEqual([
      { userId: OFFICIAL },
    ]);
  });
});

describe('Your private trees', () => {
  it('lists a tree only to its current members, never to a removed one or a stranger', async () => {
    const { id } = await privateTree('private_open');
    await h.pg.exec(
      `INSERT INTO "EventTreeMember" ("treeId", "userId", "removedAt")
       VALUES (${id}, ${SPONSOR}, NULL), (${id}, ${FRIEND}, now())`
    );
    const mine = await getMyPrivateTrees({ viewerId: SPONSOR });
    expect(mine.map((t) => [t.tree.treeId, t.memberIds])).toEqual([[id, [SPONSOR]]]);
    expect(await getMyPrivateTrees({ viewerId: FRIEND })).toEqual([]);
    expect(await getMyPrivateTrees({ viewerId: STRANGER })).toEqual([]);
  });

  it('gives the invite code to the planter only, not to a friend who joined', async () => {
    const { id } = await privateTree('private_open');
    await h.pg.exec(
      `INSERT INTO "EventTreeMember" ("treeId", "userId") VALUES (${id}, ${SPONSOR}), (${id}, ${FRIEND})`
    );
    const code = async (viewerId: number) =>
      (await getMyPrivateTrees({ viewerId })).map((t) => t.inviteCode);
    expect({ sponsor: await code(SPONSOR), friend: await code(FRIEND) }).toEqual({
      sponsor: ['CODE1000'],
      friend: [null],
    });
  });

  it('leaves out a tree while moderation has its image pulled', async () => {
    const { id, imageId } = await privateTree('private_open');
    await h.pg.exec(
      `INSERT INTO "EventTreeMember" ("treeId", "userId") VALUES (${id}, ${SPONSOR})`
    );
    await h.pg.exec(`UPDATE "Image" SET "nsfwLevel" = 4 WHERE id = ${imageId}`);
    expect(await getMyPrivateTrees({ viewerId: SPONSOR })).toEqual([]);
  });
});

describe('the invite landing', () => {
  it('tells the sponsor, a member and a stranger apart, and lists only current members', async () => {
    const { id } = await privateTree('private_open');
    await h.pg.exec(
      `INSERT INTO "EventTreeMember" ("treeId", "userId", "removedAt")
       VALUES (${id}, ${SPONSOR}, NULL), (${id}, ${FRIEND}, NULL), (${id}, ${STRANGER}, now())`
    );
    const view = async (viewerId: number) => {
      const r = await getPrivateTree({ code: 'CODE1000', viewerId });
      return {
        members: r.memberIds,
        isMember: r.isMember,
        isSponsor: r.isSponsor,
        tree: r.tree?.treeId,
      };
    };
    expect([await view(SPONSOR), await view(FRIEND), await view(STRANGER)]).toEqual([
      { members: [SPONSOR, FRIEND], isMember: true, isSponsor: true, tree: id },
      { members: [SPONSOR, FRIEND], isMember: true, isSponsor: false, tree: id },
      { members: [SPONSOR, FRIEND], isMember: false, isSponsor: false, tree: id },
    ]);
  });

  // The shipped tree's image page 404s until the ship's later step publishes its post.
  it("links a shipped tree's image only once its post is published and public", async () => {
    const { imageId } = await privateTree('shipped');
    const linked = async () =>
      (await getPrivateTree({ code: 'CODE1000', viewerId: STRANGER })).shippedImageId;
    expect(await linked()).toBeNull();
    await h.pg.exec(`UPDATE "Post" SET "publishedAt" = now() WHERE id = ${imageId}`);
    expect(await linked()).toBe(imageId);
    await h.pg.exec(`UPDATE "Post" SET availability = 'Private' WHERE id = ${imageId}`);
    expect(await linked()).toBeNull();
  });

  it('links no image for a tree that has not shipped', async () => {
    const { imageId } = await privateTree('private_open');
    await h.pg.exec(`UPDATE "Post" SET "publishedAt" = now() WHERE id = ${imageId}`);
    expect(
      (await getPrivateTree({ code: 'CODE1000', viewerId: STRANGER })).shippedImageId
    ).toBeNull();
  });

  it("refuses a line tree's code and another event's private tree", async () => {
    await tree({ status: 'ready', inviteCode: 'LINECODE' }, { imageId: 1001 });
    await tree(
      {
        kind: 'private',
        status: 'private_open',
        sponsorId: SPONSOR,
        inviteCode: 'OLDCODE',
        event: 'older-event',
      },
      { imageId: 1002 }
    );
    await expect(getPrivateTree({ code: 'LINECODE', viewerId: SPONSOR })).rejects.toThrow(
      'That invite link is not valid'
    );
    await expect(getPrivateTree({ code: 'OLDCODE', viewerId: SPONSOR })).rejects.toThrow(
      'That invite link is not valid'
    );
  });

  it('shows no tree once it has shipped', async () => {
    await privateTree('shipped');
    expect((await getPrivateTree({ code: 'CODE1000', viewerId: SPONSOR })).tree).toBeNull();
  });
});
