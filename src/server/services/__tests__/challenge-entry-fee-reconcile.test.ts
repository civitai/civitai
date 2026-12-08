import { readFileSync } from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { describe, expect, it } from 'vitest';
import { classifyEntryFees } from '~/server/services/challenge-entry-fee-reconcile.service';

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
    await db.exec(
      readFileSync(
        path.resolve(
          __dirname,
          '../../../../packages/civitai-db-schema/prisma/migrations/20280111120000_challenge_entry_fee/migration.sql'
        ),
        'utf8'
      )
    );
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
