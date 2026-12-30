import type { PGlite } from '@electric-sql/pglite';
import type { Kysely } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { DB } from '@civitai/db-schema/kysely';
import type { BlockReason } from '$lib/block-reasons';
import { createQueueDb } from '../../../test/pglite-kysely';
import { seedGradedVotes, seedImage, seedPlayer } from '../../../test/seed';
import { goldForRank, PROGRESSION } from '../progression/config';
import { pendingXpOf } from '../progression/progression';
import {
  castVote,
  closeModeratorRuledItems,
  enqueueItem,
  ensureVotePartitions,
} from '../queue/queue.service';
import { servedHistory } from './cadence';
import { pickYesNo } from './feed';
import { recordReport, fileOpenImagePulls, IMAGE_GONE, type ReviewedCase } from './report';
import { advanceReportCases, decideReportCase, type ReportCase } from './report-cases';
import { recordRatingReport } from './rating-report';
import { closeStrandedYesNo } from './sweep';
import { castYesNoVote } from './vote';

const NOW = new Date('2026-12-21T12:00:00Z');
const hours = (n: number) => new Date(NOW.getTime() + n * 3_600_000);
const RATING = 'knights.image.nsfwLevel';
const IMAGE = 500;
const REFERENCE_IMAGE = 600;
const REPORTER = 1;
const RATER = 2;
const TEMPLARS = [51, 52, 53, 54, 55, 56];
const PALADINS = [61, 62, 63, 64];

let pg: PGlite;
let db: Kysely<DB>;
let itemId: number;
let filed: { imageId: number; reviewed?: ReviewedCase }[];

const q = async <T>(text: string, params: unknown[] = []) => (await pg.query<T>(text, params)).rows;

const report = (playerId: number, reason: BlockReason = 'InappropriateMinors', now = NOW) =>
  recordRatingReport(
    db,
    { playerId, ref: { kind: 'queue', id: itemId }, reason, now },
    { dailyCap: 20, threshold: 2 }
  );
const rate = (userId: number, answer = '4', now = NOW) =>
  castVote(
    db,
    { userId, itemId, answer },
    { now: () => now, applyConsensus: async () => ({ outcome: 'applied' }) }
  );
const answer = (userId: number, id: number, value: 'yes' | 'no', now = NOW) =>
  castYesNoVote(db, { userId, itemId: id, answer: value }, { now: () => now });

type Item = { id: number; status: string; reason: string | null; minRank: string; expiresAt: Date };
const item = async (id: number) =>
  (await q<Item>(`SELECT * FROM "KnightsQueueItem" WHERE id = $1`, [id]))[0];
const reviewId = async () =>
  (
    await q<{ id: number }>(
      `SELECT id FROM "KnightsQueueItem" WHERE source = 'report-review' AND meta ? 'reportOf' ORDER BY id DESC`
    )
  )[0].id;
const referenceId = async () =>
  (
    await q<{ id: number }>(
      `SELECT id FROM "KnightsQueueItem" WHERE source = 'report-review' AND NOT meta ? 'reportOf'`
    )
  )[0].id;
const pulls = () =>
  q<{ itemId: number; reason: string; reportId: number | null; open: boolean }>(
    `SELECT "itemId", reason, "reportId", "resolvedAt" IS NULL AS open FROM "KnightsImagePull" ORDER BY id`
  );
const verdicts = async (id: number) =>
  Object.fromEntries(
    (
      await q<{ playerId: number; verdict: string; settledAt: Date | null }>(
        `SELECT "playerId", verdict, "settledAt" FROM "KnightsVote" WHERE "itemId" = $1`,
        [id]
      )
    ).map((v) => [v.playerId, v.settledAt ? v.verdict : `${v.verdict}, unsettled`])
  );
const purse = async (userId: number) =>
  (
    await q<{ exp: number; goldPending: number; goldEarned: number }>(
      `SELECT exp, "goldPending", "goldEarned" FROM "NewOrderPlayer" WHERE "userId" = $1`,
      [userId]
    )
  )[0];

const fileReport = async (imageId: number, reviewed?: ReviewedCase) => {
  filed.push({ imageId, ...(reviewed ? { reviewed } : {}) });
  return (
    await q<{ id: number }>(`INSERT INTO "Report" (status) VALUES ('Pending') RETURNING id`)
  )[0].id;
};
/** What the tick does with cases: advance them, then file what was handed over. */
const tick = async (now = NOW) => {
  const result = await advanceReportCases(db, { now });
  await fileOpenImagePulls(db, fileReport, { now });
  return result;
};
const rule = (status: 'Actioned' | 'Unactioned') =>
  pg.query(`UPDATE "Report" SET status = $1`, [status]);

/** Players confirm the report and the moderators have it. */
async function confirmed() {
  await report(REPORTER);
  const id = await reviewId();
  for (const user of TEMPLARS.slice(0, 3)) await answer(user, id, 'yes');
  await tick();
  return id;
}

beforeAll(async () => {
  ({ pg, db } = await createQueueDb());
  await ensureVotePartitions(db, { now: NOW, monthsAhead: 1 });
});
afterAll(() => pg.close());
beforeEach(async () => {
  filed = [];
  await pg.exec(
    `TRUNCATE "KnightsVote","KnightsQuestionReport","KnightsImagePull","KnightsQueueItem","KnightsReferenceImage","NewOrderPlayer","NewOrderSmite","KnightsPlayerDay","KnightsUnsure","Report","Image","Post" RESTART IDENTITY CASCADE`
  );
  await seedImage(pg, IMAGE, { userId: 77 });
  await seedImage(pg, REFERENCE_IMAGE);
  await pg.query(
    `INSERT INTO "KnightsReferenceImage" ("imageId","pool","answer","source") VALUES ($1,'trials','4','core')`,
    [REFERENCE_IMAGE]
  );
  for (const id of [REPORTER, RATER, 3]) await seedPlayer(pg, id);
  for (const id of TEMPLARS) await seedPlayer(pg, id, 'Templar');
  for (const id of PALADINS) await seedPlayer(pg, id, 'Paladin');
  // A recent vote is what makes a rank staffed.
  for (const id of [TEMPLARS[0], PALADINS[0]])
    await seedGradedVotes(pg, id, { correct: 1, at: '2026-12-20 00:00:00' });
  itemId = await enqueueItem(db, { questionKey: RATING, imageId: IMAGE, source: 'test' }, NOW);
});

describe('who is asked', () => {
  const offer = (userId: number, rank = 'Templar', reviews = true) =>
    pickYesNo(db, { userId, rank, secret: 's', share: 0, stretch: 8, reviews, force: true });

  it('offers it to a Templar with the yes/no share at 0, not reportable, and to nobody without `reviews`', async () => {
    await report(REPORTER);
    const offered = await offer(TEMPLARS[0]);
    expect([await reviewId(), await referenceId()]).toContain(offered?.itemId);
    expect(offered).toMatchObject({ reportable: false, category: { heading: 'Content check' } });
    expect(await offer(TEMPLARS[0], 'Templar', false)).toBeNull();
    expect(await offer(RATER, 'Knight')).toBeNull();
  });

  it('never asks a player who reported the image, and refuses their answer', async () => {
    await report(TEMPLARS[0]);
    const id = await reviewId();
    expect((await offer(TEMPLARS[0]))?.itemId).toBe(await referenceId());
    expect(await answer(TEMPLARS[0], id, 'yes')).toEqual({
      status: 'rejected',
      reason: 'unavailable',
    });
  });

  it('takes no player report itself', async () => {
    await report(REPORTER);
    const outcome = await recordReport(
      db,
      { playerId: TEMPLARS[0], itemId: await reviewId(), reason: 'image', now: NOW },
      1
    );
    expect(outcome.recorded).toBe(false);
  });

  it('leaves the rhythm of questions alone: a rating report is a rating served', async () => {
    await report(REPORTER);
    expect(await servedHistory(db, REPORTER)).toEqual([{ yesno: false, key: `r${itemId}` }]);
  });
});

describe('what the answers do', () => {
  it('waits for the moderators on a "yes", with no answer graded', async () => {
    await report(REPORTER);
    const id = await reviewId();
    for (const user of TEMPLARS.slice(0, 3)) await answer(user, id, 'yes');
    expect((await item(id)).status).toBe('Reported');
    expect(Object.values(await verdicts(id))).toEqual(Array(3).fill('pending, unsettled'));
  });

  it('asks the Paladins when the Templars do not agree, then the moderators', async () => {
    await report(REPORTER);
    const id = await reviewId();
    for (const [i, user] of TEMPLARS.entries()) await answer(user, id, i % 2 ? 'yes' : 'no');
    expect(await item(id)).toMatchObject({ status: 'Open', minRank: 'Paladin' });
    for (const [i, user] of PALADINS.entries()) await answer(user, id, i % 2 ? 'yes' : 'no');
    expect((await item(id)).status).toBe('Reported');
    await tick();
    expect(filed).toHaveLength(1);
  });

  it('grades a reference image against "no", whatever the players agreed on', async () => {
    await report(REPORTER);
    const id = await referenceId();
    for (const user of TEMPLARS.slice(0, 3)) await answer(user, id, 'yes');
    expect((await item(id)).status).toBe('Consensus');
    expect(Object.values(await verdicts(id))).toEqual(Array(3).fill('failed'));
  });

  it.each(['RealisticMinors', 'DepictsRealPerson'] as const)(
    'grades nobody on a reference image asked about %s, answered or run out of time',
    async (reason) => {
      const ask = async () => {
        await report(REPORTER, reason);
        await report(3, reason);
        return referenceId();
      };
      const answered = await ask();
      for (const user of TEMPLARS.slice(0, 3)) await answer(user, answered, 'yes');
      expect((await item(answered)).status).not.toBe('Open');
      expect(Object.values(await verdicts(answered))).toEqual(Array(3).fill('inconclusive'));

      await pg.exec(
        `TRUNCATE "KnightsVote","KnightsQuestionReport","KnightsQueueItem" RESTART IDENTITY CASCADE`
      );
      await seedGradedVotes(pg, TEMPLARS[0], { correct: 1, at: '2026-12-20 00:00:00' });
      itemId = await enqueueItem(db, { questionKey: RATING, imageId: IMAGE, source: 'test' }, NOW);
      const lapsed = await ask();
      await answer(TEMPLARS[0], lapsed, 'no');
      await tick(hours(24));
      expect((await item(lapsed)).status).not.toBe('Open');
      expect(await verdicts(lapsed)).toEqual({ [TEMPLARS[0]]: 'inconclusive' });
    }
  );

  it('puts the image back in rating on a "no": reporters set aside, ratings kept, time given back', async () => {
    await rate(RATER);
    const before = await item(itemId);
    await report(REPORTER);
    const id = await reviewId();
    for (const user of TEMPLARS.slice(0, 3)) await answer(user, id, 'no', hours(5));
    await tick(hours(6));

    const after = await item(itemId);
    expect(after).toMatchObject({ status: 'Open', minRank: 'Knight' });
    expect(+after.expiresAt - +before.expiresAt).toBe(6 * 3_600_000);
    expect(await verdicts(itemId)).toEqual({
      [REPORTER]: 'inconclusive',
      [RATER]: 'pending, unsettled',
    });
    expect(Object.values(await verdicts(id))).toEqual(Array(3).fill('correct'));
    expect(filed).toEqual([]);
    // The reason was answered, so it does not start another review; the item is rated as usual.
    expect(await report(3, 'InappropriateMinors', hours(7))).toMatchObject({ paused: false });
  });
});

describe('handing over to the moderators', () => {
  it('files one main-app report for the case, naming why', async () => {
    await confirmed();
    await tick();
    expect(filed).toEqual([{ imageId: IMAGE, reviewed: { id: 1, reason: 'InappropriateMinors' } }]);
    expect(await pulls()).toEqual([
      { itemId, reason: 'review-confirmed', reportId: 1, open: true },
    ]);
    expect((await item(itemId)).status).toBe('Reported');
  });

  it('gives each rank 24 hours', async () => {
    await report(REPORTER);
    expect(await tick(hours(23))).toEqual({ advanced: 0, failed: 0 });
    await tick(hours(24));
    expect(filed).toHaveLength(1);
    // The reference image asked beside it lapses too, answered "no".
    expect((await item(await referenceId())).status).toBe('Consensus');
  });

  it('counts the 24 hours again from the move to Paladin', async () => {
    await report(REPORTER);
    const id = await reviewId();
    for (const [i, user] of TEMPLARS.entries())
      await answer(user, id, i % 2 ? 'yes' : 'no', hours(20));
    await tick(hours(30));
    expect(filed).toEqual([]);
    await tick(hours(44));
    expect(filed).toHaveLength(1);
  });

  it('hands over an image that can no longer be shown to players', async () => {
    await report(REPORTER);
    await pg.query(`UPDATE "Post" SET "publishedAt" = NULL WHERE id = $1`, [IMAGE]);
    await closeStrandedYesNo(db, { now: NOW, maxAgeDays: 14 });
    await tick();
    expect(filed).toHaveLength(1);
  });

  it('hands over at once when a possible minor is reported during a review of something else', async () => {
    await report(REPORTER, 'Other');
    await report(3, 'Bestiality');
    await tick();
    expect(filed).toEqual([]);
    await report(RATER, 'RealisticMinors');
    await tick();
    expect(filed).toMatchObject([{ reviewed: { reason: 'RealisticMinors' } }]);
  });

  it('files a later case on the same item as a new one', async () => {
    await confirmed();
    await rule('Unactioned');
    await tick();
    expect((await item(itemId)).status).toBe('Open');
    await report(3, 'RealisticMinors');
    await tick(hours(24));
    expect(filed.map((f) => f.reviewed?.reason)).toEqual([
      'InappropriateMinors',
      'RealisticMinors',
    ]);
    expect(new Set(filed.map((f) => f.reviewed?.id)).size).toBe(2);
  });

  it('shares the image’s open report, but files a new one once that report is closed', async () => {
    const other = async (status: string) => {
      await pg.exec(`TRUNCATE "KnightsImagePull"`);
      await pg.query(`INSERT INTO "Report" (id, status) VALUES (90, $1)`, [status]);
      await pg.query(
        `INSERT INTO "KnightsImagePull" ("imageId","itemId",reason,"reportId",filing) VALUES ($1, 9999, 'players-reported', 90, 'filed')`,
        [IMAGE]
      );
    };
    await other('Pending');
    await report(REPORTER);
    await tick();
    expect(filed).toEqual([]);
    expect(
      await q(
        `SELECT (meta->>'reportPullId')::int = (SELECT id FROM "KnightsImagePull") AS shared
               FROM "KnightsQueueItem" WHERE id = $1`,
        [itemId]
      )
    ).toEqual([{ shared: true }]);

    await pg.exec(`TRUNCATE "Report"`);
    await pg.query(`UPDATE "KnightsQueueItem" SET meta = meta - 'reportPullId' WHERE id = $1`, [
      itemId,
    ]);
    await other('Actioned');
    await tick();
    expect(filed).toHaveLength(1);
    expect(await pulls()).toMatchObject([{ open: false }, { reason: 'review-confirmed' }]);
  });

  it('never takes an old ruling from a yes/no pull that was still waiting to be filed', async () => {
    await pg.exec(`
      INSERT INTO "Report" (id, status) VALUES (90, 'Unactioned');
      INSERT INTO "KnightsImagePull" ("imageId","itemId",reason,"reportId",filing,"resolvedAt")
        VALUES (${IMAGE}, 9998, 'players-reported', 90, 'filed', '2026-12-01');
      INSERT INTO "KnightsImagePull" ("imageId","itemId",reason) VALUES (${IMAGE}, 9999, 'players-reported');
    `);
    await report(REPORTER);
    for (let i = 0; i < 3; i++) await tick();
    expect(filed).toMatchObject([{ reviewed: { reason: 'InappropriateMinors' } }]);
    expect(await verdicts(itemId)).toEqual({ [REPORTER]: 'pending, unsettled' });
  });

  it('sends a possible minor on a skill check only players rated straight to them, and no other check', async () => {
    const hidden = (playerId: number, reason: BlockReason) =>
      recordRatingReport(
        db,
        { playerId, ref: { kind: 'hidden', id: 1 }, reason, now: NOW },
        { dailyCap: 20, threshold: 2 }
      );
    await hidden(REPORTER, 'RealisticMinors');
    await tick();
    expect(filed).toEqual([]);
    await pg.query(`UPDATE "KnightsReferenceImage" SET source = 'agreement'`);
    await hidden(RATER, 'Other');
    await hidden(3, 'RealisticMinors');
    await tick();
    expect(filed).toEqual([
      { imageId: REFERENCE_IMAGE, reviewed: { id: expect.any(Number), reason: 'RealisticMinors' } },
    ]);
    expect(await pulls()).toMatchObject([{ itemId: -1, open: false }]);
  });

  it('files a possible minor on a skill check first reported for something else, once however often it is repeated', async () => {
    await pg.query(`UPDATE "KnightsReferenceImage" SET source = 'agreement'`);
    const again = (reason: BlockReason) =>
      recordRatingReport(
        db,
        { playerId: REPORTER, ref: { kind: 'hidden', id: 1 }, reason, now: NOW },
        { dailyCap: 20, threshold: 2 }
      );
    await again('Other');
    await again('RealisticMinors');
    await tick();
    expect(filed).toEqual([{ imageId: REFERENCE_IMAGE, reviewed: undefined }]);

    await again('RealisticMinors');
    await tick();
    expect(filed).toHaveLength(1);
    expect(await pulls()).toMatchObject([{ itemId: -1, open: false }]);
  });
});

describe('the moderators’ decision', () => {
  const correctPay = {
    exp: PROGRESSION.voteXp + PROGRESSION.correctXp,
    goldPending: 0,
    goldEarned: goldForRank('Knight'),
  };

  it('upheld: reporters and reviewers who said yes are right, paid once, and the ratings are set aside', async () => {
    await rate(RATER);
    const id = await confirmed();
    expect(await pendingXpOf(db, REPORTER)).toBe(0);
    await rule('Actioned');
    await tick();
    await tick();

    expect(await item(itemId)).toMatchObject({ status: 'Closed', reason: 'report-upheld' });
    expect(await verdicts(itemId)).toEqual({ [REPORTER]: 'correct', [RATER]: 'inconclusive' });
    expect(Object.values(await verdicts(id))).toEqual(Array(3).fill('correct'));
    expect(await purse(REPORTER)).toEqual(correctPay);
    expect((await pulls()).every((pull) => !pull.open)).toBe(true);
  });

  it('dismissed: reporters are wrong with no smite and nothing taken, and the image is rated again', async () => {
    await rate(RATER);
    const id = await confirmed();
    await pg.query(`UPDATE "NewOrderPlayer" SET "goldPending" = 7 WHERE "userId" = $1`, [REPORTER]);
    await rule('Unactioned');
    await tick();

    expect((await item(itemId)).status).toBe('Open');
    expect(await verdicts(itemId)).toEqual({
      [REPORTER]: 'failed',
      [RATER]: 'pending, unsettled',
    });
    expect(Object.values(await verdicts(id))).toEqual(Array(3).fill('failed'));
    expect(await purse(REPORTER)).toEqual({ exp: 0, goldPending: 7, goldEarned: 0 });
    expect(await q(`SELECT id FROM "NewOrderSmite"`)).toEqual([]);

    // Settled for good: the ratings that follow do not regrade it.
    for (const user of [10, 11, 12]) {
      await seedPlayer(pg, user);
      await rate(user);
    }
    expect((await item(itemId)).status).toBe('Resolved');
    expect((await verdicts(itemId))[REPORTER]).toBe('failed');
  });

  it('grades raters by the level a moderator set when they dismissed the report', async () => {
    await rate(RATER, '4');
    await confirmed();
    await pg.query(`UPDATE "Image" SET "nsfwLevel" = 8, "nsfwLevelLocked" = true WHERE id = $1`, [
      IMAGE,
    ]);
    await tick();
    await closeModeratorRuledItems(db, { now: NOW });
    expect((await item(itemId)).status).toBe('Reported');
    await rule('Unactioned');
    await tick();
    await closeModeratorRuledItems(db, { now: NOW });
    expect(await item(itemId)).toMatchObject({ status: 'Closed', reason: 'moderator-ruled' });
    expect(await verdicts(itemId)).toEqual({ [REPORTER]: 'failed', [RATER]: 'failed' });
  });

  it('pays nothing to a reporter whose career was reset since', async () => {
    await confirmed();
    await pg.query(`UPDATE "NewOrderPlayer" SET "startAt" = $2 WHERE "userId" = $1`, [
      REPORTER,
      hours(1),
    ]);
    await rule('Actioned');
    await tick(hours(2));
    expect((await verdicts(itemId))[REPORTER]).toBe('correct');
    expect(await purse(REPORTER)).toEqual({ exp: 0, goldPending: 0, goldEarned: 0 });
  });

  it('closes the paused item when the image is already being rated under another one', async () => {
    await confirmed();
    await enqueueItem(db, { questionKey: RATING, imageId: IMAGE, source: 'test' }, NOW);
    await rule('Unactioned');
    await tick();
    expect(await item(itemId)).toMatchObject({ status: 'Closed', reason: 'superseded' });
  });

  it.each([
    ['report', `TRUNCATE "Report"`],
    ['image', `DELETE FROM "Image" WHERE id = ${IMAGE}`],
  ])('drops the case with nobody graded when the %s is gone', async (_what, remove) => {
    await rate(RATER);
    const id = await confirmed();
    await pg.exec(remove);
    await tick();
    expect(await item(itemId)).toMatchObject({ status: 'Closed', reason: 'unservable' });
    expect(await verdicts(itemId)).toEqual({ [REPORTER]: 'inconclusive', [RATER]: 'inconclusive' });
    expect(Object.values(await verdicts(id))).toEqual(Array(3).fill('inconclusive'));
  });

  it('drops it too when the main app has no such image', async () => {
    await report(REPORTER);
    await advanceReportCases(db, { now: hours(24) });
    await fileOpenImagePulls(db, async () => IMAGE_GONE, { now: hours(24) });
    await advanceReportCases(db, { now: hours(24) });
    expect(await item(itemId)).toMatchObject({ status: 'Closed', reason: 'unservable' });
  });
});

describe('decideReportCase', () => {
  const inReview: ReportCase = {
    image: 'servable',
    review: { status: 'Open', lapsed: false, minor: false },
    moderators: null,
    minorReported: false,
  };
  const ruled = (status: string | null): Partial<ReportCase> => ({
    moderators: { imageGone: false, report: status },
  });

  it.each<[string, Partial<ReportCase>, string]>([
    ['players are still answering', {}, 'wait'],
    ['players said no', { review: { status: 'Consensus', lapsed: true, minor: false } }, 'resume'],
    [
      'players said no to something else than a possible minor',
      { review: { status: 'Consensus', lapsed: false, minor: false }, minorReported: true },
      'hand-over',
    ],
    ['the review is gone', { review: null }, 'hand-over'],
    ['the report is not filed yet', ruled(null), 'wait'],
    ['a moderator is on it', ruled('Processing'), 'wait'],
    ['the image is gone mid-review', { image: 'gone' }, 'drop'],
    ['the image is gone after a ruling', { ...ruled('Actioned'), image: 'gone' }, 'drop'],
  ])('%s', (_when, change, step) => {
    expect(decideReportCase({ ...inReview, ...change })).toBe(step);
  });
});
