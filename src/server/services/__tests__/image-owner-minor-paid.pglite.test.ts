import { PGlite } from '@electric-sql/pglite';
import type * as Caches from '~/server/redis/caches';
import { TRPCError } from '@trpc/server';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { IMAGE_WRITE_TABLES_SQL } from '~/__tests__/pglite-image-writes';
import { pgliteKysely } from '~/__tests__/pglite-kysely';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';
import { getUsageLimitDef } from '~/shared/constants/usage-limits';
import type { MinorReviewFeeLedger } from '~/server/services/image-owner-minor.service';

// Policy: past the owner's free daily minor-review requests, a request costs the appeal fee, up to
// a paid daily cap. The price shows only when the free budget is the one thing in the way. The fee
// is refunded once when a moderator releases the flag, or when no moderator rules within 14 days;
// never for anything the owner does alone, a kept ruling, or a release dated before the request.
// Decided in civitai/civitai#11995.

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const holder = vi.hoisted(() => ({ db: null as unknown as PGlite }));

vi.mock('~/server/db/kyselyDb', () => {
  const db = pgliteKysely(() => holder.db);
  return { kyselyRead: db, kyselyWrite: db };
});

vi.mock('~/server/redis/caches', async (importOriginal) => {
  const actual = await importOriginal<typeof Caches>();
  return {
    ...actual,
    imageMetadataCache: { ...actual.imageMetadataCache, refresh: vi.fn(async () => undefined) },
  };
});

// The Buzz ledger, faked at the appeal fee seam the service takes: one charge per prefix, one
// refund per prefix.
const ledger = {
  charged: [] as string[],
  refunded: [] as string[],
  chargeThrows: false,
  onCharge: null as null | (() => Promise<void>),
};
const fakeLedger: MinorReviewFeeLedger = {
  chargeAndRecord: async ({ prefix, findRecorded, record }) => {
    if (ledger.chargeThrows) throw new Error('ledger down');
    if (!ledger.charged.includes(prefix)) ledger.charged.push(prefix);
    await ledger.onCharge?.();
    const found = await findRecorded(dbMock.dbWrite as never);
    if (found) return found;
    try {
      return await record(dbMock.dbWrite as never);
    } catch (e) {
      ledger.refunded.push(prefix);
      throw e;
    }
  },
  refundOnce: async ({ prefix }) => {
    if (ledger.refunded.includes(prefix)) return { refunded: false };
    ledger.refunded.push(prefix);
    return { refunded: true };
  },
  holdsUnrefundedCharge: async (prefix) =>
    ledger.charged.includes(prefix) && !ledger.refunded.includes(prefix),
};

const IMAGE = 1;
const OWNER = 99;
const MOD = 5;
const KEY = '00000000-0000-4000-8000-000000000001';
const FREE = getUsageLimitDef('images.minor-review-requests').base;
const PAID = getUsageLimitDef('images.minor-review-paid-requests').base;

beforeAll(async () => {
  holder.db = new PGlite();
  await holder.db.exec(IMAGE_WRITE_TABLES_SQL);
  await holder.db.exec(`INSERT INTO "User" (id) VALUES (${OWNER}), (${MOD});
    CREATE TABLE "ModActivity" (id serial PRIMARY KEY, "userId" int, "entityType" text,
      activity text, "entityId" int, details jsonb, "createdAt" timestamp NOT NULL DEFAULT now());
    CREATE TABLE IF NOT EXISTS "ModerationRule" (id int PRIMARY KEY, action text NOT NULL, "enabled" boolean NOT NULL DEFAULT true);
    CREATE TABLE IF NOT EXISTS "ModerationRuleVersion" (id serial PRIMARY KEY, "ruleId" int NOT NULL, action text NOT NULL);`);
  const raw = pgliteRaw(holder.db);
  dbMock.dbWrite.$queryRaw.mockImplementation(raw.queryRaw as never);
  dbMock.dbWrite.$executeRaw.mockImplementation(raw.executeRaw as never);
});

const seed = async (cols: Record<string, string | number | boolean | null> = {}) => {
  const row = { nsfwLevel: 1, minor: true, needsReview: null, blockedFor: null, ...cols };
  const names = Object.keys(row).map((k) => `"${k}"`);
  const values = Object.values(row).map((v) =>
    v === null ? 'NULL' : typeof v === 'string' ? `'${v}'` : v
  );
  await holder.db.exec(`
    DELETE FROM "Image"; DELETE FROM "ModActivity";
    INSERT INTO "Image" (id, url, "userId", ${names.join(', ')})
    VALUES (${IMAGE}, 'https://example.com/a.jpeg', ${OWNER}, ${values.join(', ')});
  `);
};

const {
  getOwnerMinorReviewState,
  requestImageMinorReview,
  requestPaidImageMinorReview,
  refundDueMinorReviewFees,
  minorReviewFeePrefix,
} = await import('~/server/services/image-owner-minor.service');
const { setUsageLimitConfigForTests, resetUsageLimitConfigCache } = await import(
  '~/server/services/usage-limit-config.service'
);

afterEach(() => resetUsageLimitConfigCache());

beforeEach(async () => {
  await seed();
  ledger.charged = [];
  ledger.refunded = [];
  ledger.chargeThrows = false;
  ledger.onCharge = null;
  setUsageLimitConfigForTests(new Map());
});

/** `n` owner rows on other images in the last hour, each of which entered the queue. */
const ownerRows = (n: number, { paid = false, base = 1000 } = {}) =>
  n === 0
    ? Promise.resolve()
    : holder.db.exec(
        Array.from(
          { length: n },
          (
            _,
            i
          ) => `INSERT INTO "ModActivity" ("userId", "entityType", activity, "entityId", details,
            "createdAt") VALUES (${OWNER}, 'image', 'requestMinorReview', ${base + i},
            '{"by":"owner","queued":true${paid ? `,"fee":"appeal-k-other-${base + i}"` : ''}}',
            now() - interval '1 hour')`
        ).join(';')
      );
const spendFree = () => ownerRows(FREE);

const state = (paidEnabled = true) =>
  getOwnerMinorReviewState({ imageId: IMAGE, userId: OWNER, paidEnabled });
const paid = (key = KEY) =>
  requestPaidImageMinorReview(
    {
      imageId: IMAGE,
      userId: OWNER,
      buzzType: 'yellow',
      idempotencyKey: key,
    },
    fakeLedger
  );
const code = (p: Promise<unknown>) =>
  p.then(
    () => 'ok',
    (e: unknown) => (e instanceof TRPCError ? e.code : String(e))
  );
const image = async () =>
  (
    await holder.db.query<{ needsReview: string | null }>(
      `SELECT "needsReview" FROM "Image" WHERE id = ${IMAGE}`
    )
  ).rows[0];
const requestRows = async () =>
  (
    await holder.db.query<{ details: { fee?: string } }>(
      `SELECT details FROM "ModActivity" WHERE "entityId" = ${IMAGE} AND activity = 'requestMinorReview'`
    )
  ).rows;

describe('the price on the review button', () => {
  it('shows no price while free requests are left', async () => {
    expect(await state()).toEqual({ canRequest: true });
  });

  it('shows the fee when the free budget is spent and nothing else blocks', async () => {
    await spendFree();
    expect(await state()).toEqual({ canRequest: true, price: 100 });
  });

  it('hides the button past the free budget while the flag is off', async () => {
    await spendFree();
    expect(await state(false)).toEqual({ canRequest: false, freeLimitReached: FREE });
  });

  // Every other blocker gives no price, with the free budget spent as with it left: the price
  // never tells the owner about queue, cooldown or ruling state. Once spent, the answer names
  // only the owner's own budget, the same on every image of theirs.
  it.each([
    ['not flagged', { minor: false }, ''],
    ['already in a queue', { needsReview: 'minor' }, ''],
    [
      'ruled on within the cooldown',
      {},
      `INSERT INTO "ModActivity" ("userId", "entityType", activity, "entityId", "createdAt")
       VALUES (${MOD}, 'image', 'minorQueueAccept', ${IMAGE}, now() - interval '2 days')`,
    ],
  ] as const)('hides it with no price when the image is %s', async (_, cols, sql) => {
    await seed(cols);
    if (sql) await holder.db.exec(sql);
    expect(await state()).toEqual({ canRequest: false });
    await spendFree();
    expect(await state()).toEqual({ canRequest: false, freeLimitReached: FREE });
    expect(await code(paid())).toBe('BAD_REQUEST');
    expect(ledger.charged).toEqual([]);
  });

  it('a blocked image is no owner image: the generic refusal, spent or not', async () => {
    await seed({ blockedFor: 'Moderated' });
    expect(await state()).toEqual({ canRequest: false });
    await spendFree();
    expect(await state()).toEqual({ canRequest: false });
    expect(await code(paid())).toBe('BAD_REQUEST');
    expect(ledger.charged).toEqual([]);
  });
});

describe('the paid daily cap', () => {
  it('at the cap: no price, refused before any charge, same answer as any other blocker', async () => {
    await spendFree();
    await ownerRows(PAID, { paid: true, base: 2000 });
    expect(await state()).toEqual({ canRequest: false, freeLimitReached: FREE });
    expect(await code(paid())).toBe('BAD_REQUEST');
    expect(ledger.charged).toEqual([]);
  });

  it('one under the cap still allows a paid request', async () => {
    await spendFree();
    await ownerRows(PAID - 1, { paid: true, base: 2000 });
    expect(await state()).toEqual({ canRequest: true, price: 100 });
    await expect(paid()).resolves.toEqual({ requested: true });
  });

  it('paid requests do not spend the free budget', async () => {
    await ownerRows(FREE - 1);
    await ownerRows(PAID - 1, { paid: true, base: 2000 });
    expect(await state()).toEqual({ canRequest: true });
  });

  it('the free budget is a setting too: an override moves where the price starts', async () => {
    await spendFree();
    expect(await state()).toEqual({ canRequest: true, price: 100 });
    const def = getUsageLimitDef('images.minor-review-requests');
    setUsageLimitConfigForTests(new Map([[def.id, { ...def, base: FREE + 1 }]]));
    expect(await state()).toEqual({ canRequest: true });
    expect(await code(paid())).toBe('BAD_REQUEST');
    expect(ledger.charged).toEqual([]);
    await expect(requestImageMinorReview({ imageId: IMAGE, userId: OWNER })).resolves.toEqual({
      requested: true,
    });
  });

  it('a free budget switched off in config is no cap: no price, a free request', async () => {
    await spendFree();
    const def = getUsageLimitDef('images.minor-review-requests');
    setUsageLimitConfigForTests(new Map([[def.id, { ...def, disabled: true }]]));
    expect(await state()).toEqual({ canRequest: true });
    await expect(requestImageMinorReview({ imageId: IMAGE, userId: OWNER })).resolves.toEqual({
      requested: true,
    });
    expect(ledger.charged).toEqual([]);
  });

  it('is a setting: an override moves it', async () => {
    await spendFree();
    await ownerRows(2, { paid: true, base: 2000 });
    const def = getUsageLimitDef('images.minor-review-paid-requests');
    setUsageLimitConfigForTests(new Map([[def.id, { ...def, base: 2 }]]));
    expect(await state()).toEqual({ canRequest: false, freeLimitReached: FREE });
    setUsageLimitConfigForTests(new Map([[def.id, { ...def, base: 3 }]]));
    expect(await state()).toEqual({ canRequest: true, price: 100 });
    resetUsageLimitConfigCache();
  });
});

describe('a paid review request', () => {
  it('charges once, queues the image and records the fee on the request row', async () => {
    await spendFree();
    await expect(paid()).resolves.toEqual({ requested: true });
    const prefix = minorReviewFeePrefix(OWNER, IMAGE, KEY);
    expect(ledger.charged).toEqual([prefix]);
    expect(await image()).toEqual({ needsReview: 'minor' });
    expect(await requestRows()).toEqual([{ details: { by: 'owner', queued: true, fee: prefix } }]);
  });

  it('a retry with the same key is answered by the first record: one charge, one row', async () => {
    await spendFree();
    await paid();
    await expect(paid()).resolves.toEqual({ requested: true });
    expect(ledger.charged).toHaveLength(1);
    expect(await requestRows()).toHaveLength(1);
  });

  // The first request may have failed after its record committed, before it propagated the flag.
  it('a retry answered by the first record propagates the flag again', async () => {
    const { imageMetadataCache } = await import('~/server/redis/caches');
    const refresh = vi.mocked(imageMetadataCache.refresh);
    await spendFree();
    await paid();
    expect(refresh).toHaveBeenCalledWith([IMAGE]);
    refresh.mockClear();
    await paid();
    expect(refresh).toHaveBeenCalledWith([IMAGE]);
  });

  it('a same-key retry refunds a charge left unrecorded once the image is no longer requestable', async () => {
    await spendFree();
    const prefix = minorReviewFeePrefix(OWNER, IMAGE, KEY);
    // An earlier attempt under the key was charged, and neither recorded nor refunded.
    ledger.charged.push(prefix);
    await holder.db.exec(`UPDATE "Image" SET "needsReview" = 'appeal' WHERE id = ${IMAGE}`);
    expect(await code(paid())).toBe('BAD_REQUEST');
    expect(ledger.refunded).toEqual([prefix]);
    expect(await requestRows()).toEqual([]);
  });

  it('is refused while a free request is still available, with no charge', async () => {
    expect(await code(paid())).toBe('BAD_REQUEST');
    expect(ledger.charged).toEqual([]);
  });

  it('a charge that throws records no request and leaves the image out of the queue', async () => {
    await spendFree();
    ledger.chargeThrows = true;
    expect(await code(paid())).not.toBe('ok');
    expect(await requestRows()).toEqual([]);
    expect(await image()).toEqual({ needsReview: null });
  });

  it('a record refused after the charge refunds the charge and writes nothing', async () => {
    await spendFree();
    // Another queue takes the image between the check and the record.
    ledger.onCharge = () =>
      holder.db.exec(`UPDATE "Image" SET "needsReview" = 'appeal' WHERE id = ${IMAGE}`).then();
    expect(await code(paid())).toBe('BAD_REQUEST');
    expect(ledger.refunded).toEqual([minorReviewFeePrefix(OWNER, IMAGE, KEY)]);
    expect(await requestRows()).toEqual([]);
  });

  it('a free request carries no fee', async () => {
    await requestImageMinorReview({ imageId: IMAGE, userId: OWNER });
    expect(await requestRows()).toEqual([{ details: { by: 'owner', queued: true } }]);
  });
});

describe('the fee refund sweep', () => {
  const prefix = () => minorReviewFeePrefix(OWNER, IMAGE, KEY);
  /** A paid request on the image `daysAgo` days ago. */
  const paidRequest = async (daysAgo = 0) => {
    await spendFree();
    await paid();
    await holder.db.exec(`UPDATE "ModActivity" SET "createdAt" = now() - interval '${daysAgo} days'
      WHERE "entityId" = ${IMAGE} AND activity = 'requestMinorReview'`);
  };
  /** A ModActivity row on the image, `daysAgo` days ago (fractional allowed). */
  const ruling = (
    activity: string,
    {
      by = MOD,
      daysAgo = 0,
      details = 'NULL',
    }: { by?: number; daysAgo?: number; details?: string } = {}
  ) =>
    holder.db
      .exec(`INSERT INTO "ModActivity" ("userId", "entityType", activity, "entityId", details,
      "createdAt") VALUES (${by}, 'image', '${activity}', ${IMAGE}, ${details},
      now() - interval '${daysAgo} days')`);

  it.each(['clearMinor', 'minor:false'])(
    "refunds once when a moderator's %s releases the flag",
    async (activity) => {
      await paidRequest(1);
      await ruling(activity, { daysAgo: 0.5 });
      expect(await refundDueMinorReviewFees(fakeLedger)).toEqual({
        due: 1,
        refunded: 1,
        failed: 0,
      });
      expect(ledger.refunded).toEqual([prefix()]);
      expect(await refundDueMinorReviewFees(fakeLedger)).toEqual({
        due: 0,
        refunded: 0,
        failed: 0,
      });
    }
  );

  it('refunds once when a minor-queue accept leaves the image unflagged, with no clearMinor row', async () => {
    await paidRequest(1);
    await ruling('minorQueueAccept', { daysAgo: 0.5, details: `'{"minor":false}'` });
    expect(await refundDueMinorReviewFees(fakeLedger)).toEqual({
      due: 1,
      refunded: 1,
      failed: 0,
    });
    expect(ledger.refunded).toEqual([prefix()]);
    expect((await refundDueMinorReviewFees(fakeLedger)).due).toBe(0);
  });

  it("refunds the main app's unblock, whose queue review row lands just before its release", async () => {
    await paidRequest(1);
    await ruling('review', { daysAgo: 0.5001, details: `'{"queue":"minor"}'` });
    await ruling('clearMinor', { daysAgo: 0.5 });
    expect(await refundDueMinorReviewFees(fakeLedger)).toEqual({
      due: 1,
      refunded: 1,
      failed: 0,
    });
  });

  it('a release past the sweep window is refunded by the daily catch-up', async () => {
    await paidRequest(6);
    await ruling('clearMinor', { daysAgo: 5 });
    expect((await refundDueMinorReviewFees(fakeLedger)).due).toBe(0);
    expect(await refundDueMinorReviewFees(fakeLedger, { lookbackDays: 30 })).toEqual({
      due: 1,
      refunded: 1,
      failed: 0,
    });
    expect(ledger.refunded).toEqual([prefix()]);
  });

  it('an unruled request past the sweep band is refunded by the daily catch-up', async () => {
    await paidRequest(20);
    expect((await refundDueMinorReviewFees(fakeLedger)).due).toBe(0);
    expect((await refundDueMinorReviewFees(fakeLedger, { lookbackDays: 30 })).due).toBe(1);
  });

  it('does not refund a kept ruling (a decline)', async () => {
    await paidRequest(1);
    await ruling('minorQueueAccept', { daysAgo: 0.5, details: `'{"minor":true}'` });
    expect((await refundDueMinorReviewFees(fakeLedger)).due).toBe(0);
    expect(ledger.refunded).toEqual([]);
  });

  it('does not refund for a release dated before the request', async () => {
    await paidRequest(0.5);
    await ruling('clearMinor', { daysAgo: 1 });
    expect((await refundDueMinorReviewFees(fakeLedger)).due).toBe(0);
  });

  it('does not refund a declined request when a later release follows', async () => {
    await paidRequest(1.5);
    await ruling('minorQueueAccept', { daysAgo: 1, details: `'{"minor":true}'` });
    await ruling('clearMinor', { daysAgo: 0.5 });
    expect((await refundDueMinorReviewFees(fakeLedger)).due).toBe(0);
  });

  it("does not refund the owner's own unflag, nor a release from the owner's own account", async () => {
    await paidRequest(1);
    await ruling('minor:false', { by: OWNER, daysAgo: 0.5, details: `'{"by":"owner"}'` });
    await ruling('clearMinor', { by: OWNER, daysAgo: 0.4 });
    expect((await refundDueMinorReviewFees(fakeLedger)).due).toBe(0);
  });

  it('does not refund when the owner deletes the image', async () => {
    await paidRequest(15);
    await holder.db.exec(`DELETE FROM "Image" WHERE id = ${IMAGE}`);
    expect((await refundDueMinorReviewFees(fakeLedger)).due).toBe(0);
  });

  it('refunds once a paid request has gone 14 days with no ruling; it stays queued', async () => {
    await paidRequest(13);
    expect((await refundDueMinorReviewFees(fakeLedger)).due).toBe(0);
    await paidRequest(15);
    expect(await refundDueMinorReviewFees(fakeLedger)).toEqual({ due: 1, refunded: 1, failed: 0 });
    expect(await image()).toEqual({ needsReview: 'minor' });
    expect((await refundDueMinorReviewFees(fakeLedger)).due).toBe(0);
  });

  it('does not refund an unruled request whose image was blocked', async () => {
    await paidRequest(15);
    await holder.db.exec(`UPDATE "Image" SET "blockedFor" = 'Moderated' WHERE id = ${IMAGE}`);
    expect((await refundDueMinorReviewFees(fakeLedger)).due).toBe(0);
  });

  it('does not refund an old request a moderator kept', async () => {
    await paidRequest(15);
    await ruling('minorQueueAccept', { daysAgo: 10, details: `'{"minor":true}'` });
    expect((await refundDueMinorReviewFees(fakeLedger)).due).toBe(0);
  });

  it('never refunds a free request, even when released', async () => {
    await requestImageMinorReview({ imageId: IMAGE, userId: OWNER });
    await holder.db.exec(`UPDATE "ModActivity" SET "createdAt" = now() - interval '1 day'`);
    await ruling('clearMinor', { daysAgo: 0.5 });
    expect((await refundDueMinorReviewFees(fakeLedger)).due).toBe(0);
  });

  it('a refund the ledger already holds is marked, not paid again', async () => {
    await paidRequest(1);
    await ruling('clearMinor', { daysAgo: 0.5 });
    // A crash after the refund and before the marker: the ledger has it, the marker does not.
    ledger.refunded.push(prefix());
    expect(await refundDueMinorReviewFees(fakeLedger)).toEqual({ due: 1, refunded: 0, failed: 0 });
    expect(ledger.refunded).toEqual([prefix()]);
    expect((await refundDueMinorReviewFees(fakeLedger)).due).toBe(0);
  });
});
