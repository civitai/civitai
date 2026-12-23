import { PGlite as PGliteClass, type PGlite } from '@electric-sql/pglite';
import type { Kysely } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DB } from '@civitai/db-schema/kysely';
import { counterValue } from '../../../test/metrics';
import { createQueueDb } from '../../../test/pglite-kysely';
import { seedImage, seedPlayer } from '../../../test/seed';
import { ledgerOf } from '../progression/progression';
import { PROGRESSION } from '../progression/config';
import { ensureVotePartitions } from '../queue/queue.service';
import { SMITES } from '../smites/config';
import { activeSmiteCount } from '../smites/smites.service';
import { DEFAULT_HIDDEN_CHECKS } from './config';
import { answerHiddenCheck, readHiddenNotices } from './hidden.service';
import { closeNotice, SHIELD_NOTICE, SMITE_NOTICE, SMITE_REASON, warningNotice } from './notices';

const WARNING = { title: warningNotice(null, '').title };
import { logToAxiom } from '../axiom';
import { gradeHiddenVotes, PARDON_REASON, pardonSmitesOf, settleHiddenChecks } from './settle';

const Q = 'knights.image.nsfwLevel';
const NOW = new Date('2026-12-15T12:00:00Z');
const settings = { ...DEFAULT_HIDDEN_CHECKS, settleDelayMinutes: 30 };
const minutes = (m: number, from = NOW) => new Date(from.getTime() + m * 60_000);

vi.mock('../axiom', () => ({ logToAxiom: vi.fn() }));

let pg: PGlite;
let db: Kysely<DB>;
const resetPlayer = vi.fn<(id: number) => Promise<void>>(async () => undefined);
const mirror = vi.fn(async () => undefined);

beforeAll(async () => {
  ({ pg, db } = await createQueueDb());
  await ensureVotePartitions(db, { now: NOW, monthsAhead: 1 });
});
afterAll(() => pg.close());
beforeEach(async () => {
  vi.restoreAllMocks();
  resetPlayer.mockReset();
  resetPlayer.mockResolvedValue(undefined);
  await pg.exec(
    `TRUNCATE "KnightsReferenceImage","KnightsVote","KnightsPlayerDay","KnightsPlayer","NewOrderPlayer","NewOrderSmite","Image","Post" RESTART IDENTITY CASCADE`
  );
});

/**
 * When a check entered the pool. Pinned before every vote fixture below: left to the column's `CURRENT_TIMESTAMP`
 * default it follows the real clock, and once that passes the fixtures' dates the tallies stop counting their votes.
 */
const HARVESTED_AT = '2026-12-13 00:00:00';

async function reference(imageId: number, answer = '4') {
  await seedImage(pg, imageId, { nsfwLevel: Number(answer) });
  const row = await pg.query<{ id: number }>(
    `INSERT INTO "KnightsReferenceImage" ("imageId","pool","answer","source","questionKey","harvestedAt") VALUES ($1,'hiddenCheck',$2,'harvested',$3,$4) RETURNING id`,
    [imageId, answer, Q, HARVESTED_AT]
  );
  return row.rows[0].id;
}
const answer = (userId: number, referenceId: number, value: string, at = NOW) =>
  answerHiddenCheck(db, { userId, referenceId, answer: value }, { now: () => at });
const settle = (at: Date) =>
  settleHiddenChecks(db, { now: at, settings, resetPlayer, mirrorXp: mirror as never });
/** Active smites on player 1 with these `remaining`, all written at `at`. */
const smitesAt = (at: Date, ...remaining: number[]) =>
  pg.query(
    `INSERT INTO "NewOrderSmite" ("targetPlayerId","remaining","createdAt") SELECT 1, r, $1 FROM unnest($2::int[]) r`,
    [at.toISOString(), remaining]
  );
const player = async (id: number) =>
  (
    await pg.query<{ exp: number; goldPending: number; goldEarned: number }>(
      `SELECT exp, "goldPending", "goldEarned" FROM "NewOrderPlayer" WHERE "userId"=$1`,
      [id]
    )
  ).rows[0];
const vote = async (id: number) =>
  (
    await pg.query<{
      verdict: string;
      settledAt: Date | null;
      consequence: string | null;
      gold: number;
    }>(
      `SELECT verdict, "settledAt", consequence, gold FROM "KnightsVote" WHERE "playerId"=$1 ORDER BY "createdAt"`,
      [id]
    )
  ).rows;
const smites = async (id: number) =>
  (
    await pg.query<{ size: number; givenById: number; reason: string }>(
      `SELECT size, "givenById", reason FROM "NewOrderSmite" WHERE "targetPlayerId"=$1 AND "cleansedAt" IS NULL`,
      [id]
    )
  ).rows;

/** A player with no keeper row starts with a shield, which would block the smites these tests expect. */
const holdShields = (id: number, n: number) =>
  pg.query(
    `INSERT INTO "KnightsPlayer" ("playerId", shields, "shieldWeek") VALUES ($1, $2, '2026-12-14')`,
    [id, n]
  );

describe('grading hidden checks', () => {
  it('leaves a check pending until its delay has passed', async () => {
    await seedPlayer(pg, 1);
    await answer(1, await reference(10), '4');
    expect(await settle(minutes(29))).toMatchObject({ graded: 0 });
    expect((await vote(1))[0]).toMatchObject({ verdict: 'pending', settledAt: null });
  });

  it('pays a right answer like a correct vote: bulk XP, pending gold earned, and the accuracy ledger', async () => {
    await seedPlayer(pg, 1);
    const votesBefore = await counterValue('knights_votes_total', { kind: 'hidden_check' });
    await answer(1, await reference(10), '4');
    const before = await player(1);
    expect(before.goldPending).toBeGreaterThan(0);
    const gradedBefore = await counterValue('knights_hidden_checks_graded_total', {
      verdict: 'correct',
      source: 'harvested',
    });
    const goldBefore = await counterValue('knights_gold_earned_total', { source: 'hidden_check' });

    expect(await settle(minutes(31))).toMatchObject({ graded: 1, failed: 0 });

    expect(await counterValue('knights_votes_total', { kind: 'hidden_check' })).toBe(
      votesBefore + 1
    );
    expect(
      await counterValue('knights_hidden_checks_graded_total', {
        verdict: 'correct',
        source: 'harvested',
      })
    ).toBe(gradedBefore + 1);
    expect(await counterValue('knights_gold_earned_total', { source: 'hidden_check' })).toBe(
      goldBefore + before.goldPending
    );

    const after = await player(1);
    expect(after.exp).toBe(before.exp + PROGRESSION.correctXp);
    expect(after.goldPending).toBe(0);
    expect(after.goldEarned).toBe(before.goldPending);
    expect((await vote(1))[0]).toMatchObject({ verdict: 'correct', consequence: null });
    expect(await ledgerOf(db, 1)).toEqual({ correct: 1, graded: 1 });
    expect(mirror).toHaveBeenCalledWith([{ playerId: 1, xp: PROGRESSION.correctXp }]);
  });

  it('works smites off on a right answer, as a correct queue vote does', async () => {
    await seedPlayer(pg, 1);
    await smitesAt(minutes(-1), 5, 1);
    await answer(1, await reference(10), '4');
    await settle(minutes(31));
    const rows = (
      await pg.query<{ remaining: number; cleansedAt: Date | null }>(
        `SELECT remaining, "cleansedAt" FROM "NewOrderSmite" ORDER BY id`
      )
    ).rows;
    expect(rows[0]).toMatchObject({ remaining: 4, cleansedAt: null });
    expect(rows[1].cleansedAt).not.toBeNull();
  });

  it('works a smite off by every right answer settled in one sweep, not once per sweep', async () => {
    await seedPlayer(pg, 1);
    await smitesAt(minutes(-1), 10, 2);
    await answer(1, await reference(10), '4');
    await answer(1, await reference(11), '4', minutes(1));
    await answer(1, await reference(12), '4', minutes(2));
    await settle(minutes(40));
    const rows = (
      await pg.query<{ remaining: number; cleansedAt: Date | null }>(
        `SELECT remaining, "cleansedAt" FROM "NewOrderSmite" ORDER BY id`
      )
    ).rows;
    expect(rows[0]).toMatchObject({ remaining: 7, cleansedAt: null });
    expect(rows[1]).toMatchObject({ remaining: 0 });
    expect(rows[1].cleansedAt).not.toBeNull();
  });

  it('works a smite off only by right answers cast after it', async () => {
    await seedPlayer(pg, 1);
    await answer(1, await reference(10), '4');
    await smitesAt(minutes(1), 5);
    await answer(1, await reference(11), '4', minutes(2));
    await settle(minutes(40));
    const rows = (
      await pg.query<{ remaining: number; cleansedAt: Date | null }>(
        `SELECT remaining, "cleansedAt" FROM "NewOrderSmite" ORDER BY id`
      )
    ).rows;
    expect(rows).toEqual([{ remaining: 4, cleansedAt: null }]);
  });

  it('drops the gold of a wrong answer and warns the first time', async () => {
    await seedPlayer(pg, 1);
    await answer(1, await reference(10, '4'), '16');
    const before = await player(1);
    await settle(minutes(31));
    const after = await player(1);
    expect(after.goldPending).toBe(0);
    expect(after.goldEarned).toBe(before.goldEarned);
    expect(after.exp).toBe(before.exp);
    expect((await vote(1))[0]).toMatchObject({ verdict: 'failed', consequence: 'warning' });
    expect(await smites(1)).toHaveLength(0);
    expect(await readHiddenNotices(db, 1)).toMatchObject([WARNING]);
  });

  it('does not show a notice from before a career reset to the new career', async () => {
    await seedPlayer(pg, 1);
    await answer(1, await reference(10, '4'), '16');
    await settle(minutes(31));
    expect(await readHiddenNotices(db, 1)).toMatchObject([WARNING]);
    await pg.query(
      `UPDATE "NewOrderPlayer" SET "startAt" = '2026-12-16T00:00:00Z' WHERE "userId" = 1`
    );
    expect(await readHiddenNotices(db, 1)).toEqual([]);
  });

  it('smites on a repeat failure inside the window, with the original sizing and a neutral reason', async () => {
    await seedPlayer(pg, 1);
    await holdShields(1, 0);
    await answer(1, await reference(10, '4'), '16');
    await answer(1, await reference(11, '4'), '16', minutes(1));
    await settle(minutes(40));
    expect(await smites(1)).toEqual([
      { size: SMITES.size, givenById: SMITES.systemGiverId, reason: SMITE_REASON },
    ]);
    // One notice per graded answer, newest first.
    expect(await readHiddenNotices(db, 1)).toMatchObject([SMITE_NOTICE, WARNING]);
    expect(SMITE_REASON).not.toMatch(/repeat|severe|another|24/i);
  });

  it('smites at once for rating far below the known answer', async () => {
    await seedPlayer(pg, 1);
    await holdShields(1, 0);
    await answer(1, await reference(10, '16'), '2');
    const before = await counterValue('knights_smites_total', { source: 'harvested' });
    await settle(minutes(31));
    expect(await smites(1)).toHaveLength(1);
    expect(await counterValue('knights_smites_total', { source: 'harvested' })).toBe(before + 1);
  });

  it('treats failures outside the window, or before a career reset, as no earlier failure', async () => {
    await seedPlayer(pg, 1);
    await seedPlayer(pg, 2);
    await answer(1, await reference(10, '4'), '16');
    await settle(minutes(31));
    await answer(1, await reference(11, '4'), '16', minutes(60 * 30));
    await settle(minutes(60 * 31));
    expect(await smites(1)).toHaveLength(0);

    await answer(2, await reference(12, '4'), '16', minutes(60 * 40));
    await settle(minutes(60 * 41));
    await pg.query(`UPDATE "NewOrderPlayer" SET "startAt"=$1 WHERE "userId"=2`, [
      minutes(60 * 41 + 1),
    ]);
    await answer(2, await reference(13, '4'), '16', minutes(60 * 42));
    await settle(minutes(60 * 43));
    expect(await smites(2)).toHaveLength(0);
  });

  it('does not penalise a wrong answer given before the last career reset', async () => {
    await seedPlayer(pg, 1);
    await answer(1, await reference(10, '16'), '2');
    await pg.query(`UPDATE "NewOrderPlayer" SET "startAt"=$1 WHERE "userId"=1`, [minutes(10)]);
    await settle(minutes(31));
    expect(await smites(1)).toHaveLength(0);
    expect((await vote(1))[0].consequence).toBeNull();
  });

  it('resets the career at the third active smite, and leaves it for the tick when that fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await seedPlayer(pg, 1);
    await holdShields(1, 0);
    await pg.query(`INSERT INTO "NewOrderSmite" ("targetPlayerId") VALUES (1),(1)`);
    await answer(1, await reference(10, '16'), '2');
    const before = await counterValue('knights_career_resets_total', { trigger: 'smites' });
    expect(await settle(minutes(31))).toMatchObject({ resets: 1 });
    expect(resetPlayer).toHaveBeenCalledWith(1);
    expect(await counterValue('knights_career_resets_total', { trigger: 'smites' })).toBe(
      before + 1
    );

    await seedPlayer(pg, 2);
    await holdShields(2, 0);
    await pg.query(`INSERT INTO "NewOrderSmite" ("targetPlayerId") VALUES (2),(2)`);
    resetPlayer.mockRejectedValue(new Error('main app down'));
    await answer(2, await reference(11, '16'), '2', minutes(40));
    expect(await settle(minutes(80))).toMatchObject({ resets: 0 });
    expect(await activeSmiteCount(db, 2)).toBe(3);
    expect(await counterValue('knights_career_resets_total', { trigger: 'smites' })).toBe(
      before + 1
    );
  });

  it('grades a check whose reference image is gone as inconclusive, paying nothing', async () => {
    await seedPlayer(pg, 1);
    const ref = await reference(10);
    await answer(1, ref, '4');
    await pg.query(`DELETE FROM "KnightsReferenceImage" WHERE id=$1`, [ref]);
    await settle(minutes(31));
    expect((await vote(1))[0]).toMatchObject({ verdict: 'inconclusive' });
    expect(await ledgerOf(db, 1)).toEqual({ correct: 0, graded: 0 });
  });

  it.each([
    ['unpublished', `UPDATE "Post" SET "publishedAt"=NULL WHERE id=10`],
    ['blocked', `UPDATE "Image" SET "ingestion"='Blocked' WHERE id=10`],
    ['put on a Private post', `UPDATE "Post" SET availability='Private' WHERE id=10`],
  ])(
    'grades a check inconclusive, with no cost, when its image was %s since',
    async (_label, change) => {
      await seedPlayer(pg, 1);
      await answer(1, await reference(10, '16'), '2');
      await pg.query(change);
      await settle(minutes(31));
      expect((await vote(1))[0]).toMatchObject({ verdict: 'inconclusive', consequence: null });
      expect(await smites(1)).toHaveLength(0);
      expect((await player(1)).goldPending).toBe(0);
    }
  );

  it('grades a pending check whose reference was retired since as inconclusive, with no cost', async () => {
    await seedPlayer(pg, 1);
    const ref = await reference(10, '16');
    await answer(1, ref, '2');
    await pg.query(`UPDATE "KnightsReferenceImage" SET status='retired' WHERE id=$1`, [ref]);
    await settle(minutes(31));
    expect((await vote(1))[0]).toMatchObject({ verdict: 'inconclusive', consequence: null });
    expect(await smites(1)).toHaveLength(0);
    expect((await player(1)).goldPending).toBe(0);
  });

  it('grades a check once', async () => {
    await seedPlayer(pg, 1);
    await answer(1, await reference(10), '4');
    await settle(minutes(31));
    expect(await settle(minutes(32))).toMatchObject({ graded: 0 });
  });

  it('turns JIT off for its own image read, whatever the caller ran before it', async () => {
    await seedPlayer(pg, 1);
    await answer(1, await reference(10), '4');
    const due = (
      await pg.query<{
        itemId: number;
        playerId: number;
        verdict: string;
        gold: number;
        createdAt: Date;
        answer: string;
      }>(
        `SELECT "itemId","playerId",verdict,gold,"createdAt",answer FROM "KnightsVote" WHERE "playerId"=1`
      )
    ).rows;
    // A transaction that ran no readWithoutJit first: the harness fails the test if the servableImage read runs with JIT on.
    const { outcomes } = await db
      .transaction()
      .execute((trx) => gradeHiddenVotes(trx, due as never, { now: minutes(31), settings }));
    expect(outcomes).toEqual([expect.objectContaining({ playerId: 1, verdict: 'correct' })]);
  });

  it('counts the check on its reference image when it is graded', async () => {
    await seedPlayer(pg, 1);
    const ref = await reference(10, '4');
    await answer(1, ref, '16');
    await settle(minutes(31));
    const row = (
      await pg.query<{ answers: number; failures: number }>(
        `SELECT answers, failures FROM "KnightsReferenceImage" WHERE id=$1`,
        [ref]
      )
    ).rows[0];
    expect(row).toEqual({ answers: 1, failures: 1 });
  });
});

describe('retiring checks players keep failing', () => {
  const statusOf = async (id: number) =>
    (
      await pg.query<{ status: string }>(`SELECT status FROM "KnightsReferenceImage" WHERE id=$1`, [
        id,
      ])
    ).rows[0].status;

  it('retires a check once enough answers are in and more than half of them failed', async () => {
    for (const u of [1, 2]) await seedPlayer(pg, u);
    const ref = await reference(10, '4');
    await pg.query(`UPDATE "KnightsReferenceImage" SET answers=19, failures=10 WHERE id=$1`, [ref]);
    await answer(1, ref, '16');
    await settle(minutes(31));
    expect(await statusOf(ref)).toBe('retired');
  });

  it('keeps a check with too few answers, or failures at half or below', async () => {
    for (const u of [1, 2]) await seedPlayer(pg, u);
    const young = await reference(10, '4');
    const fair = await reference(11, '4');
    await pg.query(`UPDATE "KnightsReferenceImage" SET answers=5, failures=5 WHERE id=$1`, [young]);
    await pg.query(`UPDATE "KnightsReferenceImage" SET answers=39, failures=20 WHERE id=$1`, [
      fair,
    ]);
    await answer(1, young, '16');
    await answer(2, fair, '4');
    await settle(minutes(31));
    expect(await statusOf(young)).toBe('active');
    expect(await statusOf(fair)).toBe('active');
  });
});

describe('retiring mod-confirmed checks', () => {
  const statusOf = async (id: number) =>
    (
      await pg.query<{ status: string }>(`SELECT status FROM "KnightsReferenceImage" WHERE id=$1`, [
        id,
      ])
    ).rows[0].status;
  const inquisitorRef = async (imageId: number) => {
    const ref = await reference(imageId, '4');
    await pg.query(`UPDATE "KnightsReferenceImage" SET source='inquisitor' WHERE id=$1`, [ref]);
    return ref;
  };
  /** Earlier graded Knight answers on the check, as the ledger holds them. */
  const priorVotes = (ref: number, verdicts: string[]) =>
    pg.query(
      `INSERT INTO "KnightsVote" ("itemId","playerId","createdAt","questionKey","imageId","stage","answer","weight","verdict")
       SELECT $1, 1000 + n, $2::timestamp + (n || ' seconds')::interval, $3, 0, 'Knight', '4', 1, v
       FROM unnest($4::text[]) WITH ORDINALITY AS t(v, n)`,
      [-ref, '2026-12-14 00:00:00', Q, verdicts]
    );

  it('keeps an inquisitor check whose shared counters are past the bar when Knights mostly got it right', async () => {
    await seedPlayer(pg, 1);
    const ref = await inquisitorRef(10);
    await pg.query(`UPDATE "KnightsReferenceImage" SET answers=19, failures=15 WHERE id=$1`, [ref]);
    await priorVotes(ref, Array(19).fill('correct'));
    await answer(1, ref, '16');
    await settle(minutes(31));
    expect(await statusOf(ref)).toBe('active');
  });

  it('still retires a harvested check with the same shared counters', async () => {
    await seedPlayer(pg, 1);
    const ref = await reference(10, '4');
    await pg.query(`UPDATE "KnightsReferenceImage" SET answers=19, failures=15 WHERE id=$1`, [ref]);
    await answer(1, ref, '16');
    await settle(minutes(31));
    expect(await statusOf(ref)).toBe('retired');
  });

  it('retires an inquisitor check once Knights hard-fail more than the bar, and counts it', async () => {
    await seedPlayer(pg, 1);
    const ref = await inquisitorRef(10);
    await priorVotes(ref, [...Array(10).fill('failed'), ...Array(9).fill('correct')]);
    const before = await counterValue('knights_skill_checks_retired_total', { reason: 'failures' });
    await answer(1, ref, '16');
    await settle(minutes(31));
    expect(await statusOf(ref)).toBe('retired');
    expect(await counterValue('knights_skill_checks_retired_total', { reason: 'failures' })).toBe(
      before + 1
    );
  });

  it('counts only the Knight failures since the check entered the pool', async () => {
    await seedPlayer(pg, 1);
    const ref = await inquisitorRef(10);
    await pg.query(`UPDATE "KnightsReferenceImage" SET "harvestedAt"=$1 WHERE id=$2`, [
      '2026-12-14 12:00:00',
      ref,
    ]);
    // Twenty failures from before the move (votes on the row's earlier life) and none since.
    await priorVotes(ref, Array(20).fill('failed'));
    await pg.query(
      `UPDATE "KnightsVote" SET "createdAt"="createdAt" - interval '1 day' WHERE "itemId"=$1`,
      [-ref]
    );
    await answer(1, ref, '16');
    await settle(minutes(31));
    expect(await statusOf(ref)).toBe('active');
  });

  it('does not retire an inquisitor check on close answers below the miss bar', async () => {
    await seedPlayer(pg, 1);
    const ref = await inquisitorRef(10);
    await priorVotes(ref, [...Array(10).fill('inconclusive'), ...Array(9).fill('failed')]);
    await answer(1, ref, '8');
    await settle(minutes(31));
    expect(await statusOf(ref)).toBe('active');
  });
});

describe('retiring agreement skill checks', () => {
  const statusOf = async (id: number) =>
    (
      await pg.query<{ status: string }>(`SELECT status FROM "KnightsReferenceImage" WHERE id=$1`, [
        id,
      ])
    ).rows[0].status;
  const agreementRef = async (imageId: number) => {
    const ref = await reference(imageId, '4');
    await pg.query(
      `UPDATE "KnightsReferenceImage" SET pool='skillCheck', source='agreement' WHERE id=$1`,
      [ref]
    );
    return ref;
  };
  /** Earlier Knight answers: `close` and `high` are inconclusive with that consequence, as grading stores them. */
  const priorVotes = (ref: number, verdicts: string[], from = 3000) =>
    pg.query(
      `INSERT INTO "KnightsVote" ("itemId","playerId","createdAt","questionKey","imageId","stage","answer","weight","verdict","consequence")
       SELECT $1, $5 + n, $2::timestamp + (n || ' seconds')::interval, $3, 0, 'Knight', '4', 1,
              CASE WHEN v IN ('close', 'high') THEN 'inconclusive' ELSE v END,
              CASE WHEN v IN ('close', 'high') THEN v END
       FROM unnest($4::text[]) WITH ORDINALITY AS t(v, n)`,
      [-ref, '2026-12-14 00:00:00', Q, verdicts, from]
    );

  it('keeps one whose shared counters Acolyte misses pushed past the bar, when Knights mostly got it right', async () => {
    await seedPlayer(pg, 1);
    const ref = await agreementRef(10);
    // Acolyte answers move these counters on any skill check; a Knight grading then reads them.
    await pg.query(`UPDATE "KnightsReferenceImage" SET answers=19, failures=15 WHERE id=$1`, [ref]);
    await priorVotes(ref, Array(19).fill('correct'));
    await answer(1, ref, '8');
    await settle(minutes(31));
    expect(await statusOf(ref)).toBe('active');
  });

  it('retires one on the ledger rule once Knights hard-fail more than the bar, and pardons the smites it cost', async () => {
    await seedPlayer(pg, 1);
    await seedPlayer(pg, 2);
    const ref = await agreementRef(10);
    const costAt = new Date('2026-12-14 06:00:00Z');
    await pg.query(
      `INSERT INTO "KnightsVote" ("itemId","playerId","createdAt","questionKey","imageId","stage","answer","weight","verdict","consequence","settledAt")
       VALUES ($1, 2, $2, $3, 0, 'Knight', '1', 1, 'failed', 'smite', $2)`,
      [-ref, costAt, Q]
    );
    await pg.query(
      `INSERT INTO "NewOrderSmite" ("targetPlayerId","givenById","reason","size","remaining","createdAt")
       VALUES (2, $1, $2, 25, 25, $3)`,
      [SMITES.systemGiverId, SMITE_REASON, costAt]
    );
    await priorVotes(ref, [...Array(2).fill('failed'), ...Array(16).fill('correct')]);
    await answer(1, ref, '1');
    await settle(minutes(31));
    expect(await statusOf(ref)).toBe('retired');
    const left = await pg.query<{ cleansedReason: string | null }>(
      `SELECT "cleansedReason" FROM "NewOrderSmite" WHERE "targetPlayerId"=2`
    );
    expect(left.rows).toEqual([{ cleansedReason: PARDON_REASON }]);
  });

  it('counts an answer well above it as a miss on the ledger rule', async () => {
    await seedPlayer(pg, 1);
    const ref = await agreementRef(10);
    await priorVotes(ref, [...Array(15).fill('high'), ...Array(14).fill('correct')]);
    await answer(1, ref, '16');
    await settle(minutes(31));
    expect(await vote(1)).toMatchObject([{ verdict: 'inconclusive', consequence: 'high' }]);
    expect(await statusOf(ref)).toBe('retired');
  });
});

describe('retiring unreliable mod-confirmed checks', () => {
  const statusOf = async (id: number) =>
    (
      await pg.query<{ status: string }>(`SELECT status FROM "KnightsReferenceImage" WHERE id=$1`, [
        id,
      ])
    ).rows[0].status;
  const inquisitorRef = async (imageId: number) => {
    const ref = await reference(imageId, '4');
    await pg.query(`UPDATE "KnightsReferenceImage" SET source='inquisitor' WHERE id=$1`, [ref]);
    return ref;
  };
  /** Earlier Knight answers on the check: `close` is an inconclusive one level off, as grading stores it. */
  const priorVotes = (ref: number, verdicts: string[], from = 2000) =>
    pg.query(
      `INSERT INTO "KnightsVote" ("itemId","playerId","createdAt","questionKey","imageId","stage","answer","weight","verdict","consequence")
       SELECT $1, $5 + n, $2::timestamp + (n || ' seconds')::interval, $3, 0, 'Knight', '4', 1,
              CASE WHEN v = 'close' THEN 'inconclusive' ELSE v END,
              CASE WHEN v = 'close' THEN 'close' END
       FROM unnest($4::text[]) WITH ORDINALITY AS t(v, n)`,
      [-ref, '2026-12-14 00:00:00', Q, verdicts, from]
    );
  const retiredCount = (reason: string) =>
    counterValue('knights_skill_checks_retired_total', { reason });

  it('retires a check once Knights hard-fail more than 15% of its graded answers', async () => {
    await seedPlayer(pg, 1);
    const ref = await inquisitorRef(10);
    await priorVotes(ref, [...Array(3).fill('failed'), ...Array(16).fill('correct')]);
    const before = await retiredCount('failures');
    await answer(1, ref, '16');
    await settle(minutes(31));
    expect(await statusOf(ref)).toBe('retired');
    expect(await retiredCount('failures')).toBe(before + 1);
  });

  it('keeps a check hard-failed by 15% or less of its graded answers', async () => {
    await seedPlayer(pg, 1);
    const ref = await inquisitorRef(10);
    await priorVotes(ref, [...Array(3).fill('failed'), ...Array(16).fill('correct')]);
    await answer(1, ref, '4');
    await settle(minutes(31));
    expect(await statusOf(ref)).toBe('active');
  });

  it('retires a check most answers miss once 30 are in, one level off included', async () => {
    await seedPlayer(pg, 1);
    const ref = await inquisitorRef(10);
    await priorVotes(ref, [...Array(15).fill('close'), ...Array(14).fill('correct')]);
    const before = await retiredCount('misses');
    await answer(1, ref, '8');
    await settle(minutes(31));
    expect(await statusOf(ref)).toBe('retired');
    expect(await retiredCount('misses')).toBe(before + 1);
  });

  it('keeps a check that half its answers miss', async () => {
    await seedPlayer(pg, 1);
    const ref = await inquisitorRef(10);
    await priorVotes(ref, [...Array(14).fill('close'), ...Array(15).fill('correct')]);
    await answer(1, ref, '8');
    await settle(minutes(31));
    expect(await statusOf(ref)).toBe('active');
  });

  it('costs nothing for the answer that retires the check', async () => {
    await seedPlayer(pg, 1);
    await holdShields(1, 0);
    const ref = await inquisitorRef(10);
    await priorVotes(ref, [...Array(3).fill('failed'), ...Array(16).fill('correct')]);
    // Rating R as PG is a severe under-rating: on a check that stays, it smites at once.
    await answer(1, ref, '1');
    await settle(minutes(31));
    expect(await statusOf(ref)).toBe('retired');
    expect(await vote(1)).toMatchObject([{ verdict: 'failed', consequence: null }]);
    expect(await smites(1)).toEqual([]);
  });

  it("lifts the active smites the retired check cost, and leaves other checks' smites", async () => {
    await seedPlayer(pg, 1);
    await seedPlayer(pg, 2);
    await holdShields(1, 0);
    const ref = await inquisitorRef(10);
    const other = await reference(11, '4');
    const costAt = new Date('2026-12-14 06:00:00Z');
    const otherAt = new Date('2026-12-14 07:00:00Z');
    // Player 2 was smitten by this check and, separately, by another one.
    for (const [itemId, at] of [
      [-ref, costAt],
      [-other, otherAt],
    ] as const) {
      await pg.query(
        `INSERT INTO "KnightsVote" ("itemId","playerId","createdAt","questionKey","imageId","stage","answer","weight","verdict","consequence","settledAt")
         VALUES ($1, 2, $2, $3, 0, 'Knight', '1', 1, 'failed', 'smite', $2)`,
        [itemId, at, Q]
      );
      await pg.query(
        `INSERT INTO "NewOrderSmite" ("targetPlayerId","givenById","reason","size","remaining","createdAt")
         VALUES (2, $1, $2, 25, 25, $3)`,
        [SMITES.systemGiverId, SMITE_REASON, at]
      );
    }
    await priorVotes(ref, [...Array(2).fill('failed'), ...Array(16).fill('correct')]);
    await answer(1, ref, '16');
    await settle(minutes(31));
    expect(await statusOf(ref)).toBe('retired');
    const left = await pg.query<{ createdAt: Date; cleansedReason: string | null }>(
      `SELECT "createdAt", "cleansedReason" FROM "NewOrderSmite" WHERE "targetPlayerId"=2 ORDER BY "createdAt"`
    );
    expect(left.rows).toEqual([
      { createdAt: costAt, cleansedReason: PARDON_REASON },
      { createdAt: otherAt, cleansedReason: null },
    ]);
  });

  it('logs each retirement with the check, the rule that fired and the counts', async () => {
    await seedPlayer(pg, 1);
    const ref = await inquisitorRef(10);
    await priorVotes(ref, [...Array(3).fill('failed'), ...Array(16).fill('correct')]);
    vi.mocked(logToAxiom).mockClear();
    await answer(1, ref, '16');
    await settle(minutes(31));
    expect(logToAxiom).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'knights-skill-check-retired',
        payload: { checkId: ref, rule: 'failures', graded: 20, failed: 4, close: 0 },
      })
    );
  });

  it('pardons a smite once: a repeat call for the same check lifts nothing', async () => {
    await seedPlayer(pg, 1);
    await seedPlayer(pg, 2);
    const ref = await inquisitorRef(10);
    const costAt = new Date('2026-12-14 06:00:00Z');
    await pg.query(
      `INSERT INTO "KnightsVote" ("itemId","playerId","createdAt","questionKey","imageId","stage","answer","weight","verdict","consequence","settledAt")
       VALUES ($1, 2, $2, $3, 0, 'Knight', '1', 1, 'failed', 'smite', $2)`,
      [-ref, costAt, Q]
    );
    await pg.query(
      `INSERT INTO "NewOrderSmite" ("targetPlayerId","givenById","reason","size","remaining","createdAt")
       VALUES (2, $1, $2, 25, 25, $3)`,
      [SMITES.systemGiverId, SMITE_REASON, costAt]
    );
    await priorVotes(ref, [...Array(2).fill('failed'), ...Array(16).fill('correct')]);
    vi.mocked(logToAxiom).mockClear();
    await answer(1, ref, '16');
    await settle(minutes(31));
    expect(await statusOf(ref)).toBe('retired');
    expect(logToAxiom).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'knights-smites-pardoned',
        payload: { checkId: ref, smitesCancelled: 1 },
      })
    );
    expect(await pardonSmitesOf(db, [ref], minutes(40))).toBe(0);
    expect(
      (await pg.query(`SELECT "cleansedReason" FROM "NewOrderSmite" WHERE "targetPlayerId"=2`)).rows
    ).toEqual([{ cleansedReason: PARDON_REASON }]);
  });

  it('lifts nothing at a moment that holds two smites, since it cannot tell which one the check cost', async () => {
    await seedPlayer(pg, 1);
    await seedPlayer(pg, 2);
    const ref = await inquisitorRef(10);
    const other = await reference(11, '4');
    const costAt = new Date('2026-12-14 06:00:00Z');
    // Both checks were graded in one sweep, so their smites were written at the same moment.
    for (const itemId of [-ref, -other]) {
      await pg.query(
        `INSERT INTO "KnightsVote" ("itemId","playerId","createdAt","questionKey","imageId","stage","answer","weight","verdict","consequence","settledAt")
         VALUES ($1, 2, $2, $3, 0, 'Knight', '1', 1, 'failed', 'smite', $2)`,
        [itemId, costAt, Q]
      );
      await pg.query(
        `INSERT INTO "NewOrderSmite" ("targetPlayerId","givenById","reason","size","remaining","createdAt")
         VALUES (2, $1, $2, 25, 25, $3)`,
        [SMITES.systemGiverId, SMITE_REASON, costAt]
      );
    }
    await priorVotes(ref, [...Array(2).fill('failed'), ...Array(16).fill('correct')]);
    vi.mocked(logToAxiom).mockClear();
    await answer(1, ref, '16');
    await settle(minutes(31));
    expect(await statusOf(ref)).toBe('retired');
    expect(await smites(2)).toHaveLength(2);
    expect(logToAxiom).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'knights-smite-pardon-ambiguous',
        payload: { checkId: ref, playerId: 2, at: costAt.toISOString() },
      })
    );
  });

  it('pardons nothing for a check an overrule retired mid-grading, even when its tally is unreliable', async () => {
    await seedPlayer(pg, 1);
    await seedPlayer(pg, 2);
    await holdShields(1, 0);
    const ref = await inquisitorRef(10);
    const costAt = new Date('2026-12-14 06:00:00Z');
    await pg.query(
      `INSERT INTO "KnightsVote" ("itemId","playerId","createdAt","questionKey","imageId","stage","answer","weight","verdict","consequence","settledAt")
       VALUES ($1, 2, $2, $3, 0, 'Knight', '1', 1, 'failed', 'smite', $2)`,
      [-ref, costAt, Q]
    );
    await pg.query(
      `INSERT INTO "NewOrderSmite" ("targetPlayerId","givenById","reason","size","remaining","createdAt")
       VALUES (2, $1, $2, 25, 25, $3)`,
      [SMITES.systemGiverId, SMITE_REASON, costAt]
    );
    await priorVotes(ref, [...Array(2).fill('failed'), ...Array(16).fill('correct')]);
    await answer(1, ref, '1');
    // An overrule commits its retire after grading has read the check as active, before the tally reads it back.
    // The raw connection's own query: the fixture `pg` queues behind the statement this runs inside.
    const query = PGliteClass.prototype.query;
    let overruled = false;
    vi.spyOn(pg, 'query').mockImplementation(async function (
      this: PGlite,
      ...args: Parameters<PGlite['query']>
    ) {
      const result = await query.apply(this, args);
      if (!overruled && /inner join "Image"/i.test(String(args[0]))) {
        overruled = true;
        await query.call(this, `UPDATE "KnightsReferenceImage" SET status='retired' WHERE id=$1`, [
          ref,
        ]);
      }
      return result;
    } as PGlite['query']);
    const pardonedBefore = await counterValue('knights_smites_pardoned_total');
    await settle(minutes(31));
    expect(overruled).toBe(true);
    expect(await vote(1)).toMatchObject([{ verdict: 'failed', consequence: null }]);
    expect(await smites(1)).toEqual([]);
    expect(await smites(2)).toHaveLength(1);
    expect(await counterValue('knights_smites_pardoned_total')).toBe(pardonedBefore);
  });

  it('keeps the reason of a smite something else cleansed while the pardon ran, and does not count it', async () => {
    await seedPlayer(pg, 2);
    const ref = await inquisitorRef(10);
    await pg.query(`UPDATE "KnightsReferenceImage" SET "harvestedAt"='2026-12-01' WHERE id=$1`, [
      ref,
    ]);
    const costAt = new Date('2026-12-14 06:00:00Z');
    await pg.query(
      `INSERT INTO "KnightsVote" ("itemId","playerId","createdAt","questionKey","imageId","stage","answer","weight","verdict","consequence","settledAt")
       VALUES ($1, 2, $2, $3, 0, 'Knight', '1', 1, 'failed', 'smite', $2)`,
      [-ref, costAt, Q]
    );
    await pg.query(
      `INSERT INTO "NewOrderSmite" ("targetPlayerId","givenById","reason","size","remaining","createdAt")
       VALUES (2, $1, $2, 25, 25, $3)`,
      [SMITES.systemGiverId, SMITE_REASON, costAt]
    );
    // A main-app reset cleanses the smite after the pardon read it as active.
    const query = PGliteClass.prototype.query;
    let reset = false;
    vi.spyOn(pg, 'query').mockImplementation(async function (
      this: PGlite,
      ...args: Parameters<PGlite['query']>
    ) {
      const result = await query.apply(this, args);
      if (
        !reset &&
        /from "NewOrderSmite"/i.test(String(args[0])) &&
        /"cleansedAt"/.test(String(args[0]))
      ) {
        reset = true;
        await query.call(
          this,
          `UPDATE "NewOrderSmite" SET "cleansedAt"=now(), "cleansedReason"='Exceeded smite limit' WHERE "targetPlayerId"=2`
        );
      }
      return result;
    } as PGlite['query']);
    expect(await pardonSmitesOf(db, [ref], minutes(40))).toBe(0);
    expect(reset).toBe(true);
    expect(
      (await pg.query(`SELECT "cleansedReason" FROM "NewOrderSmite" WHERE "targetPlayerId"=2`)).rows
    ).toEqual([{ cleansedReason: 'Exceeded smite limit' }]);
  });

  it('pardons before it resets: a player the pardon takes back under the limit keeps their career', async () => {
    await seedPlayer(pg, 1);
    await seedPlayer(pg, 2);
    await holdShields(2, 0);
    const ref = await inquisitorRef(10);
    const other = await reference(11, '4');
    const costAt = new Date('2026-12-14 06:00:00Z');
    await pg.query(
      `INSERT INTO "KnightsVote" ("itemId","playerId","createdAt","questionKey","imageId","stage","answer","weight","verdict","consequence","settledAt")
       VALUES ($1, 2, $2, $3, 0, 'Knight', '1', 1, 'failed', 'smite', $2)`,
      [-ref, costAt, Q]
    );
    // Player 2 holds one smite under the limit: one cost by this check, the rest from elsewhere.
    for (let n = 0; n < SMITES.max - 1; n++)
      await pg.query(
        `INSERT INTO "NewOrderSmite" ("targetPlayerId","givenById","reason","size","remaining","createdAt")
         VALUES (2, $1, $2, 25, 25, $3)`,
        [SMITES.systemGiverId, SMITE_REASON, n === 0 ? costAt : new Date('2026-12-14 07:00:00Z')]
      );
    await priorVotes(ref, [...Array(2).fill('failed'), ...Array(16).fill('correct')]);
    await answer(1, ref, '16');
    // In the same sweep, player 2 under-rates another check badly enough to be smitten at once: the limit, before the pardon.
    await answer(2, other, '1');
    await settle(minutes(31));
    expect(await statusOf(ref)).toBe('retired');
    expect(resetPlayer).not.toHaveBeenCalled();
    expect(await smites(2)).toHaveLength(SMITES.max - 1);
  });
});

describe('naming the check behind a notice', () => {
  it('names the image, the answer given and the answer it wanted', async () => {
    await seedPlayer(pg, 1);
    await answer(1, await reference(10, '4'), '16');
    await settle(minutes(31));
    const [notice] = await readHiddenNotices(db, 1);
    expect(notice).toMatchObject({ consequence: 'warning', imageKey: expect.any(String) });
    // The warning names both judgments in its own words.
    expect(notice).toMatchObject(warningNotice(notice.correctLabel, notice.answerLabel));
    expect(notice.answerLabel).not.toBe(notice.correctLabel);
    expect(notice.correctLabel).toBeTruthy();
  });

  it('hides the image of a check on a Private post but still names the answers', async () => {
    await seedPlayer(pg, 1);
    const ref = await reference(10, '4');
    await answer(1, ref, '16');
    await settle(minutes(31));
    await pg.query(`UPDATE "Post" SET availability = 'Private' WHERE id = 10`);
    const [notice] = await readHiddenNotices(db, 1);
    expect(notice.imageKey).toBeNull();
    expect(notice.correctLabel).toBeTruthy();
  });

  it('hides the image of a check that is no longer servable but still names the answers', async () => {
    await seedPlayer(pg, 1);
    const ref = await reference(10, '4');
    await answer(1, ref, '16');
    await settle(minutes(31));
    await pg.query(`UPDATE "Image" SET "nsfwLevel" = 32 WHERE id = 10`);
    const [notice] = await readHiddenNotices(db, 1);
    expect(notice.imageKey).toBeNull();
    expect(notice.correctLabel).toBeTruthy();
  });
});

describe('grading a hidden check as it is answered', () => {
  const answerNow = (userId: number, referenceId: number, value: string, at = NOW) =>
    answerHiddenCheck(
      db,
      { userId, referenceId, answer: value },
      { now: () => at, mirrorXp: mirror as never, grade: { settings, resetPlayer } }
    );

  it('grades and pays a right answer in the same request', async () => {
    await seedPlayer(pg, 1);
    const result = await answerNow(1, await reference(10, '4'), '4');
    expect(result).toEqual({
      status: 'recorded',
      check: { verdict: 'correct', consequence: null, smites: 0, reset: false },
    });
    expect(await vote(1)).toMatchObject([{ verdict: 'correct', consequence: null }]);
    expect((await vote(1))[0].settledAt).not.toBeNull();
  });

  it('warns at once on a first wrong answer and smites the next one, one answer at a time', async () => {
    await seedPlayer(pg, 1);
    await holdShields(1, 0);
    expect(await answerNow(1, await reference(10, '4'), '16')).toEqual({
      status: 'recorded',
      check: { verdict: 'failed', consequence: 'warning', smites: 0, reset: false },
    });
    expect(await readHiddenNotices(db, 1)).toHaveLength(1);
    expect(await answerNow(1, await reference(11, '4'), '16', minutes(1))).toEqual({
      status: 'recorded',
      check: { verdict: 'failed', consequence: 'smite', smites: 1, reset: false },
    });
    expect(await smites(1)).toHaveLength(1);
  });

  it('resets the career in the request that lands the third smite', async () => {
    await seedPlayer(pg, 1);
    await holdShields(1, 0);
    await pg.query(`INSERT INTO "NewOrderSmite" ("targetPlayerId") VALUES (1),(1)`);
    const result = await answerNow(1, await reference(10, '16'), '2');
    expect(result).toMatchObject({ check: { consequence: 'smite', smites: 3, reset: true } });
    expect(resetPlayer).toHaveBeenCalledWith(1);
  });

  it('leaves nothing for the tick to grade', async () => {
    await seedPlayer(pg, 1);
    await answerNow(1, await reference(10, '4'), '4');
    expect(await settle(minutes(60))).toMatchObject({ graded: 0 });
  });
});

describe('an answer one level off the reference', () => {
  const answerNow = (userId: number, referenceId: number, value: string, at = NOW) =>
    answerHiddenCheck(
      db,
      { userId, referenceId, answer: value },
      { now: () => at, mirrorXp: mirror as never, grade: { settings, resetPlayer } }
    );
  const counts = async (id: number) =>
    (
      await pg.query<{ answers: number; failures: number }>(
        `SELECT answers, failures FROM "KnightsReferenceImage" WHERE id=$1`,
        [id]
      )
    ).rows[0];

  it('is close, not failed: no payout, no warning, no smite, not in accuracy', async () => {
    await seedPlayer(pg, 1);
    const before = await player(1);
    const result = await answerNow(1, await reference(10, '4'), '8');
    expect(result).toEqual({
      status: 'recorded',
      check: { verdict: 'inconclusive', consequence: 'close', smites: 0, reset: false },
    });
    const after = await player(1);
    expect(after.goldPending).toBe(0);
    expect(after.goldEarned).toBe(before.goldEarned);
    expect(await smites(1)).toHaveLength(0);
    expect(await ledgerOf(db, 1)).toEqual({ correct: 0, graded: 0 });
  });

  it('is close one level under the reference too, and the tick grades it the same way', async () => {
    await seedPlayer(pg, 1);
    await answer(1, await reference(10, '8'), '4');
    await settle(minutes(31));
    expect(await vote(1)).toMatchObject([{ verdict: 'inconclusive', consequence: 'close' }]);
  });

  it('still counts as a miss on the reference, so a borderline check keeps retiring', async () => {
    await seedPlayer(pg, 1);
    const ref = await reference(10, '4');
    await answerNow(1, ref, '8');
    expect(await counts(ref)).toEqual({ answers: 1, failures: 1 });
  });

  it('is not an earlier failure: the next real miss is a warning, not a smite', async () => {
    await seedPlayer(pg, 1);
    await answerNow(1, await reference(10, '4'), '8');
    expect(await answerNow(1, await reference(11, '4'), '16', minutes(1))).toMatchObject({
      check: { verdict: 'failed', consequence: 'warning' },
    });
  });

  it('says it was close in the notice and names the reference answer', async () => {
    await seedPlayer(pg, 1);
    await answerNow(1, await reference(10, '4'), '8');
    const [notice] = await readHiddenNotices(db, 1);
    expect(notice).toMatchObject({ ...closeNotice(notice.correctLabel), consequence: 'close' });
    expect(notice.message).toContain(`The Order judged this image ${notice.correctLabel}`);
    expect(notice.correctLabel).toBeTruthy();
    expect(notice.correctLabel).not.toBe(notice.answerLabel);
  });

  it('treats Blocked next to the top level as a failure, not a close call', async () => {
    await seedPlayer(pg, 1);
    const ref = await reference(10, '16');
    expect(
      await answerHiddenCheck(
        db,
        { userId: 1, referenceId: ref, answer: '32', blockReason: 'Bestiality' },
        { now: () => NOW, mirrorXp: mirror as never, grade: { settings, resetPlayer } }
      )
    ).toMatchObject({ check: { verdict: 'failed' } });
  });
});

describe('a held shield', () => {
  const shields = async (id: number) =>
    (
      await pg.query<{ shields: number }>(
        `SELECT shields FROM "KnightsPlayer" WHERE "playerId"=$1`,
        [id]
      )
    ).rows[0]?.shields;

  it('blocks the smite of a failed check and is used up', async () => {
    await seedPlayer(pg, 1, 'Templar');
    await holdShields(1, 2);
    await answer(1, await reference(10, '16'), '2');
    const before = await counterValue('knights_smites_total', { source: 'harvested' });

    await settle(minutes(31));

    expect(await smites(1)).toEqual([]);
    expect(await counterValue('knights_smites_total', { source: 'harvested' })).toBe(before);
    expect(await shields(1)).toBe(1);
    expect((await vote(1))[0]).toMatchObject({ verdict: 'failed', consequence: 'shielded' });
    expect(await readHiddenNotices(db, 1)).toMatchObject([SHIELD_NOTICE]);
  });

  it('counts a blocked smite as an earlier failure, so the next miss smites', async () => {
    await seedPlayer(pg, 1);
    await holdShields(1, 1);
    await answer(1, await reference(10, '16'), '2');
    await answer(1, await reference(11, '4'), '16', minutes(1));

    await settle(minutes(40));

    expect((await vote(1)).map((v) => v.consequence)).toEqual(['shielded', 'smite']);
    expect(await smites(1)).toHaveLength(1);
    expect(await shields(1)).toBe(0);
  });

  it('is spent once for a paced player: the answer refused by the pace leaves no row to grade', async () => {
    await seedPlayer(pg, 1, 'Templar');
    await holdShields(1, 2);
    const limits = [{ windowSeconds: 60, max: 1 }];
    const paced = (referenceId: number) =>
      answerHiddenCheck(
        db,
        { userId: 1, referenceId, answer: '2' },
        { now: () => NOW, voteLimits: limits }
      );
    expect(await paced(await reference(10, '16'))).toEqual({ status: 'recorded' });
    expect(await paced(await reference(11, '16'))).toMatchObject({ status: 'limited' });

    await settle(minutes(31));

    expect((await vote(1)).map((v) => v.consequence)).toEqual(['shielded']);
    expect(await shields(1)).toBe(1);
    expect(await smites(1)).toEqual([]);
  });

  it('smites as before when no shield is held', async () => {
    await seedPlayer(pg, 1);
    await holdShields(1, 0);
    await answer(1, await reference(10, '16'), '2');

    await settle(minutes(31));

    expect(await smites(1)).toHaveLength(1);
    expect((await vote(1))[0].consequence).toBe('smite');
  });

  it("counts the new week's shield, up to the rank's cap", async () => {
    await seedPlayer(pg, 1);
    await pg.query(
      `INSERT INTO "KnightsPlayer" ("playerId", shields, "shieldWeek") VALUES (1, 0, '2026-12-07')`
    );
    await answer(1, await reference(10, '16'), '2');

    await settle(minutes(31));

    expect(await smites(1)).toEqual([]);
    expect(await shields(1)).toBe(0);
  });

  it('is not used by a warning', async () => {
    await seedPlayer(pg, 1);
    await holdShields(1, 1);
    await answer(1, await reference(10, '4'), '16');

    await settle(minutes(31));

    expect((await vote(1))[0].consequence).toBe('warning');
    expect(await shields(1)).toBe(1);
  });

  // What the main app's `smitePlayer` writes: a moderator's id as the giver, straight into the shared table.
  const moderatorSmite = () =>
    pg.query(
      `INSERT INTO "NewOrderSmite" ("targetPlayerId", "givenById", reason, size, remaining) VALUES (1, 99, 'Moderator smite', 10, 10)`
    );

  it("spends a shield only on the game's smite: a moderator's smite stays active beside it", async () => {
    await seedPlayer(pg, 1, 'Templar');
    await holdShields(1, 2);
    await moderatorSmite();
    await answer(1, await reference(10, '16'), '2');

    await settle(minutes(31));

    expect(await shields(1)).toBe(1);
    expect(await smites(1)).toMatchObject([{ givenById: 99 }]);
    expect((await vote(1))[0].consequence).toBe('shielded');
  });

  it("lands both the moderator's smite and the game's when no shield is held", async () => {
    await seedPlayer(pg, 1);
    await holdShields(1, 0);
    await moderatorSmite();
    await answer(1, await reference(10, '16'), '2');

    await settle(minutes(31));

    expect((await smites(1)).map((smite) => smite.givenById).sort()).toEqual([
      SMITES.systemGiverId,
      99,
    ]);
  });
});

describe('a check answered more than once', () => {
  const DAY = 24 * 60;
  const castVotes = async (
    ref: number,
    rows: { player: number; at: Date; answer?: string; verdict?: string }[]
  ) => {
    for (const row of rows)
      await pg.query(
        `INSERT INTO "KnightsVote" ("itemId","playerId","createdAt","questionKey","imageId","stage","answer","weight","xp","gold","verdict","settledAt")
         VALUES ($1,$2,$3,$4,10,'Knight',$5,1,10,5,$6,$7)`,
        [
          -ref,
          row.player,
          row.at.toISOString(),
          Q,
          row.answer ?? '4',
          row.verdict ?? 'pending',
          row.verdict ? row.at.toISOString() : null,
        ]
      );
  };
  const rowsOf = async (id: number) =>
    (
      await pg.query(
        `SELECT xp, gold, "settledAt", verdict, consequence FROM "KnightsVote" WHERE "playerId"=$1 ORDER BY "createdAt"`,
        [id]
      )
    ).rows;
  const statusOf = async (id: number) =>
    (
      await pg.query<{ status: string }>(`SELECT status FROM "KnightsReferenceImage" WHERE id=$1`, [
        id,
      ])
    ).rows[0].status;
  const skillRef = async () => {
    const ref = await reference(10);
    await pg.query(
      `UPDATE "KnightsReferenceImage" SET source='inquisitor', pool='skillCheck', "harvestedAt"='2026-12-01' WHERE id=$1`,
      [ref]
    );
    return ref;
  };

  it('pays the repeat on its own row and leaves the earlier answer as it was', async () => {
    await seedPlayer(pg, 1);
    const ref = await skillRef();
    await castVotes(ref, [{ player: 1, at: minutes(-3 * DAY) }]);
    await settle(minutes(-3 * DAY + 31));
    const [first] = await rowsOf(1);

    await castVotes(ref, [{ player: 1, at: NOW }]);
    await settle(minutes(31));

    const rows = await rowsOf(1);
    expect(rows[0]).toEqual(first);
    expect(rows[1]).toMatchObject({ verdict: 'correct', gold: 5, settledAt: minutes(31) });
  });

  it('warns, not smites, for a repeat failure when the earlier warning is outside the window', async () => {
    await seedPlayer(pg, 1);
    await holdShields(1, 0);
    const ref = await skillRef();
    await castVotes(ref, [{ player: 1, at: minutes(-3 * DAY), answer: '16' }]);
    await settle(minutes(-3 * DAY + 31));
    await castVotes(ref, [{ player: 1, at: NOW, answer: '16' }]);
    await settle(minutes(31));

    expect((await vote(1)).map((v) => v.consequence)).toEqual(['warning', 'warning']);
    expect(await smites(1)).toEqual([]);
  });

  it('counts one player failing it again and again as one failure', async () => {
    await seedPlayer(pg, 1);
    const ref = await skillRef();
    await castVotes(ref, [
      ...Array.from({ length: 19 }, (_, i) => ({
        player: 100 + i,
        at: minutes(-DAY),
        verdict: 'correct',
      })),
      ...Array.from({ length: 9 }, (_, i) => ({
        player: 1,
        at: minutes(-DAY + i),
        answer: '16',
        verdict: 'failed',
      })),
      { player: 1, at: NOW, answer: '16' },
    ]);
    await settle(minutes(31));
    expect(await statusOf(ref)).toBe('active');
  });

  it('leaves out a player whose first graded answer is from before the check was taken in again', async () => {
    await seedPlayer(pg, 1);
    const ref = await skillRef();
    await pg.query(`UPDATE "KnightsReferenceImage" SET "harvestedAt"=$2 WHERE id=$1`, [
      ref,
      minutes(-DAY).toISOString(),
    ]);
    const returning = Array.from({ length: 10 }, (_, i) => 300 + i);
    await castVotes(ref, [
      ...returning.map((player) => ({ player, at: minutes(-3 * DAY), verdict: 'correct' })),
      ...returning.map((player) => ({ player, at: minutes(-60), verdict: 'correct' })),
      ...Array.from({ length: 19 }, (_, i) => ({
        player: 100 + i,
        at: minutes(-60),
        verdict: i < 4 ? 'failed' : 'correct',
      })),
      { player: 1, at: NOW },
    ]);
    await settle(minutes(31));
    expect(await statusOf(ref)).toBe('retired');
  });

  it('counts the first graded answer of a player who first answered it ungraded, in probation', async () => {
    await seedPlayer(pg, 1);
    const ref = await skillRef();
    const early = [201, 202, 203, 204];
    await castVotes(ref, [
      ...early.map((player) => ({ player, at: minutes(-3 * DAY), verdict: 'inconclusive' })),
      ...early.map((player) => ({ player, at: minutes(-60), verdict: 'failed' })),
      ...Array.from({ length: 15 }, (_, i) => ({
        player: 100 + i,
        at: minutes(-60),
        verdict: 'correct',
      })),
      { player: 1, at: NOW },
    ]);
    await settle(minutes(31));
    expect(await statusOf(ref)).toBe('retired');
  });

  it('keeps counting a first failure once the player gets the repeats right', async () => {
    await seedPlayer(pg, 1);
    const ref = await skillRef();
    const failing = [201, 202, 203, 204];
    await castVotes(ref, [
      ...Array.from({ length: 15 }, (_, i) => ({
        player: 100 + i,
        at: minutes(-DAY),
        verdict: 'correct',
      })),
      ...failing.map((player) => ({
        player,
        at: minutes(-DAY),
        answer: '16',
        verdict: 'failed',
      })),
      ...failing.flatMap((player) =>
        [1, 2, 3].map((i) => ({ player, at: minutes(-DAY + i), verdict: 'correct' }))
      ),
      { player: 1, at: NOW },
    ]);
    await settle(minutes(31));
    expect(await statusOf(ref)).toBe('retired');
  });
});

describe('lock order', () => {
  it('locks the players before it touches a reference image, the order the vote path takes them', async () => {
    await seedPlayer(pg, 1);
    await seedPlayer(pg, 2);
    await answer(2, await reference(10, '4'), '4');
    await answer(1, await reference(11, '4'), '16', minutes(1));
    const spy = vi.spyOn(pg, 'query');
    await settle(minutes(40));
    const sql = spy.mock.calls.map(([text]) => String(text));
    spy.mockRestore();

    const playerLock = sql.findIndex(
      (q) => /from "NewOrderPlayer"/i.test(q) && /for update/i.test(q)
    );
    const referenceWrite = sql.findIndex((q) => /update "KnightsReferenceImage"/i.test(q));
    expect(playerLock).toBeGreaterThan(-1);
    expect(playerLock).toBeLessThan(referenceWrite);
    expect(sql[playerLock]).toMatch(/order by "userId"/i);
  });
});
