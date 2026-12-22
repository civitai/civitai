import { csamReportListingSql } from '../../../../packages/civitai-shared/src/csam-report-listing-harness';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PGlite } from '@electric-sql/pglite';
import { beforeEach, describe, expect, test } from 'vitest';
import { Embedder } from '@/vector-sync/embedder';
import { staticCredential } from '@/vector-sync/service-token';
import { drain, type BlobKeyFor } from '@/vector-sync/review-set/drain';
import { handleImageEvents, IMAGE_TOPIC } from '@/vector-sync/review-set/handler';
import { reconcile, type TxDb } from '@/vector-sync/review-set/set';
import {
  deleteQueuedBlobs,
  sweep,
  writeProof,
  type BlobStore,
} from '@/vector-sync/review-set/sweep';

const MIGRATION = readFileSync(
  join(
    __dirname,
    '../../../../packages/civitai-db-schema/prisma/migrations/20280107120000_review_vector_set/migration.sql'
  ),
  'utf8'
);

const SCHEMA = `
  CREATE TABLE "User" (id int PRIMARY KEY, "deletedAt" timestamp(3));
  CREATE TABLE "Image" (id int PRIMARY KEY, url text NOT NULL DEFAULT 'key', type text NOT NULL DEFAULT 'image',
    "nsfwLevel" int NOT NULL DEFAULT 1, "userId" int NOT NULL, "postId" int DEFAULT 1,
    "sortAt" timestamp(3) NOT NULL DEFAULT now(), ingestion text NOT NULL DEFAULT 'Scanned',
    "tosViolation" boolean NOT NULL DEFAULT false, "blockedFor" text, "needsReview" text,
    minor boolean NOT NULL DEFAULT false, "acceptableMinor" boolean NOT NULL DEFAULT false,
    poi boolean NOT NULL DEFAULT false, "sizeKB" int, width int, height int, metadata jsonb);
  CREATE TABLE "ModActivity" (id serial PRIMARY KEY, "userId" int, activity text NOT NULL,
    "entityType" text, "entityId" int, "createdAt" timestamp(3) NOT NULL DEFAULT now(), details jsonb);
  CREATE TABLE "Appeal" (id serial PRIMARY KEY, "entityType" text NOT NULL, "entityId" int NOT NULL,
    status text NOT NULL);
  CREATE TABLE "CsamReport" (id serial PRIMARY KEY, images jsonb);
${csamReportListingSql()}
`;

let pg: PGlite;
let db: TxDb;

beforeEach(async () => {
  const { PGlite } = await import('@electric-sql/pglite');
  pg = new PGlite();
  await pg.exec(SCHEMA + MIGRATION);
  await pg.exec(`INSERT INTO "User" (id) VALUES (7), (8)`);
  db = {
    query: (sql, params) => pg.query(sql, params) as never,
    tx: (fn) =>
      pg.transaction((t) => fn({ query: (sql, params) => t.query(sql, params) as never })),
  };
});

const exec = (sql: string) => pg.exec(sql);

async function image(id: number, cols: Record<string, unknown> = {}) {
  const row: Record<string, unknown> = { id, userId: 7, minor: true, ...cols };
  const names = Object.keys(row).map((k) => `"${k}"`);
  const values = Object.values(row);
  await pg.query(
    `INSERT INTO "Image" (${names.join(', ')}) VALUES (${values
      .map((_, i) => `$${i + 1}`)
      .join(', ')})`,
    values
  );
}

async function rule(
  imageId: number,
  activity: string,
  opts: { by?: string; daysAgo?: number } = {}
) {
  await pg.query(
    `INSERT INTO "ModActivity" ("userId", activity, "entityType", "entityId", "createdAt", details)
     VALUES (1, $1, 'image', $2, now() - make_interval(days => $3::int), $4::jsonb)`,
    [activity, imageId, opts.daysAgo ?? 0, opts.by ? JSON.stringify({ by: opts.by }) : null]
  );
}

async function rows() {
  const { rows } = await pg.query<{
    imageId: number;
    lane: string;
    hasVector: boolean;
    orchBlobKey: string | null;
    skipReason: string | null;
  }>(
    `SELECT "imageId", lane, vector IS NOT NULL AS "hasVector", "orchBlobKey", "skipReason"
     FROM "ReviewVector" ORDER BY "imageId"`
  );
  return rows;
}

async function queuedKeys() {
  const { rows } = await pg.query<{ key: string; state: string }>(
    `SELECT key, state FROM "ReviewVectorBlobDeletion" ORDER BY key`
  );
  return rows;
}

async function today() {
  const { rows } = await pg.query<{
    counts: Record<string, number>;
    proofAt: Date | null;
    proofFailures: string[];
  }>(`SELECT counts, "proofAt", "proofFailures" FROM "ReviewVectorDay" ORDER BY day DESC LIMIT 1`);
  return rows[0];
}

const vec = Array.from({ length: 256 }, (_, i) => (i === 0 ? 0.5 : 0));
const STAMP = { model: 'wemm-2b', modelRevision: 'r1', profile: 'p1', dimensions: 256 };
const keyFor: BlobKeyFor = (input) => `blob-${input.id}`;

/** A real Embedder over a fake orchestrator; every submitted workflow body is kept. */
function orchestrator() {
  const bodies: Array<Record<string, unknown>> = [];
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    bodies.push(body);
    const steps = (body.steps as { name: string }[]).map((s) => ({
      name: s.name,
      status: 'succeeded',
      output: { ...STAMP, precision: 'float32', embedding: vec },
    }));
    return new Response(JSON.stringify({ id: 'wf', status: 'succeeded', steps }), { status: 200 });
  }) as unknown as typeof fetch;
  const embedder = new Embedder({
    endpoint: 'http://orch',
    credential: staticCredential('t'),
    maxInFlight: 100,
    maxRetries: 1,
    priority: 'low',
    fetch: fetchImpl,
    sleep: async () => undefined,
  });
  return { embedder, bodies };
}

const drainWith = (embedder: Embedder, reachable = async () => true) =>
  drain({ db, embedder, blobKeyFor: keyFor, reachable, cap: 100 });

describe('review vector set membership', () => {
  test.each([
    ['a moderator ruling', {}, [['minor:true', {}]], 'open'],
    ['an owner-written ruling', {}, [['minor:true', { by: 'owner' }]], null],
    [
      'a newer accept',
      {},
      [
        ['minor:true', {}],
        ['minorQueueAccept', {}],
      ],
      null,
    ],
    [
      'a newer clear',
      {},
      [
        ['minor:true', {}],
        ['clearMinor', {}],
      ],
      null,
    ],
    ['no flag on the image', { minor: false }, [['minor:true', {}]], null],
    ['a review hold', { needsReview: 'minor' }, [['minor:true', {}]], null],
    ['a CSAM hold', { needsReview: 'csam' }, [['minor:true', {}]], 'blocked'],
    ['a blocked image', { ingestion: 'Blocked' }, [['minor:true', {}]], 'blocked'],
    ['a CSAM block reason', { blockedFor: 'csam' }, [['minor:true', {}]], 'blocked'],
    ['a deleted owner', { userId: 8 }, [['minor:true', {}]], null],
    ['a ruling past retention', {}, [['minor:true', { daysAgo: 91 }]], null],
  ] as const)('%s', async (_name, cols, rulings, lane) => {
    await image(1, cols);
    for (const [activity, opts] of rulings) await rule(1, activity, opts);
    if (cols && 'userId' in cols) await exec(`UPDATE "User" SET "deletedAt" = now() WHERE id = 8`);
    await reconcile(db, [1]);
    expect((await rows()).map((r) => r.lane)).toEqual(lane ? [lane] : []);
  });

  test('a queue review after the ruling keeps the image only while the ruling is newest', async () => {
    await image(1);
    await rule(1, 'minor:true', { daysAgo: 2 });
    await pg.query(
      `INSERT INTO "ModActivity" ("userId", activity, "entityType", "entityId", "createdAt", details)
       VALUES (1, 'review', 'image', 1, now() - interval '1 day', '{"queue":"minor"}')`
    );
    await reconcile(db, [1]);
    expect(await rows()).toEqual([]);
    await rule(1, 'minor:true');
    await reconcile(db, [1]);
    expect((await rows()).map((r) => r.lane)).toEqual(['open']);
  });

  test('a pending appeal keeps an image out until it is decided', async () => {
    await image(1);
    await rule(1, 'minor:true');
    await exec(
      `INSERT INTO "Appeal" ("entityType", "entityId", status) VALUES ('Image', 1, 'Pending')`
    );
    await reconcile(db, [1]);
    expect(await rows()).toEqual([]);
    await exec(`UPDATE "Appeal" SET status = 'Rejected'`);
    await reconcile(db, [1]);
    expect((await rows()).map((r) => r.lane)).toEqual(['open']);
  });
});

describe('review vector set retention window', () => {
  const update = (id: number, minor: boolean) => ({ op: 'u', before: null, after: { id, minor } });

  test('an event on an image whose ruling is past the window adds no row', async () => {
    await image(1);
    await rule(1, 'minor:true', { daysAgo: 91 });
    await handleImageEvents(db, IMAGE_TOPIC, [update(1, true)]);
    await sweep(db);
    expect(await rows()).toEqual([]);
  });

  test('moves and removals apply to a row whose ruling is past the window', async () => {
    await image(1);
    await image(2);
    for (const id of [1, 2]) await rule(id, 'minor:true', { daysAgo: 91 });
    await exec(
      `INSERT INTO "ReviewVector" ("imageId", "userId", lane) VALUES (1, 7, 'open'), (2, 7, 'open')`
    );
    await exec(`UPDATE "Image" SET ingestion = 'Blocked' WHERE id = 1`);
    await rule(2, 'clearMinor');
    await handleImageEvents(db, IMAGE_TOPIC, [update(1, true), update(2, true)]);
    expect((await rows()).map((r) => [r.imageId, r.lane])).toEqual([[1, 'blocked']]);
  });

  test('a restored owner gets rows back only for rulings inside the window that are still newest', async () => {
    await exec(`UPDATE "User" SET "deletedAt" = now() WHERE id = 8`);
    for (const id of [1, 2, 3]) await image(id, { userId: 8 });
    await rule(1, 'minor:true');
    await rule(2, 'minor:true', { daysAgo: 91 });
    await rule(3, 'minor:true', { daysAgo: 1 });
    await rule(3, 'clearMinor');
    await exec(`UPDATE "User" SET "deletedAt" = NULL WHERE id = 8`);
    await sweep(db);
    expect((await rows()).map((r) => r.imageId)).toEqual([1]);
  });
});

describe('review vector set lifecycle through events', () => {
  const update = (id: number, minor: boolean) => ({ op: 'u', before: null, after: { id, minor } });

  test('embedded, blocked, unblocked, then lifted: the vector and its blob go each time', async () => {
    await image(1);
    await rule(1, 'minor:true');
    await handleImageEvents(db, IMAGE_TOPIC, [update(1, true)]);
    await drainWith(orchestrator().embedder);
    expect(await rows()).toEqual([
      { imageId: 1, lane: 'open', hasVector: true, orchBlobKey: 'blob-1', skipReason: null },
    ]);

    await exec(`UPDATE "Image" SET ingestion = 'Blocked' WHERE id = 1`);
    await handleImageEvents(db, IMAGE_TOPIC, [update(1, true)]);
    expect(await rows()).toEqual([
      { imageId: 1, lane: 'blocked', hasVector: false, orchBlobKey: null, skipReason: null },
    ]);
    expect(await queuedKeys()).toEqual([{ key: 'blob-1', state: 'pending' }]);

    await exec(`UPDATE "Image" SET ingestion = 'Scanned' WHERE id = 1`);
    await handleImageEvents(db, IMAGE_TOPIC, [update(1, true)]);
    expect((await rows()).map((r) => [r.lane, r.hasVector])).toEqual([['open', false]]);

    // The flag cleared: the event carries no flag, but the image has a row, so it is re-read.
    await exec(`UPDATE "Image" SET minor = false WHERE id = 1`);
    await handleImageEvents(db, IMAGE_TOPIC, [update(1, false)]);
    expect(await rows()).toEqual([]);
    expect((await today()).counts).toMatchObject({ added: 1, 'open-to-blocked': 1, lifted: 1 });
  });

  test('a delete event removes the row and queues its blob key', async () => {
    await image(1);
    await rule(1, 'minor:true');
    await reconcile(db, [1]);
    await drainWith(orchestrator().embedder);
    await exec(`DELETE FROM "Image" WHERE id = 1`);
    await handleImageEvents(db, IMAGE_TOPIC, [{ op: 'd', before: { id: 1 }, after: null }]);
    expect(await rows()).toEqual([]);
    expect(await queuedKeys()).toEqual([{ key: 'blob-1', state: 'pending' }]);
  });

  test('an event with no flag for an image outside the set adds nothing', async () => {
    await image(1);
    await rule(1, 'minor:true');
    await handleImageEvents(db, IMAGE_TOPIC, [update(1, false)]);
    expect(await rows()).toEqual([]);
  });
});

describe('review vector set drain', () => {
  test('every workflow it submits is ephemeral', async () => {
    for (const id of [1, 2, 3]) {
      await image(id);
      await rule(id, 'minor:true');
    }
    await reconcile(db, [1, 2, 3]);
    const { embedder, bodies } = orchestrator();
    await drainWith(embedder);
    expect(bodies.length).toBeGreaterThan(0);
    for (const body of bodies) expect(body.ephemeral).toBe(true);
    expect((await rows()).every((r) => r.hasVector)).toBe(true);
  });

  test('embeds no blocked row and no row that no longer qualifies', async () => {
    await image(1);
    await image(2);
    for (const id of [1, 2]) await rule(id, 'minor:true');
    await reconcile(db, [1, 2]);
    // Both rows are open, but their images changed after the last event the handler saw.
    await exec(`UPDATE "Image" SET "needsReview" = 'csam' WHERE id = 1`);
    await rule(2, 'clearMinor');
    const { embedder, bodies } = orchestrator();
    await drainWith(embedder);
    expect(bodies).toHaveLength(0);
    expect((await rows()).map((r) => r.hasVector)).toEqual([false, false]);
  });

  test('a row that leaves the set while embedding keeps no vector, and its blob is queued', async () => {
    await image(1);
    await rule(1, 'minor:true');
    await reconcile(db, [1]);
    const { embedder } = orchestrator();
    const leaving = {
      embed: async (...args: Parameters<Embedder['embed']>) => {
        const out = await embedder.embed(...args);
        await rule(1, 'clearMinor');
        return out;
      },
    };
    await drain({
      db,
      embedder: leaving,
      blobKeyFor: keyFor,
      reachable: async () => true,
      cap: 100,
    });
    expect((await rows())[0].hasVector).toBe(false);
    expect(await queuedKeys()).toEqual([{ key: 'blob-1', state: 'pending' }]);
  });

  test('rows past the cap wait for the next pass, and the cap is recorded', async () => {
    for (const id of [1, 2, 3]) {
      await image(id);
      await rule(id, 'minor:true');
    }
    await reconcile(db, [1, 2, 3]);
    const { embedder } = orchestrator();
    const run = () =>
      drain({ db, embedder, blobKeyFor: keyFor, reachable: async () => true, cap: 2 });
    expect(await run()).toMatchObject({ 'cap-reached': 1, embedded: 2 });
    expect((await rows()).map((r) => r.hasVector)).toEqual([true, true, false]);
    expect(await run()).toEqual({ embedded: 1 });
    expect((await rows()).every((r) => r.hasVector)).toBe(true);
  });

  test('an embed with no blob key keeps no vector and is not sent again', async () => {
    await image(1);
    await rule(1, 'minor:true');
    await reconcile(db, [1]);
    const { embedder, bodies } = orchestrator();
    const run = () =>
      drain({ db, embedder, blobKeyFor: () => null, reachable: async () => true, cap: 100 });
    expect(await run()).toEqual({ unkeyed: 1 });
    expect(bodies).toHaveLength(1);
    await run();
    expect(bodies).toHaveLength(1);
    expect(await rows()).toEqual([
      { imageId: 1, lane: 'open', hasVector: false, orchBlobKey: null, skipReason: 'unkeyed' },
    ]);
  });

  test('unreachable media is skipped and not sent', async () => {
    await image(1);
    await rule(1, 'minor:true');
    await reconcile(db, [1]);
    const { embedder, bodies } = orchestrator();
    await drainWith(embedder, async () => false);
    expect(bodies).toHaveLength(0);
    expect((await rows())[0].skipReason).toBe('unreachable');
  });
});

describe('review vector set sweep and proof', () => {
  const blobStore = (present: Set<string>, sticky = new Set<string>()): BlobStore => ({
    exists: async (key) => present.has(key),
    remove: async (key) => void (sticky.has(key) || present.delete(key)),
  });
  const quietCdc = { cdcBlock: async () => null, topicOffset: async () => 0 };

  test('finds an image the handler could not see, and purges past retention', async () => {
    await exec(`UPDATE "User" SET "deletedAt" = now() WHERE id = 8`);
    await image(1, { userId: 8 });
    await rule(1, 'minor:true');
    await reconcile(db, [1]);
    expect(await rows()).toEqual([]);
    await exec(`UPDATE "User" SET "deletedAt" = NULL WHERE id = 8`);

    await image(2);
    await rule(2, 'minor:true');
    await reconcile(db, [2]);
    await drainWith(orchestrator().embedder);
    await exec(
      `UPDATE "ReviewVector" SET "embeddedAt" = now() - interval '91 days' WHERE "imageId" = 2`
    );

    await sweep(db);
    expect((await rows()).map((r) => r.imageId)).toEqual([1]);
    expect(await queuedKeys()).toEqual([{ key: 'blob-2', state: 'pending' }]);
    expect((await today()).counts).toMatchObject({ added: 2, expired: 1 });
  });

  test('a blob counts as deleted only when read present, deleted, then read absent', async () => {
    for (const id of [1, 2]) {
      await image(id);
      await rule(id, 'minor:true');
    }
    await reconcile(db, [1, 2]);
    await drainWith(orchestrator().embedder);
    await exec(`DELETE FROM "Image" WHERE id = 2`);
    await reconcile(db, [2]);
    await exec(`INSERT INTO "ReviewVectorBlobDeletion" (key) VALUES ('blob-unseen')`);

    // blob-1 is the kept control and still reads; blob-2 deletes; blob-unseen never reads.
    const present = new Set(['blob-1', 'blob-2']);
    expect(await deleteQueuedBlobs(db, blobStore(present))).toEqual({
      'orch-confirmed': 1,
      'orch-never-visible': 1,
    });
    expect(await queuedKeys()).toEqual([{ key: 'blob-unseen', state: 'never-visible' }]);
  });

  test('a never-visible key is read again later, and deleted once it is seen', async () => {
    await image(1);
    await rule(1, 'minor:true');
    await reconcile(db, [1]);
    await drainWith(orchestrator().embedder);
    await exec(`INSERT INTO "ReviewVectorBlobDeletion" (key, state, "checkedAt")
      VALUES ('blob-late', 'never-visible', now() - interval '8 days')`);
    const present = new Set(['blob-1', 'blob-late']);
    expect(await deleteQueuedBlobs(db, blobStore(present))).toEqual({ 'orch-confirmed': 1 });
    expect(await queuedKeys()).toEqual([]);
  });

  test('with no readable control, an unseen key stays pending', async () => {
    await exec(`INSERT INTO "ReviewVectorBlobDeletion" (key) VALUES ('blob-unseen')`);
    expect(await deleteQueuedBlobs(db, blobStore(new Set()))).toEqual({});
    expect(await queuedKeys()).toEqual([{ key: 'blob-unseen', state: 'pending' }]);
  });

  test('a clean day proves; a delete that did not take fails the proof', async () => {
    await image(1);
    await rule(1, 'minor:true');
    await sweep(db);
    expect(await writeProof({ db, ...quietCdc })).toEqual([]);
    expect((await today()).proofAt).not.toBeNull();

    await exec(`INSERT INTO "ReviewVectorBlobDeletion" (key) VALUES ('blob-stuck')`);
    await deleteQueuedBlobs(db, blobStore(new Set(['blob-stuck']), new Set(['blob-stuck'])));
    expect(await writeProof({ db, ...quietCdc })).toEqual(['1 orch-unconfirmed']);
  });

  test('the proof fails on a row the rule would not keep, read without the rule', async () => {
    await image(1);
    await exec(
      `INSERT INTO "ReviewVector" ("imageId", "userId", lane) VALUES (1, 7, 'open'), (99, 7, 'open')`
    );
    await sweep(db);
    // The sweep fixed both; put the rows back as a broken writer would.
    await exec(
      `INSERT INTO "ReviewVector" ("imageId", "userId", lane) VALUES (1, 7, 'open'), (99, 7, 'open')`
    );
    const failures = await writeProof({ db, ...quietCdc });
    expect(failures).toEqual([
      '1 rows whose image or owner is gone',
      '1 rows failing the rule or in the wrong lane',
    ]);
    expect((await today()).proofAt).toBeNull();
  });

  test('the proof fails with no sweep, with CDC off, and when topic traffic went unconsumed', async () => {
    await exec(
      `INSERT INTO "ReviewVectorDay" (day, "topicOffset") VALUES ((now() AT TIME ZONE 'UTC')::date - 1, 10)`
    );
    const failures = await writeProof({
      db,
      cdcBlock: async () => 'the connector is not running',
      topicOffset: async () => 25,
    });
    expect(failures).toEqual([
      'no completed sweep today',
      'CDC: the connector is not running',
      'the Image topic had traffic and no event was consumed',
    ]);
  });
});
