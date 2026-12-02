import { PGlite } from '@electric-sql/pglite';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CSAM_LINK_TABLES_SQL,
  WITHHELD_TABLES_SQL,
} from '../../../../../packages/civitai-shared/src/__tests__/csam-restriction-cases';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const holder = vi.hoisted(() => ({ db: null as unknown as PGlite }));
vi.mock('~/server/db/pgDb', () => {
  const pool = {
    cancellableQuery: async (
      sql: string | { text: string; values: unknown[] },
      values?: unknown[]
    ) => ({
      cancel: async () => undefined,
      result: async () =>
        (typeof sql === 'string'
          ? await holder.db.query(sql, values)
          : await holder.db.query(sql.text, sql.values)
        ).rows,
    }),
  };
  return { pgDbRead: pool, pgDbReadLong: pool, pgDbWrite: pool };
});

const { reprocessExemptBatch } = await import(
  '~/server/api-routes/admin/temp/reprocess-exempt-blocked-images'
);

// 1 shares its url with 3, a CSAM block, so it is withheld from a moderator without the grant.
const WITHHELD = 1;
const PLAIN = 2;
const KEPT_REVIEW = 4;
const KEPT_ACTIVITY = 5;

beforeAll(async () => {
  holder.db = new PGlite();
  await holder.db.exec(`
    ${CSAM_LINK_TABLES_SQL}
    CREATE TYPE "ImageIngestionStatus" AS ENUM ('Pending', 'Scanned', 'Error', 'Blocked', 'Rescan');
    CREATE TABLE "Image" (id int PRIMARY KEY, url text NOT NULL, ingestion "ImageIngestionStatus",
      "needsReview" text, "blockedFor" text, "userId" int, "pHash" bigint,
      "nsfwLevel" int NOT NULL DEFAULT 1, "nsfwLevelLocked" boolean NOT NULL DEFAULT false,
      minor boolean NOT NULL DEFAULT false);
    CREATE TABLE "ModActivity" ("entityType" text, "entityId" int, activity text);
    ${WITHHELD_TABLES_SQL}
    CREATE TYPE "JobQueueType" AS ENUM ('ImageScan');
    CREATE TYPE "EntityType" AS ENUM ('Image');
    CREATE TABLE "JobQueue" (type "JobQueueType", "entityType" "EntityType", "entityId" int,
      PRIMARY KEY (type, "entityType", "entityId"));
  `);
});

beforeEach(async () => {
  await holder.db.exec(`
    TRUNCATE "Image", "JobQueue", "ModActivity";
    INSERT INTO "Image" (id, url, ingestion, "blockedFor", "userId", "needsReview") VALUES
      (${WITHHELD}, 'shared', 'Blocked', 'AiNotVerified', 7, NULL),
      (${PLAIN}, 'plain', 'Blocked', 'AiNotVerified', 7, NULL),
      (3, 'shared', 'Blocked', 'CSAM', 8, NULL),
      (${KEPT_REVIEW}, 'k1', 'Blocked', 'AiNotVerified', 7, 'minor'),
      (${KEPT_ACTIVITY}, 'k2', 'Blocked', 'AiNotVerified', 7, NULL);
    INSERT INTO "ModActivity" ("entityType", "entityId", activity) VALUES ('image', ${KEPT_ACTIVITY}, 'review');
  `);
});

describe('reprocessing exempt blocked images', () => {
  it('leaves an image withheld from a moderator without the grant blocked, and unqueued', async () => {
    expect(await reprocessExemptBatch([WITHHELD, PLAIN])).toEqual([PLAIN]);
    const { rows } = await holder.db.query<{ id: number; ingestion: string }>(
      `SELECT id, ingestion FROM "Image" WHERE id = ANY($1) ORDER BY id`,
      [[WITHHELD, PLAIN]]
    );
    expect(rows).toEqual([
      { id: WITHHELD, ingestion: 'Blocked' },
      { id: PLAIN, ingestion: 'Rescan' },
    ]);
    const queued = await holder.db.query<{ entityId: number }>(`SELECT "entityId" FROM "JobQueue"`);
    expect(queued.rows).toEqual([{ entityId: PLAIN }]);
  });

  it('re-queues only rows the scan would not keep', async () => {
    const ids = [PLAIN, KEPT_REVIEW, KEPT_ACTIVITY];
    expect(await reprocessExemptBatch(ids)).toEqual([PLAIN]);
    const { rows } = await holder.db.query<{ id: number; ingestion: string; blockedFor: string }>(
      `SELECT id, ingestion, "blockedFor" FROM "Image" WHERE id = ANY($1) ORDER BY id`,
      [ids]
    );
    expect(rows).toEqual([
      { id: PLAIN, ingestion: 'Rescan', blockedFor: null },
      { id: KEPT_REVIEW, ingestion: 'Blocked', blockedFor: 'AiNotVerified' },
      { id: KEPT_ACTIVITY, ingestion: 'Blocked', blockedFor: 'AiNotVerified' },
    ]);
    const queued = await holder.db.query<{ entityId: number }>(`SELECT "entityId" FROM "JobQueue"`);
    expect(queued.rows).toEqual([{ entityId: PLAIN }]);
  });
});
