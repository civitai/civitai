import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import '~/__tests__/mocks/logging.mock';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { setEnv } from '~/__tests__/mocks/env.mock';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';
import { IMAGE_RESCAN_RETRY_LIMIT } from '~/server/services/image-scan-failure';

/**
 * The restore route's real SQL against an in-process Postgres: which rows a failed rescan left at
 * Error it puts back to Scanned, the dry run, the revert and the request limits. Ids are invented.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

setEnv({ WEBHOOK_TOKEN: 'test-token' });
vi.mock('~/server/prom/http-errors', () => ({ instrumentApiResponse: vi.fn() }));

const handler = (await import('~/server/api-routes/admin/temp/restore-rescan-errored-images'))
  .default;

const RESTORABLE = 1;
const OUT_OF_RETRIES = 2; // demoted with no error recorded, its retries spent
const NEVER_RATED = 3;
const BLOCKED = 4;
const BELOW_FLOOR = 5;
const NO_FAILURE = 6; // Error with neither an error nor spent retries
const HELD = 7;

let db: PGlite;

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE TYPE "ImageIngestionStatus" AS ENUM
      ('Pending', 'Scanned', 'Error', 'Blocked', 'NotFound', 'PendingManualAssignment', 'Rescan');
    CREATE TABLE "Image" (
      id int PRIMARY KEY, "postId" int, ingestion "ImageIngestionStatus" NOT NULL, "scanJobs" jsonb,
      "scannedAt" timestamp(3), "blockedFor" text, "nsfwLevel" int NOT NULL DEFAULT 1,
      metadata jsonb, "needsReview" text
    );
    CREATE TABLE "CdnSync" ("entityId" int);
    CREATE FUNCTION queue_cdn_access_sync(id int, kind text, url text) RETURNS int AS $$
      INSERT INTO "CdnSync" VALUES (id) RETURNING 1
    $$ LANGUAGE sql;
  `);
  const raw = pgliteRaw(db);
  dbMock.dbWrite.$executeRaw.mockImplementation(raw.executeRaw as never);
  dbMock.dbWrite.$queryRaw.mockImplementation(raw.queryRaw as never);
});
afterAll(() => db.close());

beforeEach(async () => {
  const failed = `'{"workflowId": "wf-failed", "retryCount": 1, "error": {"failureClass": "permanent"}}'`;
  await db.exec(`
    DELETE FROM "Image"; DELETE FROM "CdnSync";
    INSERT INTO "Image" (id, ingestion, "scanJobs", "scannedAt", "blockedFor", "nsfwLevel", metadata, "needsReview") VALUES
      (${RESTORABLE}, 'Error', ${failed}, now(), NULL, 4, NULL, NULL),
      (${OUT_OF_RETRIES}, 'Error', '{"retryCount": ${IMAGE_RESCAN_RETRY_LIMIT}}', now(), NULL, 4, NULL, NULL),
      (${NEVER_RATED}, 'Error', ${failed}, NULL, NULL, 4, NULL, NULL),
      (${BLOCKED}, 'Error', ${failed}, now(), 'tos', 4, NULL, NULL),
      (${BELOW_FLOOR}, 'Error', ${failed}, now(), NULL, 4, '{"judgeRating": {"nsfwLevel": 8}}', NULL),
      (${NO_FAILURE}, 'Error', '{"retryCount": 1}', now(), NULL, 4, NULL, NULL),
      (${HELD}, 'Error', ${failed}, now(), NULL, 4, NULL, 'poi');
  `);
});

async function call(query: Record<string, string>, method = 'POST') {
  let statusCode = 0;
  let body: Record<string, unknown> = {};
  const req = { method, query: { token: 'test-token', ...query }, headers: {} } as never;
  const res = {
    status(code: number) {
      statusCode = code;
      return res;
    },
    json(payload: Record<string, unknown>) {
      body = payload;
      return res;
    },
    setHeader: () => res,
    end: () => res,
    on: () => res,
  };
  await (handler as (req: unknown, res: unknown) => Promise<unknown>)(req, res);
  return { statusCode, body };
}

const ALL = [RESTORABLE, OUT_OF_RETRIES, NEVER_RATED, BLOCKED, BELOW_FLOOR, NO_FAILURE, HELD];
const snapshot = async () =>
  (
    await db.query<{ id: number; ingestion: string; scanJobs: Record<string, unknown> }>(
      `SELECT id, ingestion, "scanJobs" FROM "Image" ORDER BY id`
    )
  ).rows;
const row = async (id: number) => (await snapshot()).find((r) => r.id === id);
const cdnSynced = async () =>
  (await db.query<{ entityId: number }>(`SELECT "entityId" FROM "CdnSync" ORDER BY 1`)).rows.map(
    (r) => r.entityId
  );

describe('restore-rescan-errored-images', () => {
  it('restores only a rated, unblocked row at or above its judge floor whose rescan failed', async () => {
    const { statusCode, body } = await call({ ids: ALL.join(','), dryRun: 'false' });

    expect(statusCode).toBe(200);
    expect(body.written).toEqual([RESTORABLE, OUT_OF_RETRIES, HELD]);
    expect(body.heldForReview).toEqual([HELD]);
    expect(body.skipped).toEqual(
      [NEVER_RATED, BLOCKED, BELOW_FLOOR, NO_FAILURE].map((id) => ({ id, ingestion: 'Error' }))
    );
    const rows = await snapshot();
    expect(rows.filter((r) => r.ingestion === 'Scanned').map((r) => r.id)).toEqual([
      RESTORABLE,
      OUT_OF_RETRIES,
      HELD,
    ]);
    expect(await cdnSynced()).toEqual([RESTORABLE, OUT_OF_RETRIES, HELD]);
  });

  it('keeps the recorded failure and drops the failed workflow, so the row reads never scanned', async () => {
    await call({ ids: String(RESTORABLE), dryRun: 'false' });

    const { scanJobs } = (await row(RESTORABLE))!;
    expect(scanJobs.error).toEqual({ failureClass: 'permanent' });
    expect(scanJobs).not.toHaveProperty('workflowId');
  });

  it('reports missing ids', async () => {
    expect((await call({ ids: `${RESTORABLE},999` })).body.missing).toEqual([999]);
  });

  it('writes nothing on a dry run, a GET included', async () => {
    const before = await snapshot();

    const post = await call({ ids: ALL.join(',') });
    const get = await call({ ids: ALL.join(',') }, 'GET');

    expect(post.body.matched).toEqual([RESTORABLE, OUT_OF_RETRIES, HELD]);
    expect(get.body).toEqual(post.body);
    expect(await snapshot()).toEqual(before);
    expect(await cdnSynced()).toEqual([]);
  });

  it('refuses a write on a GET, and any method but GET and POST', async () => {
    const before = await snapshot();

    expect((await call({ ids: String(RESTORABLE), dryRun: 'false' }, 'GET')).statusCode).toBe(405);
    expect((await call({ ids: String(RESTORABLE) }, 'PUT')).statusCode).toBe(405);
    expect((await call({ ids: String(RESTORABLE), dryRun: 'false' }, 'DELETE')).statusCode).toBe(
      405
    );
    expect(await snapshot()).toEqual(before);
  });

  it('takes at most 100 ids', async () => {
    const ids = (n: number) => Array.from({ length: n }, (_, i) => 1000 + i).join(',');

    expect((await call({ ids: ids(100) })).statusCode).toBe(200);
    expect((await call({ ids: ids(101) })).statusCode).toBe(400);
  });

  it('reverts only the rows it restored', async () => {
    await call({ ids: String(RESTORABLE), dryRun: 'false' });
    await db.exec(`UPDATE "Image" SET ingestion = 'Scanned' WHERE id = ${NO_FAILURE}`);

    const { body } = await call({
      ids: `${RESTORABLE},${NO_FAILURE}`,
      revert: 'true',
      dryRun: 'false',
    });

    expect(body.written).toEqual([RESTORABLE]);
    expect(body.skipped).toEqual([{ id: NO_FAILURE, ingestion: 'Scanned' }]);
    expect((await row(RESTORABLE))!.ingestion).toBe('Error');
    expect((await row(RESTORABLE))!.scanJobs).not.toHaveProperty('restoredFromRescanError');
    expect((await row(NO_FAILURE))!.ingestion).toBe('Scanned');
  });
});
