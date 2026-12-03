import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { pgliteKysely } from '~/__tests__/pglite-kysely';
import { bootLabelStore } from '~/server/services/__tests__/label-store.fixture';
import { sweepV3Shadow, type V3Subject, type V3SweepDeps } from '../v3-shadow-sweep';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

/**
 * The V3 leg of the label store sweep against the real store: what it deletes from label_store, what it asks
 * ClickHouse to delete, and when it fails the job.
 */

const db = { pg: null as unknown as PGlite };
const OWNER = 11;
const NOW = new Date('2027-06-01T04:40:00Z');
const DAY = 24 * 60 * 60 * 1000;

beforeAll(async () => {
  db.pg = await PGlite.create();
  await bootLabelStore(db.pg);
});

afterAll(async () => {
  await db.pg.close();
});

let clickhouseDeletes: V3Subject[][];
let successes: Date[];
const deps = (last: Date | null = null): V3SweepDeps => ({
  db: pgliteKysely(() => db.pg),
  deleteClickHouse: async (subjects) => {
    clickhouseDeletes.push(subjects);
  },
  lastSuccess: async () => last,
  recordSuccess: async (at) => {
    successes.push(at);
  },
  now: () => NOW,
});

const run = (sql: string) => db.pg.exec(sql);
const submit = (imageId: number, question: string, predictedAt = NOW) =>
  db.pg.query(
    `SELECT label_store.submit_prediction('image', $1, 'h', $2, 'x', 'head@abc', $3, $4)`,
    [String(imageId), question, `run:${imageId}:${question}`, predictedAt]
  );
const eraseAt = (at: Date) =>
  db.pg.query(`UPDATE label_store.erased_subject SET "erasedAt" = $1`, [at]);
const questionsOn = async (imageId: number) =>
  (
    await db.pg.query<{ question: string }>(
      `SELECT p."question" FROM label_store.prediction p
       JOIN label_store.subject s ON s."id" = p."subjectId"
       WHERE s."subjectId" = $1 ORDER BY p."question"`,
      [String(imageId)]
    )
  ).rows.map((r) => r.question);

beforeEach(async () => {
  clickhouseDeletes = [];
  successes = [];
  await run(`
    TRUNCATE label_store.subject, label_store.change, label_store.erased_subject, label_store.erased_owner
      RESTART IDENTITY CASCADE;
    TRUNCATE "Image", "CsamReport", "User" RESTART IDENTITY CASCADE;
    INSERT INTO "User" ("id") VALUES (${OWNER}), (12);
    INSERT INTO "Image" ("id", "userId", "url") VALUES (501, ${OWNER}, 'u-501'), (502, 12, 'u-502');
  `);
  for (const id of [501, 502]) {
    await submit(id, 'v3.s2.head');
    await submit(id, 'image.sexual_prompt');
  }
});

describe('sweepV3Shadow', () => {
  it('deletes nothing while every subject is allowed (the control)', async () => {
    expect(await sweepV3Shadow(deps())).toEqual({ disallowed: 0, expired: 0, erased: 0 });
    expect(clickhouseDeletes).toEqual([]);
    expect(await questionsOn(501)).toEqual(['image.sexual_prompt', 'v3.s2.head']);
    expect(successes).toEqual([NOW]);
  });

  it('deletes a subject that now fails the allow-list, in both stores, and only its V3 rows', async () => {
    await run(`UPDATE "Image" SET "poi" = true WHERE "id" = 501`);
    expect(await sweepV3Shadow(deps())).toMatchObject({ disallowed: 1 });
    expect(clickhouseDeletes).toEqual([[{ subjectType: 'image', subjectId: '501' }]]);
    expect(await questionsOn(501)).toEqual(['image.sexual_prompt']);
    expect(await questionsOn(502)).toEqual(['image.sexual_prompt', 'v3.s2.head']);
  });

  it('deletes label_store rows past retention', async () => {
    await submit(501, 'v3.s1.head', new Date(NOW.getTime() - 181 * DAY));
    expect(await sweepV3Shadow(deps())).toMatchObject({ expired: 1 });
    expect(await questionsOn(501)).toEqual(['image.sexual_prompt', 'v3.s2.head']);
  });

  it('deletes the ClickHouse rows of subjects erased with their owner', async () => {
    await db.pg.query(`SELECT label_store.erase_owner($1)`, [OWNER]);
    await eraseAt(new Date(NOW.getTime() - DAY));
    expect(await sweepV3Shadow(deps())).toMatchObject({ erased: 1 });
    expect(clickhouseDeletes).toEqual([[{ subjectType: 'image', subjectId: '501' }]]);
  });

  it('fails the job when the last success is over 48h old, after sweeping erasures back past it', async () => {
    const last = new Date(NOW.getTime() - 10 * DAY);
    await db.pg.query(`SELECT label_store.erase_owner($1)`, [OWNER]);
    // Outside the 7-day window, inside the gap.
    await eraseAt(new Date(last.getTime() + DAY));
    await expect(sweepV3Shadow(deps(last))).rejects.toThrow(/over 48h ago/);
    expect(clickhouseDeletes).toEqual([[{ subjectType: 'image', subjectId: '501' }]]);
    expect(successes).toEqual([NOW]);
  });

  it('passes a run whose last success was a day ago', async () => {
    await expect(sweepV3Shadow(deps(new Date(NOW.getTime() - DAY)))).resolves.toMatchObject({
      erased: 0,
    });
  });
});
