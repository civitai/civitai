import { readFileSync } from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { pgliteKysely } from '~/__tests__/pglite-kysely';
import {
  backfillChallengeEntryFees,
  classifyEntryFees,
} from '~/server/services/challenge-entry-fee-reconcile.service';

const migrationSql = () =>
  readFileSync(
    path.resolve(
      __dirname,
      '../../../../packages/civitai-db-schema/prisma/migrations/20280111120000_challenge_entry_fee/migration.sql'
    ),
    'utf8'
  );
const pg = vi.hoisted(() => ({ db: null as unknown as PGlite }));
vi.mock('~/server/db/kyselyDb', () => {
  const db = pgliteKysely(() => pg.db);
  return { kyselyRead: db, kyselyWrite: db };
});

// The reconcile's candidate list (civitai/civitai#11969 follow-up): a fee paid in full with no entry
// is a candidate, and what is known about a withdrawal decides its verdict.
const challenge = { id: 5, status: 'Completed', collectionId: 50 };
const leg = (kind: 'house' | 'fee', imageId: number, challengeId = 5) => ({
  transactionId: `${kind}-${challengeId}-${imageId}`,
  externalTransactionId: `challenge-entry-${kind}-${challengeId}-${imageId}`,
  accountId: 9,
});
const paid = (imageId: number, over: { entryRemovedAt?: Date; backfilled?: boolean } = {}) => ({
  imageId,
  userId: 42,
  entryRemovedAt: over.entryRemovedAt ?? null,
  backfilled: over.backfilled ?? false,
});

describe('classifyEntryFees', () => {
  it('classifies each fully paid image with no entry by what is known about a withdrawal', () => {
    const images = [1, 2, 3, 4];
    const result = classifyEntryFees({
      challenge,
      houseLegs: images.map((i) => leg('house', i)),
      poolLegs: images.map((i) => leg('fee', i)),
      refundedPoolTransactionIds: new Set(),
      enteredImageIds: new Set(),
      paidRows: [paid(2), paid(3, { entryRemovedAt: new Date() }), paid(4, { backfilled: true })],
    });
    expect(result.map((c) => [c.imageId, c.verdict, c.withdrawal])).toEqual([
      [1, 'charge-threw', 'ruled-out'],
      [2, 'paid-never-entered', 'ruled-out'],
      [3, 'withdrawn', 'proven'],
      [4, 'cannot-tell', 'unknown'],
    ]);
    expect(result[0]).toMatchObject({
      houseTransactionId: 'house-5-1',
      poolTransactionId: 'fee-5-1',
    });
  });

  it('leaves out entered images, refunded pool legs, house-only images and other challenges', () => {
    const result = classifyEntryFees({
      challenge,
      houseLegs: [leg('house', 1), leg('house', 2), leg('house', 3), leg('house', 4, 55)],
      poolLegs: [leg('fee', 1), leg('fee', 2), leg('fee', 4, 55)],
      refundedPoolTransactionIds: new Set(['fee-5-2']),
      enteredImageIds: new Set([1]),
      paidRows: [],
    });
    expect(result).toEqual([]);
  });
});

describe('the removal stamp (migration 20280111120000_challenge_entry_fee)', () => {
  it('stamps a paid entry when its row is deleted, by any statement, and nothing else', async () => {
    const db = new PGlite();
    await db.exec(`
      CREATE TABLE "Challenge" (id int PRIMARY KEY, "prizePool" int NOT NULL DEFAULT 0);
      CREATE TABLE "CollectionItem" (id serial PRIMARY KEY, "collectionId" int, "imageId" int);
    `);
    await db.exec(migrationSql());
    await db.exec(`
      INSERT INTO "Challenge" (id) VALUES (5);
      INSERT INTO "ChallengeEntryFee" ("challengeId", "imageId", "collectionId", "userId")
        VALUES (5, 1, 50, 42), (5, 2, 50, 42);
      INSERT INTO "CollectionItem" ("collectionId", "imageId") VALUES (50, 1), (50, 2), (60, 2), (50, NULL);
      DELETE FROM "CollectionItem" WHERE "collectionId" = 60 OR "imageId" IS NULL OR "imageId" = 1;
    `);
    const { rows } = await db.query<{ imageId: number; removed: boolean }>(
      `SELECT "imageId", "entryRemovedAt" IS NOT NULL AS removed FROM "ChallengeEntryFee" ORDER BY "imageId"`
    );
    expect(rows).toEqual([
      { imageId: 1, removed: true },
      { imageId: 2, removed: false },
    ]);
    await db.close();
  });
});

describe('backfillChallengeEntryFees', () => {
  // The Buzz ledger, reached over HTTP: the legs each prefix lists, and the transactions (charges
  // and refunds) a lookup by external id finds.
  const listed = new Map<string, { transactionId: string; externalTransactionId: string }[]>();
  const transactions = new Map<string, { fromAccountId: number; details?: unknown }>();
  const legOf = (kind: 'house' | 'fee', imageId: number) => {
    const externalTransactionId = `challenge-entry-${kind}-5-${imageId}`;
    const transactionId = `${kind}-5-${imageId}`;
    const prefix = `challenge-entry-${kind}-5-`;
    listed.set(prefix, [...(listed.get(prefix) ?? []), { transactionId, externalTransactionId }]);
    transactions.set(externalTransactionId, { fromAccountId: 40 + imageId });
    return transactionId;
  };
  const recorded = async () =>
    (
      await pg.db.query<{ imageId: number; userId: number; backfilled: boolean }>(
        `SELECT "imageId", "userId", backfilled FROM "ChallengeEntryFee" ORDER BY "imageId"`
      )
    ).rows;
  const backfill = (write: boolean) =>
    backfillChallengeEntryFees({ id: 5, collectionId: 50 }, { write });

  beforeAll(async () => {
    pg.db = new PGlite();
    await pg.db.exec(`
      CREATE TABLE "Challenge" (id int PRIMARY KEY, "prizePool" int NOT NULL DEFAULT 0);
      CREATE TABLE "CollectionItem" (id serial PRIMARY KEY, "collectionId" int, "imageId" int);
    `);
    await pg.db.exec(migrationSql());
    await pg.db.exec(`INSERT INTO "Challenge" (id) VALUES (5)`);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const u = new URL(String(url));
        const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
        if (u.pathname.endsWith('/multi-transactions')) {
          const prefix = u.searchParams.get('externalTransactionIdPrefix') ?? '';
          return json(
            (listed.get(prefix) ?? []).map((leg) => ({
              ...leg,
              accountType: 'yellow',
              accountId: 0,
              amount: 75,
            }))
          );
        }
        const externalId = decodeURIComponent(u.pathname.split('/transactions/')[1] ?? '');
        const found = transactions.get(externalId);
        if (!found) return new Response(null, { status: 404 });
        return json({
          date: '2026-12-08T00:00:00Z',
          type: 'Purchase',
          fromAccountId: found.fromAccountId,
          toAccountId: 0,
          fromAccountType: 'yellow',
          toAccountType: 'yellow',
          amount: 75,
          details: found.details,
        });
      })
    );
    legOf('house', 1);
    legOf('fee', 1); // paid in full
    legOf('house', 2); // house leg only
    legOf('fee', 4); // pool leg only
    legOf('house', 3);
    const refunded = legOf('fee', 3); // pool leg refunded
    transactions.set(`refund-${refunded}`, { fromAccountId: 0 });
    // Paid in full by the new charge code, which has not recorded it yet: its pool credit is owed.
    legOf('house', 5);
    legOf('fee', 5);
    transactions.set('challenge-entry-fee-5-5', {
      fromAccountId: 45,
      details: { recordsPaid: true },
    });
  }, 60_000);
  afterEach(async () => {
    await pg.db.exec(`DELETE FROM "ChallengeEntryFee"`);
  });

  it('counts only images paid in full, and inserts nothing without write', async () => {
    expect(await backfill(false)).toBe(1);
    expect(await recorded()).toEqual([]);
  });

  it('records each image paid in full once, with its payer, however often it runs', async () => {
    expect(await backfill(true)).toBe(1);
    expect(await backfill(true)).toBe(0);
    expect(await recorded()).toEqual([{ imageId: 1, userId: 41, backfilled: true }]);
    expect(
      (await pg.db.query<{ prizePool: number }>(`SELECT "prizePool" FROM "Challenge"`)).rows[0]
    ).toEqual({ prizePool: 0 });
  });
});
