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
// In the past: delete_expired_v3_predictions never deletes a row younger than retention by the database clock.
const NOW = new Date('2026-06-01T04:40:00Z');
const DAY = 24 * 60 * 60 * 1000;

beforeAll(async () => {
  db.pg = await PGlite.create();
  await bootLabelStore(db.pg);
  await db.pg.exec(`CREATE TABLE "Article" ("id" integer PRIMARY KEY, "userId" integer NOT NULL,
      "tosViolation" boolean NOT NULL DEFAULT false, "ingestion" text NOT NULL DEFAULT 'Scanned');
    ALTER TABLE "Model" ADD COLUMN "status" text NOT NULL DEFAULT 'Published';
    ALTER TABLE "ModelVersion" ADD COLUMN "status" text NOT NULL DEFAULT 'Published';
    ALTER TABLE "ModelVersion" ADD COLUMN "trainingStatus" text;
    ALTER TABLE "Model" ADD COLUMN "tosViolation" boolean NOT NULL DEFAULT false;
    ALTER TABLE "Model" ADD COLUMN IF NOT EXISTS "deletedAt" timestamp`);
});

afterAll(async () => {
  await db.pg.close();
});

let clickhouseDeletes: V3Subject[][];
let successes: Date[];
const deps = (last: Date | null = null, over: Partial<V3SweepDeps> = {}): V3SweepDeps => ({
  db: pgliteKysely(() => db.pg),
  deleteClickHouse: async (subjects) => {
    // A loop that stops advancing its cursor fails here instead of growing this array forever.
    if (clickhouseDeletes.length >= 20) throw new Error('deleteClickHouse called over 20 times');
    clickhouseDeletes.push(subjects);
  },
  lastSuccess: async () => last,
  firstRun: async (now) => now,
  recordSuccess: async (at) => {
    successes.push(at);
  },
  now: () => NOW,
  ...over,
});

const run = (sql: string) => db.pg.exec(sql);
const submit = (imageId: number, question: string, predictedAt = NOW, subjectType = 'image') =>
  db.pg.query(`SELECT label_store.submit_prediction($5, $1, 'h', $2, 'x', 'head@abc', $3, $4)`, [
    String(imageId),
    question,
    `run:${subjectType}:${imageId}:${question}:${+predictedAt}`,
    predictedAt,
    subjectType,
  ]);
const eraseAt = (at: Date) =>
  db.pg.query(`UPDATE label_store.erased_subject SET "erasedAt" = $1`, [at]);
const allQuestions = async () =>
  (
    await db.pg.query<{ k: string }>(
      `SELECT s."subjectType" || ':' || s."subjectId" || ':' || p."question" AS k
       FROM label_store.prediction p JOIN label_store.subject s ON s."id" = p."subjectId" ORDER BY 1`
    )
  ).rows.map((r) => r.k);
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
    TRUNCATE "Image", "CsamReport", "User", "Article" RESTART IDENTITY CASCADE;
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
    expect(await sweepV3Shadow(deps())).toEqual({ restricted: 0, expired: 0, erased: 0 });
    expect(clickhouseDeletes).toEqual([]);
    expect(await questionsOn(501)).toEqual(['image.sexual_prompt', 'v3.s2.head']);
    expect(successes).toEqual([NOW]);
  });

  it('deletes a subject that now fails the allow-list, in both stores, and only its V3 rows', async () => {
    await run(`UPDATE "Image" SET "poi" = true WHERE "id" = 501`);
    expect(await sweepV3Shadow(deps())).toMatchObject({ restricted: 1 });
    expect(clickhouseDeletes).toEqual([[{ subjectType: 'image', subjectId: '501' }]]);
    expect(await questionsOn(501)).toEqual(['image.sexual_prompt']);
    expect(await questionsOn(502)).toEqual(['image.sexual_prompt', 'v3.s2.head']);
  });

  it('deletes V3 rows past retention, and neither a younger V3 row nor an old non-V3 row', async () => {
    await submit(501, 'v3.s1.head', new Date(NOW.getTime() - 181 * DAY));
    await submit(501, 'v3.s3.head', new Date(NOW.getTime() - 179 * DAY));
    await submit(501, 'image.old_question', new Date(NOW.getTime() - 400 * DAY));
    expect(await sweepV3Shadow(deps())).toMatchObject({ expired: 1 });
    expect(await questionsOn(501)).toEqual([
      'image.old_question',
      'image.sexual_prompt',
      'v3.s2.head',
      'v3.s3.head',
    ]);
  });

  it('never deletes a V3 row younger than retention, whatever cutoff the caller passes', async () => {
    const realNow = Date.now();
    // The seeded rows are dated NOW, past retention by the real clock.
    await run(`TRUNCATE label_store.subject CASCADE`);
    await submit(501, 'v3.s1.head', new Date(realNow - 181 * DAY));
    await submit(501, 'v3.s3.head', new Date(realNow - DAY));
    await submit(501, 'v3.s4.head', new Date(realNow - 179 * DAY));
    const deleted = await db.pg.query<{ n: number }>(
      `SELECT label_store.delete_expired_v3_predictions(now() + interval '1 day') AS n`
    );
    expect(deleted.rows[0].n).toBe(1);
    expect(await questionsOn(501)).toEqual(['v3.s3.head', 'v3.s4.head']);
  });

  it('crosses pages, and deletes a refused subject only under its own type', async () => {
    await run(`INSERT INTO "Image" ("id", "userId", "url") VALUES (503, 12, 'u-503')`);
    await run(`INSERT INTO "Article" VALUES (501, 12)`);
    await submit(503, 'v3.s2.head');
    // Same id as image 501, another type and owner: still allowed when the image is not.
    await submit(501, 'v3.s2.head', NOW, 'article_text');
    await run(`UPDATE "Image" SET "poi" = true WHERE "id" IN (501, 503)`);
    expect(await sweepV3Shadow(deps(null, { pageSize: 1 }))).toMatchObject({ restricted: 2 });
    expect(clickhouseDeletes).toEqual([
      [{ subjectType: 'image', subjectId: '501' }],
      [{ subjectType: 'image', subjectId: '503' }],
    ]);
    expect(await allQuestions()).toEqual([
      'article_text:501:v3.s2.head',
      'image:501:image.sexual_prompt',
      'image:502:image.sexual_prompt',
      'image:502:v3.s2.head',
    ]);
  });

  it('deletes a subject on a route it does not know, as restricted', async () => {
    await run(`INSERT INTO "Article" VALUES (7, ${OWNER})`);
    await submit(7, 'v3.s2.head', NOW, 'article_text');
    await run('BEGIN');
    try {
      await run(`CREATE OR REPLACE FUNCTION label_store.v3_route(p_subject_type TEXT, p_subject_id TEXT)
                 RETURNS TEXT LANGUAGE sql AS $$ SELECT 'restricted_x' $$`);
      expect(await sweepV3Shadow(deps())).toMatchObject({ restricted: 1 });
      expect(clickhouseDeletes).toEqual([[{ subjectType: 'article_text', subjectId: '7' }]]);
    } finally {
      await run('ROLLBACK');
    }
  });

  it('keeps the label_store rows when the ClickHouse delete fails, so the next run retries', async () => {
    await run(`UPDATE "Image" SET "poi" = true WHERE "id" = 501`);
    const failing = deps(null, {
      deleteClickHouse: async () => {
        throw new Error('ch down');
      },
    });
    await expect(sweepV3Shadow(failing)).rejects.toThrow(/ch down/);
    expect(await questionsOn(501)).toEqual(['image.sexual_prompt', 'v3.s2.head']);
    expect(successes).toEqual([]);
  });

  it('deletes the ClickHouse rows of subjects erased with their owner', async () => {
    await db.pg.query(`SELECT label_store.erase_owner($1)`, [OWNER]);
    await eraseAt(new Date(NOW.getTime() - DAY));
    expect(await sweepV3Shadow(deps())).toMatchObject({ erased: 1 });
    expect(clickhouseDeletes).toEqual([[{ subjectType: 'image', subjectId: '501' }]]);
  });

  it('sends erasures of V3 types inside the window, and no older one or other type', async () => {
    await run(`INSERT INTO "Article" VALUES (7, ${OWNER})`);
    await submit(7, 'v3.s2.head', NOW, 'article_text');
    await db.pg.query(`SELECT label_store.erase_owner($1)`, [OWNER]);
    await eraseAt(new Date(NOW.getTime() - DAY));
    await run(`INSERT INTO label_store.erased_subject VALUES
      ('model', '9', '${new Date(NOW.getTime() - DAY).toISOString()}'),
      ('image', '777', '${new Date(NOW.getTime() - 8 * DAY).toISOString()}')`);
    expect(await sweepV3Shadow(deps(NOW, { pageSize: 1 }))).toMatchObject({ erased: 2 });
    expect(clickhouseDeletes).toEqual([
      [{ subjectType: 'article_text', subjectId: '7' }],
      [{ subjectType: 'image', subjectId: '501' }],
    ]);
  });

  it('with no success yet, sends every erasure, however old', async () => {
    await db.pg.query(`SELECT label_store.erase_owner($1)`, [OWNER]);
    await eraseAt(new Date(NOW.getTime() - 30 * DAY));
    expect(await sweepV3Shadow(deps())).toMatchObject({ erased: 1 });
    expect(clickhouseDeletes).toEqual([[{ subjectType: 'image', subjectId: '501' }]]);
  });

  it('with no success yet, reaches back to the first attempt and fails once that is over 48h old', async () => {
    const first = new Date(NOW.getTime() - 10 * DAY);
    await db.pg.query(`SELECT label_store.erase_owner($1)`, [OWNER]);
    await eraseAt(new Date(first.getTime() + DAY));
    await expect(sweepV3Shadow(deps(null, { firstRun: async () => first }))).rejects.toThrow(
      /over 48h ago/
    );
    expect(clickhouseDeletes).toEqual([[{ subjectType: 'image', subjectId: '501' }]]);
  });

  it('fails the job when the last success is over 48h old, after sweeping erasures back past it', async () => {
    const last = new Date(NOW.getTime() - 10 * DAY);
    await db.pg.query(`SELECT label_store.erase_owner($1)`, [OWNER]);
    // Inside the gap, before the 48h the run allows.
    await eraseAt(new Date(last.getTime() + DAY));
    await expect(sweepV3Shadow(deps(last))).rejects.toThrow(/over 48h ago/);
    expect(clickhouseDeletes).toEqual([[{ subjectType: 'image', subjectId: '501' }]]);
    expect(successes).toEqual([NOW]);
  });

  it('deletes an image whose row is gone, as restricted', async () => {
    await run(`INSERT INTO "Image" ("id", "userId", "url") VALUES (503, 12, 'u-503')`);
    await submit(503, 'v3.s2.head');
    await run(`DELETE FROM "Image" WHERE "id" = 503`);
    expect(await sweepV3Shadow(deps())).toMatchObject({ restricted: 1 });
    expect(clickhouseDeletes).toEqual([[{ subjectType: 'image', subjectId: '503' }]]);
    expect(await questionsOn(503)).toEqual([]);
  });

  it('re-sends erasures from up to 2 days before the last success, and none older', async () => {
    const at = (days: number) => new Date(NOW.getTime() - days * DAY).toISOString();
    await run(`INSERT INTO label_store.erased_subject VALUES
      ('image', '601', '${at(1.9)}'), ('image', '602', '${at(2.1)}')`);
    expect(await sweepV3Shadow(deps(NOW))).toMatchObject({ erased: 1 });
    expect(clickhouseDeletes).toEqual([[{ subjectType: 'image', subjectId: '601' }]]);
  });

  it('passes a last success 47h ago and fails one 49h ago', async () => {
    const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000);
    await expect(sweepV3Shadow(deps(hoursAgo(47)))).resolves.toMatchObject({ erased: 0 });
    await expect(sweepV3Shadow(deps(hoursAgo(49)))).rejects.toThrow(/over 48h ago/);
  });

  it('passes a run whose last success was a day ago', async () => {
    await expect(sweepV3Shadow(deps(new Date(NOW.getTime() - DAY)))).resolves.toMatchObject({
      erased: 0,
    });
  });
});
