import type { PGlite } from '@electric-sql/pglite';
import type { Kysely } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { DB } from '@civitai/db-schema/kysely';
import type { BlockReason } from '$lib/block-reasons';
import { createQueueDb } from '../../../test/pglite-kysely';
import { seedGradedVotes, seedImage, seedPlayer } from '../../../test/seed';
import { castVote, ensureVotePartitions, enqueueItem } from '../queue/queue.service';
import { creditLateJudgment } from '../queue/vote-record';
import { recordRatingReport, reportsToday, reviewIdOf } from './rating-report';

const NOW = new Date('2026-12-21T12:00:00Z');
const RATING = 'knights.image.nsfwLevel';
const IMAGE = 500;
const REFERENCE_IMAGE = 600;
const SETTINGS = { dailyCap: 20, threshold: 2 };

let pg: PGlite;
let db: Kysely<DB>;
let itemId: number;

const report = (
  playerId: number,
  reason: BlockReason = 'Other',
  { id = itemId, kind = 'queue' as 'queue' | 'hidden', now = NOW, settings = SETTINGS } = {}
) => recordRatingReport(db, { playerId, ref: { kind, id }, reason, now }, settings);

const vote = (userId: number, answer = '4') =>
  castVote(
    db,
    { userId, itemId, answer },
    { now: () => NOW, applyConsensus: async () => ({ outcome: 'applied' }) }
  );

type Item = { id: number; status: string; imageId: number; minRank: string; meta: unknown };
const items = async (where = '') =>
  (
    await pg.query<Item & { externalId: string | null; prompt: string | null }>(
      `SELECT id, status, "imageId", "minRank", meta, "externalId", prompt FROM "KnightsQueueItem" ${where} ORDER BY id`
    )
  ).rows;
const ratingStatus = async () => (await items(`WHERE id = ${itemId}`))[0].status;
const reviews = () => items(`WHERE source = 'report-review' AND meta ? 'reportOf'`);
const reportRows = async () =>
  (await pg.query(`SELECT "playerId", "itemId", counted FROM "KnightsQuestionReport" ORDER BY id`))
    .rows;
const ledger = async (playerId: number) =>
  (
    await pg.query(
      `SELECT answer, "blockReason", weight, gold, xp, verdict FROM "KnightsVote" WHERE "playerId" = $1 AND "imageId" = $2`,
      [playerId, IMAGE]
    )
  ).rows;

beforeAll(async () => {
  ({ pg, db } = await createQueueDb());
  await ensureVotePartitions(db, { now: NOW, monthsAhead: 1 });
});
afterAll(() => pg.close());
beforeEach(async () => {
  await pg.exec(
    `TRUNCATE "KnightsVote","KnightsQuestionReport","KnightsImagePull","KnightsQueueItem","KnightsReferenceImage","NewOrderPlayer","NewOrderSmite","KnightsPlayerDay","Image","Post" RESTART IDENTITY CASCADE`
  );
  await seedImage(pg, IMAGE, { userId: 77 });
  await seedImage(pg, REFERENCE_IMAGE);
  await pg.query(
    `INSERT INTO "KnightsReferenceImage" ("imageId","pool","answer","source") VALUES ($1,'trials','4','core')`,
    [REFERENCE_IMAGE]
  );
  for (const id of [1, 2, 3, 77]) await seedPlayer(pg, id);
  // A recent vote is what makes a rank staffed.
  for (const [id, rank] of [
    [50, 'Templar'],
    [60, 'Paladin'],
  ] as const) {
    await seedPlayer(pg, id, rank);
    await seedGradedVotes(pg, id, { correct: 1, at: '2026-12-20 00:00:00' });
  }
  itemId = await enqueueItem(db, { questionKey: RATING, imageId: IMAGE, source: 'test' }, NOW);
});

describe('recordRatingReport', () => {
  it('stores one report that decides and pays nothing, and leaves the item open', async () => {
    expect(await report(1)).toEqual({ status: 'recorded', paused: false });
    expect(await ratingStatus()).toBe('Open');
    expect(await reviews()).toEqual([]);
    expect(await ledger(1)).toEqual([
      { answer: '32', blockReason: 'Other', weight: 0, gold: 0, xp: 0, verdict: 'pending' },
    ]);
  });

  it('pauses the item at the second report and asks Templars, without saying it was reported', async () => {
    await report(1);
    expect(await report(2, 'Bestiality')).toEqual({ status: 'recorded', paused: true });
    expect(await ratingStatus()).toBe('Reported');
    const [review, ...rest] = await reviews();
    expect(rest).toEqual([]);
    expect(review).toMatchObject({
      status: 'Open',
      imageId: IMAGE,
      minRank: 'Templar',
      externalId: reviewIdOf(itemId, 'Other'),
    });
    expect(review.prompt).not.toMatch(/report/i);
  });

  it('mixes in one reference image with the same question', async () => {
    await report(1, 'InappropriateMinors');
    const asked = await items(`WHERE source = 'report-review'`);
    expect(asked.map((item) => item.imageId).sort()).toEqual([IMAGE, REFERENCE_IMAGE]);
    expect(new Set(asked.map((item) => item.prompt)).size).toBe(1);
  });

  it.each(['InappropriateMinors', 'RealisticMinors'] as const)(
    'starts a review on one report of %s',
    async (reason) => {
      expect(await report(1, reason)).toEqual({ status: 'recorded', paused: true });
      expect((await reviews())[0].externalId).toBe(reviewIdOf(itemId, reason));
    }
  );

  it('asks about the possible minor when an earlier report gave another reason', async () => {
    await report(1);
    await report(2, 'RealisticMinors');
    expect((await reviews()).map((r) => r.externalId)).toEqual([
      reviewIdOf(itemId, 'RealisticMinors'),
    ]);
  });

  it('asks about the next reason when the first one was already reviewed', async () => {
    const reviewed = async (reason: BlockReason) =>
      pg.query(
        `INSERT INTO "KnightsQueueItem" ("questionKey","imageId",source,status,"minRank","votesNeeded","externalId") VALUES ('knights.yesno.content_check',$1,'report-review','Consensus','Templar',3,$2)`,
        [IMAGE, reviewIdOf(itemId, reason)]
      );
    await reviewed('Other');
    await reviewed('InappropriateMinors');
    await report(1, 'InappropriateMinors');
    expect(await report(2, 'Other')).toMatchObject({ paused: false });
    expect(await report(3, 'RealisticMinors')).toMatchObject({ paused: true });
    expect(await ratingStatus()).toBe('Reported');
  });

  it('stores the first ledger row of a month that has no partition yet', async () => {
    // The owner's function creates a month near the real one only.
    const real = new Date();
    const at = new Date(Date.UTC(real.getUTCFullYear(), real.getUTCMonth() + 3, 5));
    const month = `${at.getUTCFullYear()}_${String(at.getUTCMonth() + 1).padStart(2, '0')}`;
    await pg.exec(`DROP TABLE IF EXISTS "KnightsVote_${month}"`);
    expect(await report(1, 'Other', { now: at })).toMatchObject({ status: 'recorded' });
    expect(await ledger(1)).toHaveLength(1);
  });

  it('starts at Paladin for an item already past the Knights', async () => {
    await pg.query(`UPDATE "KnightsQueueItem" SET "minRank" = 'Templar' WHERE id = $1`, [itemId]);
    await report(1, 'InappropriateMinors');
    expect((await reviews())[0].minRank).toBe('Paladin');
  });

  it('leaves the review to the moderators when no Templar or Paladin plays', async () => {
    await pg.exec(`DELETE FROM "KnightsVote" WHERE "playerId" IN (50, 60)`);
    await report(1, 'InappropriateMinors');
    expect(await ratingStatus()).toBe('Reported');
    expect((await reviews())[0].status).toBe('Reported');
  });

  it('opens one review when two reports arrive together', async () => {
    const outcomes = await Promise.all([report(1), report(2)]);
    expect(outcomes.filter((o) => o.status === 'recorded' && o.paused)).toHaveLength(1);
    expect(await reviews()).toHaveLength(1);
  });

  it('ignores a repeat, a report after a vote, a vote after a report, and the uploader', async () => {
    await report(1);
    expect(await report(1)).toEqual({ status: 'ignored' });
    expect(await vote(1)).toMatchObject({ status: 'rejected', reason: 'already-voted' });
    await vote(2);
    expect(await report(2)).toEqual({ status: 'ignored' });
    expect(await report(77)).toEqual({ status: 'ignored' });
    expect(await reportRows()).toHaveLength(1);
  });

  it('keeps a report on an item already paused, and records nothing on a settled one', async () => {
    await report(1, 'InappropriateMinors');
    expect(await report(2)).toEqual({ status: 'recorded', paused: false });
    await pg.query(`UPDATE "KnightsQueueItem" SET status = 'Closed' WHERE id = $1`, [itemId]);
    expect(await report(3)).toEqual({ status: 'ignored' });
    expect(await reportRows()).toHaveLength(2);
  });

  it('stores a player due a reset without counting their report', async () => {
    for (let i = 0; i < 3; i++)
      await pg.query(
        `INSERT INTO "NewOrderSmite" ("targetPlayerId","givenById","size","remaining") VALUES (1, 1, 1, 1)`
      );
    expect(await report(1, 'InappropriateMinors')).toEqual({ status: 'recorded', paused: false });
    expect(await ratingStatus()).toBe('Open');
  });

  it('refuses a report over the daily cap until midnight UTC, skill checks included', async () => {
    const settings = { dailyCap: 1, threshold: 2 };
    expect(await report(1, 'Other', { kind: 'hidden', id: 1, settings })).toEqual({
      status: 'recorded',
      paused: false,
    });
    expect(await reportsToday(db, 1, NOW)).toBe(1);
    expect(await report(1, 'Other', { settings })).toEqual({ status: 'limited' });
    expect(await ledger(1)).toEqual([]);
    const tomorrow = new Date('2026-12-22T00:00:00Z');
    expect(await report(1, 'Other', { settings, now: tomorrow })).toMatchObject({
      status: 'recorded',
    });
  });

  it('stores a skill check report even on an image the player judged, and pauses nothing', async () => {
    await pg.query(`UPDATE "KnightsReferenceImage" SET "imageId" = $1`, [IMAGE]);
    await vote(1);
    expect(await report(1, 'InappropriateMinors', { kind: 'hidden', id: 1 })).toEqual({
      status: 'recorded',
      paused: false,
    });
    expect(await reportRows()).toEqual([{ playerId: 1, itemId: -1, counted: false }]);
    expect(await ledger(1)).toHaveLength(1);
    expect(await ratingStatus()).toBe('Open');
  });

  it('never grades a waiting report by the raters’ consensus', async () => {
    await report(1);
    for (const id of [10, 11, 12, 13]) {
      await seedPlayer(pg, id);
      await vote(id);
    }
    expect(await ratingStatus()).toBe('Resolved');
    expect(await ledger(1)).toMatchObject([{ verdict: 'inconclusive' }]);
    expect(await ledger(10)).toMatchObject([{ verdict: 'correct' }]);
  });

  it('writes no late judgment on a paused item, so the player can rate it once it resumes', async () => {
    await report(1, 'InappropriateMinors');
    expect(await creditLateJudgment(db, { userId: 2, itemId, answer: '4', now: NOW })).toBe(false);
    expect(await ledger(2)).toEqual([]);
  });
});
