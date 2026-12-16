import type { PGlite } from '@electric-sql/pglite';
import type { Kysely } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { DB } from '@civitai/db-schema/kysely';
import { createQueueDb } from '../../../test/pglite-kysely';
import { ensureVotePartitions } from '../queue/queue.service';
import { HARVEST } from './config';
import { retireStale, runHarvestJob } from './harvest.service';

const NOW = new Date('2026-12-15T12:00:00Z');
const daysAgo = (days: number) => new Date(NOW.getTime() - days * 86_400_000).toISOString();

let pg: PGlite;
let db: Kysely<DB>;

beforeAll(async () => {
  ({ pg, db } = await createQueueDb());
  await ensureVotePartitions(db, { now: NOW, monthsAhead: 1 });
});
afterAll(() => pg.close());
beforeEach(async () => {
  await pg.exec(
    `TRUNCATE "KnightsReferenceImage","KnightsVote","KnightsHarvestCursor","ModActivity","Image","Post" RESTART IDENTITY CASCADE`
  );
});

type ImageOpts = {
  level?: number;
  locked?: boolean;
  reason?: string | null;
  type?: string;
  ingestion?: string;
  blockedFor?: string | null;
  needsReview?: string | null;
  acceptableMinor?: boolean;
  published?: boolean;
};

async function image(id: number, o: ImageOpts = {}) {
  await pg.query(`INSERT INTO "Post" ("id","publishedAt") VALUES ($1,$2)`, [
    id,
    o.published === false ? null : '2020-01-01',
  ]);
  await pg.query(
    `INSERT INTO "Image" ("id","url","nsfwLevel","nsfwLevelLocked","metadata","type","ingestion","blockedFor","needsReview","acceptableMinor","postId")
     VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9,$10,$1)`,
    [
      id,
      `key-${id}`,
      o.level ?? 4,
      o.locked ?? true,
      JSON.stringify({ nsfwLevelReason: o.reason ?? null }),
      o.type ?? 'image',
      o.ingestion ?? 'Scanned',
      o.blockedFor ?? null,
      o.needsReview ?? null,
      o.acceptableMinor ?? false,
    ]
  );
}

const ruling = (imageId: number) =>
  pg.query(
    `INSERT INTO "ModActivity" ("userId","activity","entityType","entityId","createdAt")
     VALUES (7,'setNsfwLevel','image',$1,$2)`,
    [imageId, daysAgo(1)]
  );

const references = async () =>
  (
    await pg.query<{ imageId: number; pool: string; answer: string; status: string }>(
      `SELECT "imageId","pool","answer","status","source" FROM "KnightsReferenceImage" ORDER BY "imageId"`
    )
  ).rows;

describe('retireStale', () => {
  it('retires fresh items past their age, but never core', async () => {
    await pg.query(
      `INSERT INTO "KnightsReferenceImage" ("imageId","pool","answer","source","harvestedAt")
       VALUES (1,'trials','4','harvested',$1), (2,'trials','4','harvested',$2), (3,'trials','4','core',$1)`,
      [daysAgo(100), daysAgo(1)]
    );
    await image(1);
    await image(2);
    await image(3);
    const result = await runHarvestJob(db, { now: NOW });
    expect(result.retired).toBe(1);
    expect(
      (
        await pg.query<{ imageId: number; status: string }>(
          `SELECT "imageId","status" FROM "KnightsReferenceImage" ORDER BY "imageId"`
        )
      ).rows
    ).toEqual([
      { imageId: 1, status: 'retired' },
      { imageId: 2, status: 'active' },
      { imageId: 3, status: 'active' },
    ]);
  });

  it('retires a fresh item whose image has since moved or been blocked', async () => {
    await image(1, { level: 8 });
    await image(2, { level: 4, ingestion: 'Blocked' });
    await image(3, { level: 4 });
    await image(4, { level: 4, needsReview: 'minor' });
    await image(5, { level: 4, acceptableMinor: true });
    await pg.query(
      `INSERT INTO "KnightsReferenceImage" ("imageId","pool","answer","source") VALUES
       (1,'trials','4','harvested'), (2,'trials','4','harvested'), (3,'trials','4','harvested'),
       (4,'trials','4','harvested'), (5,'trials','4','harvested')`
    );
    await runHarvestJob(db, { now: NOW });
    expect((await references()).map((r) => [r.imageId, r.status])).toEqual([
      [1, 'retired'],
      [2, 'retired'],
      [3, 'active'],
      [4, 'retired'],
      [5, 'retired'],
    ]);
  });

  it('checks the image gate only for the references it retires from, a chunk of ids at a time', async () => {
    for (const id of [1, 2, 3, 4, 5]) await image(id, { level: id === 2 || id === 5 ? 8 : 4 });
    await pg.query(
      `INSERT INTO "KnightsReferenceImage" ("imageId","pool","answer","source","harvestedAt") VALUES
       (1,'trials','4','harvested',$1), (2,'trials','4','harvested',$1), (3,'trials','4','harvested',$2),
       (4,'trials','4','core',$1), (5,'trials','4','inquisitor',$2)`,
      [daysAgo(1), daysAgo(100)]
    );
    const gateReads: (readonly unknown[])[] = [];
    const watched = db.withPlugin({
      transformQuery: ({ node, queryId }) => {
        const { sql, parameters } = db.getExecutor().compileQuery(node, queryId);
        if (sql.includes('"KnightsImageGate"') && sql.includes('"KnightsReferenceImage"'))
          gateReads.push(parameters);
        return node;
      },
      transformResult: async ({ result }) => result,
    });
    expect(await retireStale(watched, NOW, { ...HARVEST, retireGateChunk: 2 })).toBe(3);

    // The aged-out item (3) retires without the gate; 1, 2 and 5 are checked in chunks of 2; core (4) never is.
    expect(gateReads.map((params) => params.find(Array.isArray))).toEqual([
      [expect.any(Number), expect.any(Number)],
      [expect.any(Number)],
    ]);
    expect((await references()).map((r) => [r.imageId, r.status])).toEqual([
      [1, 'active'],
      [2, 'retired'],
      [3, 'retired'],
      [4, 'active'],
      [5, 'retired'],
    ]);
  });

  it('retires exactly the rows the single-statement retire did', async () => {
    const live = { harvestedAt: daysAgo(1) };
    const rows: [number, string, string, string, ImageOpts, string?][] = [
      // [imageId, source, status, harvestedAt, image, answer]
      [1, 'harvested', 'active', live.harvestedAt, {}],
      [2, 'harvested', 'active', daysAgo(100), {}],
      [3, 'inquisitor', 'active', daysAgo(100), {}],
      [4, 'inquisitor', 'active', live.harvestedAt, { level: 8 }],
      [5, 'harvested', 'active', live.harvestedAt, { ingestion: 'Blocked' }],
      [6, 'core', 'active', daysAgo(100), { level: 8 }],
      [7, 'agreement', 'probation', live.harvestedAt, { published: false }],
      [8, 'harvested', 'pending', live.harvestedAt, { needsReview: 'minor' }],
      [9, 'harvested', 'retired', live.harvestedAt, { level: 8 }],
      [10, 'harvested', 'active', live.harvestedAt, { locked: false }],
    ];
    for (const [imageId, source, status, harvestedAt, opts] of rows) {
      await image(imageId, opts);
      await pg.query(
        `INSERT INTO "KnightsReferenceImage" ("imageId","pool","answer","source","status","harvestedAt")
         VALUES ($1,'trials','4',$2,$3,$4)`,
        [imageId, source, status, harvestedAt]
      );
    }
    // The statement this replaced, as a SELECT of what it would retire.
    const single = await pg.query<{ imageId: number }>(
      `SELECT r."imageId" FROM "KnightsReferenceImage" r
       WHERE r.status IN ('active','pending','probation') AND r.source <> 'core'
         AND ((r."harvestedAt" < $1 AND r.source <> 'inquisitor')
           OR NOT EXISTS (
             SELECT 1 FROM "Image" img JOIN "Post" p ON p.id = img."postId"
             WHERE img.id = r."imageId" AND img."nsfwLevel"::text = r.answer AND img."nsfwLevelLocked" = true
               AND EXISTS (SELECT 1 FROM "KnightsImageGate" g WHERE g."imageId" = img.id AND g."sweepServable")
               AND p."publishedAt" IS NOT NULL AND p."publishedAt" < (now() AT TIME ZONE 'utc')))
       ORDER BY 1`,
      [daysAgo(HARVEST.freshMaxAgeDays)]
    );
    expect(single.rows.map((r) => r.imageId)).toEqual([2, 4, 5, 7, 8, 10]);

    expect(await retireStale(db, NOW, { ...HARVEST, retireGateChunk: 3 })).toBe(6);
    expect(
      (await references()).filter((r) => r.status === 'retired').map((r) => r.imageId)
    ).toEqual([2, 4, 5, 7, 8, 9, 10]);
  });

  it('leaves a reference changed after the gate read judged it: made core, or re-confirmed at another answer', async () => {
    for (const id of [1, 2, 3]) await image(id, { level: 8 });
    await pg.query(
      `INSERT INTO "KnightsReferenceImage" ("imageId","pool","answer","source") VALUES
       (1,'trials','4','harvested'), (2,'trials','4','harvested'), (3,'skillCheck','4','inquisitor')`
    );
    let gateRead: unknown;
    let raced = false;
    const racing = db.withPlugin({
      transformQuery: ({ node, queryId }) => {
        if (db.getExecutor().compileQuery(node, queryId).sql.includes('"KnightsImageGate"'))
          gateRead = queryId;
        return node;
      },
      // Lands after the gate read judged all three gone, before the retire.
      transformResult: async ({ result, queryId }) => {
        if (queryId === gateRead && !raced) {
          raced = true;
          await pg.query(`UPDATE "KnightsReferenceImage" SET "source"='core' WHERE "imageId"=1`);
          await pg.query(`UPDATE "KnightsReferenceImage" SET "answer"='8' WHERE "imageId"=3`);
        }
        return result;
      },
    });

    const retired = await retireStale(racing, NOW);

    expect(raced).toBe(true);
    expect(retired).toBe(1);
    expect((await references()).map((r) => [r.imageId, r.status])).toEqual([
      [1, 'active'],
      [2, 'retired'],
      [3, 'active'],
    ]);
  });

  it('fails the run when a gate chunk errors, keeping what earlier chunks retired', async () => {
    for (const id of [1, 2, 3, 4, 5]) await image(id, { level: id === 1 ? 4 : 8 });
    await pg.query(
      `INSERT INTO "KnightsReferenceImage" ("imageId","pool","answer","source") VALUES
       (1,'trials','4','harvested'), (2,'trials','4','harvested'), (3,'trials','4','harvested'),
       (4,'trials','4','harvested'), (5,'trials','4','harvested')`
    );
    let gateReads = 0;
    const failing = db.withPlugin({
      transformQuery: ({ node, queryId }) => {
        const { sql } = db.getExecutor().compileQuery(node, queryId);
        if (sql.includes('"KnightsImageGate"') && ++gateReads === 2)
          throw new Error('canceling statement due to statement timeout');
        return node;
      },
      transformResult: async ({ result }) => result,
    });

    await expect(retireStale(failing, NOW, { ...HARVEST, retireGateChunk: 2 })).rejects.toThrow(
      'statement timeout'
    );

    // Chunk 1 (1, 2) retired 2 before chunk 2 (3, 4) failed; chunk 3 (5) never ran.
    expect((await references()).map((r) => [r.imageId, r.status])).toEqual([
      [1, 'active'],
      [2, 'retired'],
      [3, 'active'],
      [4, 'active'],
      [5, 'active'],
    ]);
  });

  it('retires a pending item that nobody checked before it aged out', async () => {
    await pg.query(
      `INSERT INTO "KnightsReferenceImage" ("imageId","pool","answer","source","status","harvestedAt")
       VALUES (1,'trials','4','harvested','pending',$1)`,
      [daysAgo(100)]
    );
    await image(1);

    expect(await retireStale(db, NOW)).toBe(1);
  });
});

describe('the harvest job', () => {
  it('retires a reference whose image no longer stands at its answer', async () => {
    await image(1, { level: 8 });
    await pg.query(
      `INSERT INTO "KnightsReferenceImage" ("imageId","pool","answer","source") VALUES (1,'hiddenCheck','4','harvested')`
    );
    await image(2, { level: 4 });
    await pg.query(
      `INSERT INTO "KnightsReferenceImage" ("imageId","pool","answer","source") VALUES (2,'hiddenCheck','4','harvested')`
    );

    const result = await runHarvestJob(db, { now: NOW });

    expect(result).toEqual({
      retired: 1,
      probation: { promoted: 0, retired: 0, demoted: 0 },
      agreementAdded: 0,
    });
    expect(await references()).toMatchObject([
      { imageId: 1, status: 'retired' },
      { imageId: 2, status: 'active' },
    ]);
  });

  it('takes no reference from a moderator ruling', async () => {
    await image(1, { level: 8 });
    await ruling(1);
    await runHarvestJob(db, { now: NOW });
    expect(await references()).toEqual([]);
  });

  it('stamps the job marker on every run', async () => {
    const marker = async () =>
      (
        await pg.query<{ updatedAt: Date }>(
          `SELECT "updatedAt" FROM "KnightsHarvestCursor" WHERE "name"='job'`
        )
      ).rows.map((r) => new Date(r.updatedAt).toISOString());
    await runHarvestJob(db, { now: NOW });
    expect(await marker()).toEqual([NOW.toISOString()]);
    const later = new Date(NOW.getTime() + 3_600_000);
    await runHarvestJob(db, { now: later });
    expect(await marker()).toEqual([later.toISOString()]);
  });
});

describe('mod-confirmed skill checks', () => {
  const insert = (imageId: number, source: string, harvestedDaysAgo: number) =>
    pg.query(
      `INSERT INTO "KnightsReferenceImage" ("imageId","pool","answer","source","harvestedAt") VALUES ($1,'skillCheck','4',$2,$3)`,
      [imageId, source, daysAgo(harvestedDaysAgo)]
    );
  const run = () => runHarvestJob(db, { now: NOW });

  it('never ages out an inquisitor check, while a harvested one of the same age still goes', async () => {
    await image(1, { level: 4 });
    await insert(1, 'inquisitor', HARVEST.freshMaxAgeDays + 5);
    await image(2, { level: 4 });
    await pg.query(
      `INSERT INTO "KnightsReferenceImage" ("imageId","pool","answer","source","harvestedAt") VALUES (2,'trials','4','harvested',$1)`,
      [daysAgo(HARVEST.freshMaxAgeDays + 5)]
    );

    await run();

    expect(await references()).toMatchObject([
      { imageId: 1, status: 'active' },
      { imageId: 2, status: 'retired' },
    ]);
  });

  it('retires an inquisitor check once a moderator moves the image off its level', async () => {
    await image(1, { level: 8, reason: null });
    await insert(1, 'inquisitor', 1);
    await run();
    expect(await references()).toMatchObject([{ imageId: 1, status: 'retired' }]);
  });
});

describe('references on a Private post', () => {
  it('are only hidden: a fresh item is not retired over it', async () => {
    await image(3, { level: 4 });
    await pg.query(`UPDATE "Post" SET availability = 'Private' WHERE id = 3`);
    await pg.query(
      `INSERT INTO "KnightsReferenceImage" ("imageId","pool","answer","source") VALUES (3,'trials','4','harvested')`
    );
    await runHarvestJob(db, { now: NOW });
    expect((await references()).map((r) => [r.imageId, r.status])).toEqual([[3, 'active']]);
  });
});
