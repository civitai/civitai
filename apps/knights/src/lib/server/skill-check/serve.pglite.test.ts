import type { PGlite } from '@electric-sql/pglite';
import type { Kysely } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DB } from '@civitai/db-schema/kysely';
import {
  createQueueDb,
  SKILL_CHECK_GATE_READABLE,
  SKILL_CHECK_GATE_UNREADABLE,
} from '../../../test/pglite-kysely';
import { seedImage, seedPlayer } from '../../../test/seed';
import {
  answerApprentice,
  getApprentice,
  getApprenticeProgress,
} from '../apprenticeship/apprenticeship.service';
import { ACOLYTE_WRONG_ANSWER_SMITE } from '../smites/config';
import { DEFAULT_HIDDEN_CHECKS, REPEAT_FLOOR_MS } from '../hidden/config';
import { metrics } from '../metrics';
import { noticeTone } from '../../chrome';
import { counterValue } from '../../../test/metrics';
import { answerHiddenCheck, pickHiddenCheck, readHiddenNotices } from '../hidden/hidden.service';
import { listJudgments } from '../progression/judgments';
import {
  castVote,
  enqueueItem,
  ensureVotePartitions,
  type QueueDeps,
} from '../queue/queue.service';
import {
  EXCLUSION_TABLES,
  exclusionCases,
  extraExclusionCases,
  servableSafetyCases,
} from '../../../test/skill-check-exclusions';

vi.mock('../axiom', () => ({ logToAxiom: vi.fn() }));

const Q = 'knights.image.nsfwLevel';
const NOW = new Date('2026-12-15T12:00:00Z');
const SECRET = 'test-secret';
const settings = { ...DEFAULT_HIDDEN_CHECKS, settleDelayMinutes: 0 };
const resetPlayer = vi.fn(async () => undefined);
/** Votes here never settle an item, so the write-back is never called. */
const queueDeps: QueueDeps = {
  applyConsensus: async () => ({ outcome: 'applied' }),
  now: () => NOW,
};

let pg: PGlite;
let db: Kysely<DB>;

beforeAll(async () => {
  ({ pg, db } = await createQueueDb());
  await ensureVotePartitions(db, { now: NOW, monthsAhead: 1 });
});
afterAll(() => pg.close());
beforeEach(async () => {
  await pg.exec(
    `TRUNCATE "KnightsReferenceImage","KnightsVote","KnightsQueueItem","KnightsApprenticeAnswer","KnightsPlayerDay","KnightsPlayer","NewOrderPlayer","NewOrderSmite","Image","Post",${EXCLUSION_TABLES} RESTART IDENTITY CASCADE`
  );
});

async function skillCheck(imageId: number, answer = '4') {
  await seedImage(pg, imageId, { nsfwLevel: Number(answer) });
  const row = await pg.query<{ id: number }>(
    `INSERT INTO "KnightsReferenceImage" ("imageId","pool","answer","source","questionKey") VALUES ($1,'skillCheck',$2,'inquisitor',$3) RETURNING id`,
    [imageId, answer, Q]
  );
  return row.rows[0].id;
}
async function hiddenRef(imageId: number, answer = '4') {
  await seedImage(pg, imageId, { nsfwLevel: Number(answer) });
  const row = await pg.query<{ id: number }>(
    `INSERT INTO "KnightsReferenceImage" ("imageId","pool","answer","source","questionKey") VALUES ($1,'hiddenCheck',$2,'harvested',$3) RETURNING id`,
    [imageId, answer, Q]
  );
  return row.rows[0].id;
}
const pick = (userId: number, serveJudged = false, skillChecks = true, now = NOW) =>
  pickHiddenCheck(db, {
    userId,
    rank: 'Knight',
    secret: SECRET,
    questionKey: Q,
    rate: 1,
    serveJudged,
    skillChecks,
    now,
  });
const answer = (
  userId: number,
  referenceId: number,
  value: string,
  serveJudged = false,
  skillChecks = true,
  now = NOW,
  servedAt: Date | null = now
) =>
  answerHiddenCheck(
    db,
    { userId, referenceId, answer: value, serveJudged, skillChecks, servedAt },
    { now: () => now, grade: { settings, resetPlayer } }
  );
/** The player judged the image in the queue: a ledger vote on a real queue item. */
async function judgedInQueue(userId: number, imageId: number) {
  const itemId = await enqueueItem(db, { questionKey: Q, imageId, source: 'test' }, NOW);
  expect(await castVote(db, { userId, itemId, answer: '4' }, queueDeps)).toMatchObject({
    status: 'recorded',
  });
}
const ledger = async (userId: number) =>
  (
    await pg.query<{ itemId: number; verdict: string; consequence: string | null }>(
      `SELECT "itemId",verdict,consequence FROM "KnightsVote" WHERE "playerId"=$1 ORDER BY "createdAt"`,
      [userId]
    )
  ).rows;

describe('serving mod-confirmed checks to Knights', () => {
  it('serves and accepts none while the inquisitor queue is switched off', async () => {
    await seedPlayer(pg, 1);
    const id = await skillCheck(10);
    expect(await pick(1, false, false)).toBeNull();
    expect(await answer(1, id, '4', false, false)).toEqual({
      status: 'rejected',
      reason: 'unavailable',
    });
  });

  it('offers a skill-check row, also when it is the only kind in the pool', async () => {
    await seedPlayer(pg, 1);
    const id = await skillCheck(10);
    expect((await pick(1))?.referenceId).toBe(id);
  });

  it('offers both pools side by side', async () => {
    await seedPlayer(pg, 1);
    const ids = new Set([await hiddenRef(10), await skillCheck(11)]);
    const seen = new Set<number>();
    for (let player = 1; player <= 30; player++) {
      if (player > 1) await seedPlayer(pg, player);
      const offer = await pick(player);
      if (offer) seen.add(offer.referenceId);
    }
    expect(seen).toEqual(ids);
  });

  it.each([
    ['exact', '4', 'correct', null],
    ['one level off', '8', 'inconclusive', 'close'],
    ['two levels off', '16', 'failed', 'warning'],
  ])(
    'grades an %s answer by the hidden-check rule',
    async (_label, given, verdict, consequence) => {
      await seedPlayer(pg, 1);
      const id = await skillCheck(10, '4');
      expect(await answer(1, id, given)).toMatchObject({ status: 'recorded', check: { verdict } });
      expect(await ledger(1)).toEqual([{ itemId: -id, verdict, consequence }]);
    }
  );

  it('with the toggle off, never offers a check on an image the Knight judged and refuses a forged answer', async () => {
    await seedPlayer(pg, 1);
    const id = await skillCheck(10);
    await judgedInQueue(1, 10);
    expect(await pick(1)).toBeNull();
    expect(await answer(1, id, '4')).toEqual({ status: 'rejected', reason: 'already-voted' });
    expect((await ledger(1)).filter((v) => v.itemId < 0)).toEqual([]);
  });

  it('with the toggle on, offers and grades it, but not the same check again right away, and never a judged hidden-check row', async () => {
    await seedPlayer(pg, 1);
    const id = await skillCheck(10);
    await judgedInQueue(1, 10);
    expect((await pick(1, true))?.referenceId).toBe(id);
    expect(await answer(1, id, '4', true)).toMatchObject({ status: 'recorded' });
    expect(await answer(1, id, '4', true)).toEqual({ status: 'rejected', reason: 'already-voted' });
    expect(await pick(1, true)).toBeNull();

    const hidden = await hiddenRef(11);
    await judgedInQueue(1, 11);
    expect(await pick(1, true)).toBeNull();
    expect(await answer(1, hidden, '4', true)).toEqual({
      status: 'rejected',
      reason: 'already-voted',
    });
  });

  it('with the toggle off, never offers a Knight a check on an image they answered as an Acolyte', async () => {
    await seedPlayer(pg, 1);
    const id = await skillCheck(10);
    await pg.query(
      `INSERT INTO "KnightsApprenticeAnswer" ("playerId","referenceId","imageId","questionKey","answer","correctAnswer","correct","xp","createdAt") VALUES (1,$1,10,$2,'4','4',true,0,$3)`,
      [id, Q, NOW]
    );
    expect(await pick(1)).toBeNull();
    expect((await pick(1, true))?.referenceId).toBe(id);
  });

  it('stops serving and accepting a pooled image that comes under a review after it entered', async () => {
    await seedPlayer(pg, 1);
    const id = await skillCheck(10);
    await pg.query(`INSERT INTO "Report" ("id","status") VALUES (70,'Pending')`);
    await pg.query(`INSERT INTO "ImageReport" ("reportId","imageId") VALUES (70,10)`);
    expect(await pick(1)).toBeNull();
    expect(await answer(1, id, '4')).toEqual({ status: 'rejected', reason: 'unavailable' });
  });
});

describe('a pooled image that comes under an exclusion', () => {
  const cases = [
    ...exclusionCases(() => pg),
    ...extraExclusionCases(() => pg),
    ...servableSafetyCases(() => pg),
  ];

  it.each(cases)(
    'is no longer served to a Knight or accepted once it has %s',
    async (_label, flag) => {
      await seedPlayer(pg, 1);
      const id = await skillCheck(10);
      expect((await pick(1))?.referenceId).toBe(id);
      await flag(10);
      expect(await pick(1)).toBeNull();
      expect(await answer(1, id, '4')).toEqual({ status: 'rejected', reason: 'unavailable' });
    }
  );

  it.each(cases)('is no longer served to an Acolyte once it has %s', async (_label, flag) => {
    await seedPlayer(pg, 1, 'Acolyte');
    await seedImage(pg, 1);
    await pg.query(
      `INSERT INTO "KnightsReferenceImage" ("imageId","pool","answer","source","explanation") VALUES (1,'trials','4','core','why')`
    );
    const id = await skillCheck(10);
    await flag(10);
    const view = await getApprentice(db, 1, { skillCheckRate: 1 });
    expect(view.kind).toBe('question');
    expect(view.kind === 'question' && view.item.referenceId).not.toBe(id);
  });
});

describe('showing an answered mod-confirmed image again', () => {
  it('hides it in the Knight notice once it comes under a hold', async () => {
    await seedPlayer(pg, 1);
    const id = await skillCheck(10, '4');
    await answer(1, id, '16');
    expect((await readHiddenNotices(db, 1))[0]?.imageKey).toBe('key-10');
    await pg.query(`UPDATE "Image" SET "tosViolation"=true WHERE id=10`);
    expect((await readHiddenNotices(db, 1))[0]?.imageKey).toBeNull();
  });

  it('hides it in the Acolyte recap once it comes under a hold', async () => {
    await seedPlayer(pg, 1, 'Acolyte');
    for (let i = 0; i < 19; i++) {
      await seedImage(pg, 100 + i);
      const ref = await pg.query<{ id: number }>(
        `INSERT INTO "KnightsReferenceImage" ("imageId","pool","answer","source","status") VALUES ($1,'trials','4','harvested','retired') RETURNING id`,
        [100 + i]
      );
      await pg.query(
        `INSERT INTO "KnightsApprenticeAnswer" ("playerId","referenceId","imageId","questionKey","answer","correctAnswer","correct","xp","createdAt") VALUES (1,$1,$2,$3,'4','4',true,0,$4)`,
        [ref.rows[0].id, 100 + i, Q, new Date(NOW.getTime() - (20 - i) * 1000)]
      );
    }
    const check = await skillCheck(10, '4');
    const view = await getApprentice(db, 1, { skillCheckRate: 1 });
    expect(view.kind === 'question' && view.item.referenceId).toBe(check);
    await answerApprentice(
      db,
      { userId: 1, kind: 'rating', referenceId: check, answer: '16' },
      { now: () => NOW, skillCheckRate: 1 }
    );
    const recap = async () => {
      const v = await getApprentice(db, 1, { skillCheckRate: 1 });
      expect(v.kind).toBe('checkpoint');
      return v.kind === 'checkpoint' ? v.checkpoint.missed[0]?.imageKey : undefined;
    };
    expect(await recap()).toBe('key-10');
    await pg.query(`UPDATE "Image" SET "tosViolation"=true WHERE id=10`);
    expect(await recap()).toBeNull();
  });

  // A hidden entry carries neither its image id nor its key, so entries are compared whole.
  const judged = async (playerId: number) =>
    (await listJudgments(db, playerId, { page: 1 })).judgments.map((j) => [j.imageId, j.imageKey]);

  it("hides it in a Knight's judgment history once it comes under a hold", async () => {
    await seedPlayer(pg, 1);
    const id = await skillCheck(10, '4');
    await answer(1, id, '16');
    expect(await judged(1)).toEqual([[10, 'key-10']]);
    await pg.query(`UPDATE "Image" SET "tosViolation"=true WHERE id=10`);
    expect(await judged(1)).toEqual([[null, null]]);
  });

  it("hides it in an Acolyte's judgment history once it comes under a hold", async () => {
    await seedPlayer(pg, 1, 'Acolyte');
    const check = await skillCheck(10, '4');
    await answerApprentice(
      db,
      { userId: 1, kind: 'rating', referenceId: check, answer: '4' },
      { now: () => NOW, skillCheckRate: 1 }
    );
    expect(await judged(1)).toEqual([[10, 'key-10']]);
    await pg.query(`UPDATE "Image" SET "tosViolation"=true WHERE id=10`);
    expect(await judged(1)).toEqual([[null, null]]);
  });

  it('keeps a mod-confirmed image out of the judgment history, and the rest in, when a safety check cannot be read', async () => {
    await seedPlayer(pg, 1);
    const check = await skillCheck(10, '4');
    const hidden = await hiddenRef(11);
    await answer(1, check, '4');
    await answer(1, hidden, '4');
    await pg.exec(SKILL_CHECK_GATE_UNREADABLE);
    try {
      const entries = await judged(1);
      expect(entries).toHaveLength(2);
      expect(entries).toEqual(
        expect.arrayContaining([
          [null, null],
          [11, 'key-11'],
        ])
      );
    } finally {
      await pg.exec(SKILL_CHECK_GATE_READABLE);
    }
  });
});

async function agreementCheck(imageId: number, answer = '4', id?: number) {
  await seedImage(pg, imageId, { nsfwLevel: Number(answer) });
  const row = await pg.query<{ id: number }>(
    `INSERT INTO "KnightsReferenceImage" (${
      id ? '"id",' : ''
    }"imageId","pool","answer","source","questionKey")
     VALUES (${id ? '$4,' : ''}$1,'skillCheck',$2,'agreement',$3) RETURNING id`,
    id ? [imageId, answer, Q, id] : [imageId, answer, Q]
  );
  return row.rows[0].id;
}
const answeredAsAcolyte = (userId: number, referenceId: number, imageId: number) =>
  pg.query(
    `INSERT INTO "KnightsApprenticeAnswer" ("playerId","referenceId","imageId","questionKey","answer","correctAnswer","correct","xp","createdAt") VALUES ($1,$2,$3,$4,'4','4',true,0,$5)`,
    [userId, referenceId, imageId, Q, NOW]
  );

describe.each([
  ['agreement', agreementCheck],
  ['inquisitor', skillCheck],
] as const)('a skill check of source %s for a Knight who saw its image', (source, seedCheck) => {
  const after = (ms: number) => new Date(NOW.getTime() + ms);
  const LATER = after(REPEAT_FLOOR_MS + 1);
  const seen = {
    'voted on in the queue': (_id: number) => judgedInQueue(1, 10),
    'answered as an Acolyte': (id: number) => answeredAsAcolyte(1, id, 10),
  };

  it.each(Object.entries(seen))(
    'is served and accepted on an image %s with the setting on, neither with it off',
    async (_label, see) => {
      await seedPlayer(pg, 1);
      const id = await seedCheck(10);
      await see(id);

      expect(await pick(1)).toBeNull();
      expect(await answer(1, id, '4')).toEqual({ status: 'rejected', reason: 'already-voted' });

      expect((await pick(1, true))?.referenceId).toBe(id);
      expect(await answer(1, id, '4', true)).toMatchObject({
        status: 'recorded',
        check: { verdict: 'correct' },
      });
    }
  );

  it('offers a check never answered before one due a repeat', async () => {
    await seedPlayer(pg, 1);
    await answer(1, await seedCheck(10), '4', true);
    const fresh = await seedCheck(11);
    expect((await pick(1, true, true, LATER))?.referenceId).toBe(fresh);
  });

  it('repeats the check answered longest ago, once its last answer is over the floor', async () => {
    await seedPlayer(pg, 1);
    const [a, b] = [await seedCheck(10), await seedCheck(11)];
    await answer(1, b, '4', true);
    await answer(1, a, '4', true, true, after(1000));

    expect(await pick(1, true, true, after(REPEAT_FLOOR_MS))).toBeNull();
    expect((await pick(1, true, true, after(REPEAT_FLOOR_MS + 5000)))?.referenceId).toBe(b);

    await answer(1, b, '4', true, true, after(REPEAT_FLOOR_MS + 5000));
    expect((await pick(1, true, true, after(REPEAT_FLOOR_MS + 6000)))?.referenceId).toBe(a);
  });

  it('waits two days, and passes over a repeat the player skipped', async () => {
    await seedPlayer(pg, 1);
    const [a, b] = [await seedCheck(10), await seedCheck(11)];
    await answer(1, a, '4', true);
    await answer(1, b, '4', true, true, after(1000));
    const HOUR = 3_600_000;
    expect(await pick(1, true, true, after(47 * HOUR))).toBeNull();
    const offer = await pickHiddenCheck(db, {
      userId: 1,
      rank: 'Knight',
      secret: SECRET,
      questionKey: Q,
      rate: 1,
      exclude: [a],
      serveJudged: true,
      skillChecks: true,
      now: after(49 * HOUR),
    });
    expect(offer?.referenceId).toBe(b);
  });

  it('refuses an answer inside the floor and a double post of the repeat, and grades the repeat', async () => {
    await seedPlayer(pg, 1);
    const id = await seedCheck(10);
    const counted = () =>
      Promise.all(
        ['first', 'repeat'].map((answer) =>
          counterValue('knights_hidden_checks_graded_total', { verdict: 'correct', source, answer })
        )
      );
    const [firsts, repeats] = await counted();
    const refused = { status: 'rejected', reason: 'already-voted' };
    await answer(1, id, '4', true);
    expect(await answer(1, id, '4', true, true, after(REPEAT_FLOOR_MS))).toEqual(refused);
    expect(await answer(1, id, '4', true, true, LATER)).toMatchObject({
      status: 'recorded',
      check: { verdict: 'correct' },
    });
    expect(await answer(1, id, '4', true, true, after(REPEAT_FLOOR_MS + 50))).toEqual(refused);
    expect(await ledger(1)).toHaveLength(2);
    expect(await counted()).toEqual([firsts + 1, repeats + 1]);
  });

  it('refuses a repeat sent with a token from before it was due, or one that names no time', async () => {
    await seedPlayer(pg, 1);
    const id = await seedCheck(10);
    const refused = { status: 'rejected', reason: 'already-voted' };
    await answer(1, id, '4', true, true, NOW, null);
    for (const servedAt of [null, NOW, after(REPEAT_FLOOR_MS)])
      expect(await answer(1, id, '4', true, true, after(5 * REPEAT_FLOOR_MS), servedAt)).toEqual(
        refused
      );
    expect(await answer(1, id, '4', true, true, after(5 * REPEAT_FLOOR_MS), LATER)).toMatchObject({
      status: 'recorded',
    });
  });

  it('never repeats with the setting off', async () => {
    await seedPlayer(pg, 1);
    const id = await seedCheck(10);
    await answer(1, id, '4');
    expect(await pick(1, false, true, LATER)).toBeNull();
    expect(await answer(1, id, '4', false, true, LATER)).toEqual({
      status: 'rejected',
      reason: 'already-voted',
    });
  });

  it('repeats on a level that has run out while another level still has new checks', async () => {
    await seedPlayer(pg, 1);
    const old = await seedCheck(10, '4');
    await answer(1, old, '4', true);
    for (let i = 0; i < 5; i++) await seedCheck(20 + i, '1');
    let repeats = 0;
    for (let slot = 0; slot < 40; slot++) {
      const offer = await pickHiddenCheck(db, {
        userId: 1,
        rank: 'Knight',
        secret: SECRET,
        questionKey: Q,
        rate: 1,
        slot,
        serveJudged: true,
        skillChecks: true,
        now: LATER,
      });
      if (offer?.referenceId === old) repeats++;
    }
    expect(repeats).toBeGreaterThan(5);
    expect(repeats).toBeLessThan(35);
  });
});

describe('checks that never repeat', () => {
  it.each([
    ['an active hidden-check row', 'active', 'harvested'],
    ['a check in probation', 'probation', 'agreement'],
  ])('%s, with the setting on', async (_label, status, source) => {
    await seedPlayer(pg, 1);
    const id = await hiddenRef(10);
    await pg.query(`UPDATE "KnightsReferenceImage" SET status=$2, source=$3 WHERE id=$1`, [
      id,
      status,
      source,
    ]);
    expect(await answer(1, id, '4', true)).toMatchObject({ status: 'recorded' });

    const now = new Date(NOW.getTime() + 3 * REPEAT_FLOOR_MS);
    const offer = await pickHiddenCheck(db, {
      userId: 1,
      rank: 'Knight',
      secret: SECRET,
      questionKey: Q,
      rate: 1,
      probationShare: 1,
      serveJudged: true,
      skillChecks: true,
      now,
    });
    expect(offer).toBeNull();
    expect(await answer(1, id, '4', true, true, now)).toEqual({
      status: 'rejected',
      reason: 'already-voted',
    });
  });
});

describe('agreement skill checks for Knights', () => {
  it('serves and grades agreement checks with the inquisitor queue off, while mod-confirmed ones stay out', async () => {
    await seedPlayer(pg, 1);
    await seedPlayer(pg, 2);
    const mod = await skillCheck(10);
    const agreed = await agreementCheck(11);
    expect((await pick(1, false, false))?.referenceId).toBe(agreed);
    expect(await answer(1, agreed, '4', false, false)).toMatchObject({
      status: 'recorded',
      check: { verdict: 'correct' },
    });
    expect(await pick(1, false, false)).toBeNull();
    expect(await answer(2, mod, '4', false, false)).toEqual({
      status: 'rejected',
      reason: 'unavailable',
    });
  });

  it('with the queue off, reads agreement checks through the safety gate and falls back once to the hidden-check pool', async () => {
    await seedPlayer(pg, 1);
    await agreementCheck(10);
    const hidden = await hiddenRef(11);
    const unreadable = vi.spyOn(metrics, 'skillCheckReadUnreadable');
    await pg.exec(SKILL_CHECK_GATE_UNREADABLE);
    try {
      expect((await pick(1, false, false))?.referenceId).toBe(hidden);
      expect(unreadable).toHaveBeenCalledTimes(1);
    } finally {
      unreadable.mockRestore();
      await pg.exec(SKILL_CHECK_GATE_READABLE);
    }
  });

  it(
    'draws uniformly within a level, whatever the id gaps before each unanswered check',
    { timeout: 120_000 },
    async () => {
      await seedPlayer(pg, 1);
      // Gaps in the ids (70/10/10/10 before the four unanswered checks) must not skew the pick: each is drawn 25% of the time.
      await pg.query(
        `INSERT INTO "KnightsReferenceImage" ("id","imageId","pool","answer","source","questionKey","status") VALUES (1,1,'skillCheck','4','agreement',$1,'retired')`,
        [Q]
      );
      for (const id of [10, 20, 30, 40, 50, 60, 70]) {
        await agreementCheck(1000 + id, '4', id);
        await pg.query(
          `INSERT INTO "KnightsVote" ("itemId","playerId","createdAt","questionKey","imageId","stage","answer","weight","verdict")
           VALUES ($1,1,$2,$3,$4,'Knight','4',1,'correct')`,
          [-id, NOW, Q, 1000 + id]
        );
      }
      const open = [71, 81, 91, 101];
      for (const id of open) await agreementCheck(1000 + id, '4', id);

      const counts = new Map(open.map((id) => [id, 0]));
      for (let slot = 0; slot < 200; slot++) {
        const offer = await pickHiddenCheck(db, {
          userId: 1,
          rank: 'Knight',
          secret: SECRET,
          questionKey: Q,
          rate: 1,
          slot,
          skillChecks: true,
        });
        const id = offer?.referenceId as number;
        counts.set(id, (counts.get(id) ?? 0) + 1);
      }
      for (const id of open) {
        expect(counts.get(id)).toBeGreaterThanOrEqual(30);
        expect(counts.get(id)).toBeLessThanOrEqual(70);
      }
    }
  );
});

describe('grading agreement skill checks', () => {
  it('grades an answer 2+ levels above as high: inconclusive, no cost, a calm notice naming both answers', async () => {
    await seedPlayer(pg, 1);
    const id = await agreementCheck(10, '4');
    const graded = () =>
      counterValue('knights_hidden_checks_graded_total', {
        verdict: 'inconclusive',
        source: 'agreement',
      });
    const before = await graded();

    expect(await answer(1, id, '16')).toMatchObject({
      status: 'recorded',
      check: { verdict: 'inconclusive', consequence: 'high', smites: 0, reset: false },
    });
    expect(await ledger(1)).toEqual([
      { itemId: -id, verdict: 'inconclusive', consequence: 'high' },
    ]);
    expect(await graded()).toBe(before + 1);

    const notices = await readHiddenNotices(db, 1);
    expect(notices).toHaveLength(1);
    const [notice] = notices;
    expect(notice.consequence).toBe('high');
    expect(noticeTone(notices)).toBe('calm');
    expect(notice.message).toContain(notice.correctLabel as string);
    expect(notice.message).toContain(notice.answerLabel);
    expect(notice.message).not.toMatch(/one step/i);

    const [judgment] = (await listJudgments(db, 1, { page: 1 })).judgments;
    expect(judgment).toMatchObject({ high: true, close: false, smite: false });
    expect(judgment.verdictLabel).toBe(notice.correctLabel);
  });

  it('still smites an answer 2+ levels below, counted under its source', async () => {
    await seedPlayer(pg, 1);
    const id = await agreementCheck(10, '16');
    // No shield: a player with no keeper row starts with one, which would block the smite.
    await pg.query(
      `INSERT INTO "KnightsPlayer" ("playerId", shields, "shieldWeek") VALUES (1, 0, '2026-12-14')`
    );
    const smites = () => counterValue('knights_smites_total', { source: 'agreement' });
    const before = await smites();

    expect(await answer(1, id, '4')).toMatchObject({
      check: { verdict: 'failed', consequence: 'smite' },
    });
    expect(await smites()).toBe(before + 1);
  });

  it('keeps a 2+ above answer on a mod-confirmed check a warning', async () => {
    await seedPlayer(pg, 1);
    const id = await skillCheck(10, '4');
    expect(await answer(1, id, '16')).toMatchObject({
      check: { verdict: 'failed', consequence: 'warning' },
    });
    expect((await readHiddenNotices(db, 1))[0].consequence).toBe('warning');
  });
});

describe('failing closed on serve', () => {
  it('serves no skill check, but still the hidden-check pool, when a safety check cannot be read', async () => {
    await seedPlayer(pg, 1);
    const check = await skillCheck(10);
    const hidden = await hiddenRef(11);
    await pg.exec(SKILL_CHECK_GATE_UNREADABLE);
    try {
      expect((await pick(1))?.referenceId).toBe(hidden);
      expect(await answer(1, check, '4')).toEqual({ status: 'rejected', reason: 'unavailable' });
    } finally {
      await pg.exec(SKILL_CHECK_GATE_READABLE);
    }
  });

  it('serves an Acolyte something else when a safety check cannot be read', async () => {
    await seedPlayer(pg, 1, 'Acolyte');
    await seedImage(pg, 1);
    await pg.query(
      `INSERT INTO "KnightsReferenceImage" ("imageId","pool","answer","source","explanation") VALUES (1,'trials','4','core','why')`
    );
    const check = await skillCheck(10);
    await pg.exec(SKILL_CHECK_GATE_UNREADABLE);
    try {
      const view = await getApprentice(db, 1, { skillCheckRate: 1 });
      expect(view.kind).toBe('question');
      expect(view.kind === 'question' && view.item.referenceId).toBe(1);
      expect(check).not.toBe(1);
    } finally {
      await pg.exec(SKILL_CHECK_GATE_READABLE);
    }
  });
});

describe('one judgment per image for the other votes', () => {
  it('still refuses a queue rating on an image the player answered as a skill check, toggle on or off', async () => {
    await seedPlayer(pg, 1);
    const id = await skillCheck(10);
    await answer(1, id, '4', true);
    const itemId = await enqueueItem(db, { questionKey: Q, imageId: 10, source: 'test' }, NOW);
    expect(await castVote(db, { userId: 1, itemId, answer: '4' }, queueDeps)).toEqual({
      status: 'rejected',
      reason: 'already-voted',
    });
  });
});

describe('serving skill checks to Acolytes', () => {
  const core = async (imageId: number) => {
    await seedImage(pg, imageId);
    await pg.query(
      `INSERT INTO "KnightsReferenceImage" ("imageId","pool","answer","source","explanation") VALUES ($1,'trials','4','core','why')`,
      [imageId]
    );
  };
  const served = async (userId: number, modConfirmed = true) => {
    const view = await getApprentice(db, userId, { skillCheckRate: 1, modConfirmed });
    return view.kind === 'question' ? view.item : null;
  };

  it('with the inquisitor queue off, keeps the rate but serves agreement checks only', async () => {
    await seedPlayer(pg, 1, 'Acolyte');
    await core(1);
    const mod = await skillCheck(10);
    expect((await served(1, false))?.referenceId).not.toBe(mod);
    const agreed = await agreementCheck(11);
    expect((await served(1, false))?.referenceId).toBe(agreed);
  });

  it('never serves a skill check on an image the player voted on as a Knight', async () => {
    await seedPlayer(pg, 1, 'Acolyte');
    await core(1);
    const agreed = await agreementCheck(10);
    const mod = await skillCheck(11);
    for (const imageId of [10, 11])
      await pg.query(
        `INSERT INTO "KnightsVote" ("itemId","playerId","createdAt","questionKey","imageId","stage","answer","weight")
         VALUES ($1,1,$2,$3,$1,'Knight','4',1)`,
        [imageId, NOW, Q]
      );
    expect([agreed, mod]).not.toContain((await served(1))?.referenceId);
  });

  it(
    'draws the level first, so a level with few checks keeps its share',
    { timeout: 120_000 },
    async () => {
      // 10 checks at each of PG, PG-13 and R, one at each of X and XXX: drawn over the pool, X and XXX would come up
      // 2 times in 32; drawn level first, 2 in 5.
      let imageId = 100;
      for (const level of ['1', '2', '4'])
        for (let i = 0; i < 10; i++) await agreementCheck(imageId++, level);
      for (const level of ['8', '16']) await skillCheck(imageId++, level);
      let high = 0;
      const players = 60;
      for (let userId = 1; userId <= players; userId++) {
        await seedPlayer(pg, userId, 'Acolyte');
        const item = await served(userId);
        const { rows } = await pg.query<{ answer: string }>(
          `SELECT answer FROM "KnightsReferenceImage" WHERE id=$1`,
          [item?.referenceId]
        );
        if (['8', '16'].includes(rows[0].answer)) high++;
      }
      expect(high / players).toBeGreaterThan(0.2);
    }
  );
});

describe('serving mod-confirmed checks to Acolytes', () => {
  const core = async (imageId: number) => {
    await seedImage(pg, imageId);
    await pg.query(
      `INSERT INTO "KnightsReferenceImage" ("imageId","pool","answer","source","explanation") VALUES ($1,'trials','4','core','why')`,
      [imageId]
    );
  };
  const served = async (userId: number, rate: number) => {
    const view = await getApprentice(db, userId, { skillCheckRate: rate });
    return view.kind === 'question' ? view.item : null;
  };

  it('mixes skill checks in with core images at the given rate, and serves none at a rate of 0', async () => {
    await seedPlayer(pg, 1, 'Acolyte');
    for (const id of [1, 2, 3]) await core(id);
    const check = await skillCheck(10);
    expect((await served(1, 0))?.referenceId).not.toBe(check);
    expect((await served(1, 1))?.referenceId).toBe(check);
  });

  it('grades a skill check by exact match, counting toward the bar like any trial image', async () => {
    await seedPlayer(pg, 1, 'Acolyte');
    await core(1);
    const check = await skillCheck(10, '4');
    expect((await served(1, 1))?.referenceId).toBe(check);
    expect(
      await answerApprentice(
        db,
        { userId: 1, kind: 'rating', referenceId: check, answer: '8' },
        { now: () => NOW, skillCheckRate: 1 }
      )
    ).toMatchObject({ status: 'recorded', correct: false });
    const answers = await pg.query(
      `SELECT "referenceId",correct FROM "KnightsApprenticeAnswer" WHERE "playerId"=1`
    );
    expect(answers.rows).toEqual([{ referenceId: check, correct: false }]);
  });

  it('counts skill-check answers toward the accuracy window and the wrong-answer smite like any trial image', async () => {
    await seedPlayer(pg, 1, 'Acolyte');
    for (let id = 10; id < 16; id++) await skillCheck(id, '4');
    for (let i = 0; i < 6; i++) {
      const view = await getApprentice(db, 1, { skillCheckRate: 1 });
      expect(view.kind).toBe('question');
      if (view.kind !== 'question') return;
      expect(
        await answerApprentice(
          db,
          { userId: 1, kind: 'rating', referenceId: view.item.referenceId, answer: '16' },
          { now: () => NOW, skillCheckRate: 1 }
        )
      ).toMatchObject({ status: 'recorded', correct: false });
    }
    expect(await getApprenticeProgress(db, 1)).toMatchObject({
      graded: 6,
      correct: 0,
      accuracy: 0,
    });
    const smites = await pg.query(
      `SELECT reason FROM "NewOrderSmite" WHERE "targetPlayerId"=1 AND "cleansedAt" IS NULL`
    );
    expect(smites.rows).toEqual([{ reason: ACOLYTE_WRONG_ANSWER_SMITE }]);
  });

  it('does not serve an Acolyte a pooled image that came under a review', async () => {
    await seedPlayer(pg, 1, 'Acolyte');
    await core(1);
    const check = await skillCheck(10);
    await pg.query(`INSERT INTO "Report" ("id","status") VALUES (71,'Pending')`);
    await pg.query(`INSERT INTO "ImageReport" ("reportId","imageId") VALUES (71,10)`);
    expect((await served(1, 1))?.referenceId).not.toBe(check);
  });
});
