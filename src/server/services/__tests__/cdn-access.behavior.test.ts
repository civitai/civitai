import { PGlite } from '@electric-sql/pglite';
import { S3Client } from '@aws-sdk/client-s3';
import { Prisma } from '@prisma/client';
import { readFileSync } from 'fs';
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import path from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { setEnv } from '~/__tests__/mocks/env.mock';
import type * as ConcurrencyHelpers from '~/server/utils/concurrency-helpers';
import type * as FliptClient from '~/server/flipt/client';
import type * as CloudflareClient from '~/server/cloudflare/client';
import type * as ImageUrlOwnership from '~/server/services/image-url-ownership';
import { loggingMock } from '~/__tests__/mocks/logging.mock';

// Booting PGlite (WASM Postgres) can exceed the default hook timeout on a contended runner.
vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

// '' keeps the purge urls relative, as asserted below. Pinned, not left unset: importing
// @prisma/client loads the root `.env`, which fills unset keys.
vi.hoisted(() => {
  process.env.NEXT_PUBLIC_IMAGE_LOCATION = '';
});

/**
 * The takedown CDN sync end to end on an in-process Postgres: the committed triggers queue the
 * writes the real takedown and restore paths make, and the real drain and reconciler turn the queue
 * into image-server calls. Only the network (`fetch`) is faked, so the assertions are on what the
 * image server is asked to do.
 */

const MIGRATIONS = path.resolve(
  __dirname,
  '../../../../packages/civitai-db-schema/prisma/migrations'
);
const BLOCKED_QUEUE_MIGRATION = path.join(
  MIGRATIONS,
  '20260806130000_blocked_image_delete_queue_completeness/migration.sql'
);
const CDN_ACCESS_MIGRATION = path.join(MIGRATIONS, '20261111120000_cdn_access_sync/migration.sql');
const CDN_ACCESS_FIXES_MIGRATION = path.join(
  MIGRATIONS,
  '20261121120000_cdn_access_sync_fixes/migration.sql'
);
const SHOP_TAKEDOWN_MIGRATION = path.join(
  MIGRATIONS,
  '20261212120000_image_cdn_shop_takedown/migration.sql'
);
const PERSIST_RETRY_MIGRATION = path.join(
  MIGRATIONS,
  '20261129120000_job_queue_image_cdn_persist_retry_type/migration.sql'
);

const HARD_DELETE_MIGRATION = path.join(
  MIGRATIONS,
  '20280109163700_image_cdn_hard_delete/migration.sql'
);
const EDGE_PURGE_RETRY_MIGRATION = path.join(
  MIGRATIONS,
  '20280115173000_retracted_edge_purge_retry/migration.sql'
);

const CACHER = 'http://image-cacher.test';
const OWNER = 10;
const OTHER_OWNER = 11;
const MOD = 900;

/** Image keys as stored: the image server only knows uuid keys. */
const u = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const SHARED = u(100);
const GONE = u(101);
const DELETED = u(102);

const pg = { db: null as unknown as PGlite };

vi.mock('~/server/utils/concurrency-helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof ConcurrencyHelpers>()),
  // The retry backoff; the attempts are what is under test, not the wait between them.
  sleep: async () => undefined,
}));
const isFlipt = vi.hoisted(() => vi.fn(async (_flag: string) => true));
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  isFlipt,
}));
/** The CDN purge: every url it was handed, in order, or a scripted rejection. */
const purged: string[][] = [];
let purgeFails = 0;
const purgeUrlsOrThrow = vi.hoisted(() => vi.fn());
vi.mock('~/server/cloudflare/client', async (importOriginal) => ({
  ...(await importOriginal<typeof CloudflareClient>()),
  purgeUrlsOrThrow,
}));

type Call = { method: string; path: string };
const calls: Call[] = [];
/** Statuses to answer, in order, before falling back to 202. */
let scripted: number[] = [];
/** Answers by call instead, ahead of `scripted`: a status, or an error to throw. */
let respond: ((c: Call) => number | Error | Promise<number> | undefined) | null = null;
const fetchFake = vi.fn(async (input: string, init?: { method?: string }) => {
  const call = { method: init?.method ?? 'GET', path: input.replace(CACHER, '') };
  calls.push(call);
  const answer = await respond?.(call);
  if (answer instanceof Error) throw answer;
  const status = answer ?? (scripted.length ? (scripted.shift() as number) : 202);
  const body = kind(call) === 'retract' ? retractBody : {};
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(),
    json: async () => body,
  } as Response;
});
/** A whole retraction, as the image server answers one that deleted everything it found. */
const FULL_RETRACTION = {
  publicBlobRetraction: {
    candidates: 2,
    retracted: 2,
    unverified: 0,
    failed: 0,
    notRetracted: 0,
    lookupErrors: 0,
  },
};
/** A 2xx retraction answer with these counts changed from a whole one. */
const shortOf = (counts: Partial<typeof FULL_RETRACTION.publicBlobRetraction>) => ({
  publicBlobRetraction: { ...FULL_RETRACTION.publicBlobRetraction, ...counts },
});
/** Every 2xx answer that may have left copies behind. */
const SHORTFALLS: [string, unknown][] = [
  ['a failed delete', shortOf({ failed: 1, retracted: 1 })],
  ['a delete the time budget skipped', shortOf({ notRetracted: 1, retracted: 1 })],
  ['a failed lookup', shortOf({ lookupErrors: 1 })],
  ['no candidates', shortOf({ candidates: 0, retracted: 0 })],
  ['no counts', {}],
];
/** What a retraction call answers with; a test sets a shortfall here. */
let retractBody: unknown = FULL_RETRACTION;

/**
 * Upload key issue records: who each key was issued to. A key with no entry has no record,
 * `unreadKeys` are keys whose record read fails, and `issuersFail` makes the lookup throw.
 */
const issuedTo = new Map<string, number>();
const unreadKeys = new Set<string>();
let issuersFail = false;
vi.mock('~/server/services/image-url-ownership', async (importOriginal) => ({
  ...(await importOriginal<typeof ImageUrlOwnership>()),
  keyIssueRecords: async (keys: string[]) => {
    if (issuersFail) throw new Error('issue record unreadable');
    const owners = new Map<string, number>();
    // As the real one: a failed read of one store can leave the other's answer standing.
    for (const k of keys) if (issuedTo.has(k)) owners.set(k, issuedTo.get(k)!);
    return { owners, failed: keys.some((k) => unreadKeys.has(k)) };
  },
}));

const realFetch = globalThis.fetch;
const s3Send = vi.spyOn(S3Client.prototype, 'send');

const {
  lastSyncGauge,
  oldestWaitingGauge,
  syncCdnAccess,
  reconcileCdnAccess,
  retryTakedownPersists,
  sendTakedownPersistOrRetry,
  recordShopTakedownArtwork,
  retractHardDeletes,
} = await import('~/server/services/cdn-access.service');
const { retryRetractedEdgePurges } = await import('~/server/services/retracted-edge-purge');
const { persistDeletedTakedowns, PERSIST_RETRY_MAX_ATTEMPTS } = await import(
  '~/server/services/cdn-access.service'
);
const { cdnAccessSync, cdnAccessReconcile } = await import('~/server/jobs/cdn-access-sync');
const { queueOwnerBanAccess, countMissingAccessRows } = await import(
  '~/server/services/cdn-access.service'
);
const { getImageEdgePurgeUrls } = await import('~/server/services/image-edge-purge');
const { EVIDENCE_VERIFIED_KEY, CSAM_HOLD_POST_UNPUBLISH_REASON } = await import(
  '~/server/services/cdn-access.service'
);
const { MODERATOR_TAKEDOWN_ACTIVITIES } = await import(
  '~/server/common/moderator-takedown-activities'
);
const { POST_PENDING_DELETE_REASON } = await import('@civitai/db-queries/content-deletion');

const sql = (strings: TemplateStringsArray, ...values: unknown[]) => {
  const q = Prisma.sql(strings, ...(values as never[]));
  return pg.db.query(q.text, q.values as unknown[]);
};

beforeAll(async () => {
  pg.db = await PGlite.create();
  await pg.db.exec(`
    CREATE TYPE "EntityType" AS ENUM ('Image', 'Post');
    CREATE TYPE "JobQueueType" AS ENUM ('BlockedImageDelete', 'ImageStorageDelete');
    CREATE TYPE "ImageIngestionStatus" AS ENUM
      ('Pending', 'Scanned', 'Error', 'Blocked', 'NotFound', 'Rescan');
    CREATE TABLE "JobQueue" (
      type "JobQueueType" NOT NULL,
      "entityType" "EntityType" NOT NULL,
      "entityId" int NOT NULL,
      "createdAt" timestamp(3) NOT NULL DEFAULT now(),
      data jsonb,
      PRIMARY KEY ("entityType", "entityId", type)
    );
    -- As defined in production.
    CREATE FUNCTION create_job_queue_record(entityid integer, entitytype text, type text)
    RETURNS void LANGUAGE plpgsql AS $$
    BEGIN
      INSERT INTO "JobQueue" ("entityId", "entityType", "type")
      VALUES (entityId, entityType::"EntityType", type::"JobQueueType")
      ON CONFLICT DO NOTHING;
    END;
    $$;
    CREATE TABLE "Model" (id int PRIMARY KEY, status text NOT NULL, meta jsonb NOT NULL DEFAULT '{}');
    CREATE TABLE "ModelVersion" (
      id int PRIMARY KEY,
      "modelId" int NOT NULL,
      status text NOT NULL,
      meta jsonb NOT NULL DEFAULT '{}'
    );
    CREATE TABLE "Post" (
      id int PRIMARY KEY,
      "userId" int NOT NULL,
      "modelVersionId" int,
      "publishedAt" timestamp(3),
      metadata jsonb
    );
    CREATE TABLE "Image" (
      id int PRIMARY KEY,
      "userId" int NOT NULL,
      url text NOT NULL,
      "postId" int,
      ingestion "ImageIngestionStatus" NOT NULL DEFAULT 'Scanned',
      "blockedFor" text,
      "needsReview" text,
      minor boolean NOT NULL DEFAULT false,
      "nsfwLevel" int NOT NULL DEFAULT 0,
      "nsfwLevelLocked" boolean NOT NULL DEFAULT false,
      name text,
      type text NOT NULL DEFAULT 'image'
    );
    CREATE TABLE "ModActivity" (
      id serial PRIMARY KEY,
      "userId" int,
      activity text NOT NULL,
      "entityType" text,
      "entityId" int,
      "createdAt" timestamp(3) NOT NULL DEFAULT now()
    );
    CREATE TABLE "User" (id int PRIMARY KEY, meta jsonb DEFAULT '{}', "bannedAt" timestamp(3));
    CREATE TABLE "CsamReport" (
      id serial PRIMARY KEY,
      "userId" int,
      "reportSentAt" timestamp(3),
      "archivedAt" timestamp(3),
      details jsonb NOT NULL DEFAULT '{}',
      images jsonb NOT NULL DEFAULT '[]'
    );
    -- A view here; in production a table that a trigger keeps in step with "CsamReport".
    CREATE VIEW "CsamReportListedImage" AS
      SELECT r.id AS "reportId", x->>'id' AS "imageId", (x->>'id')::bigint AS "imageIdNum"
      FROM "CsamReport" r CROSS JOIN LATERAL jsonb_array_elements(r.images) x;
    CREATE TABLE "Cosmetic" (id int PRIMARY KEY, "createdById" int, data jsonb);
    CREATE TABLE "CosmeticShopItem" (
      id int PRIMARY KEY,
      "cosmeticId" int,
      "addedById" int,
      meta jsonb NOT NULL DEFAULT '{}'
    );
    CREATE TABLE "ItemDefinition" (id int PRIMARY KEY, "imageUrl" text);
  `);
  await pg.db.exec(readFileSync(BLOCKED_QUEUE_MIGRATION, 'utf8'));
  await pg.db.exec(readFileSync(CDN_ACCESS_MIGRATION, 'utf8'));
  await pg.db.exec(readFileSync(CDN_ACCESS_FIXES_MIGRATION, 'utf8'));
  await pg.db.exec(readFileSync(PERSIST_RETRY_MIGRATION, 'utf8'));
  await pg.db.exec(readFileSync(SHOP_TAKEDOWN_MIGRATION, 'utf8'));
  await pg.db.exec(readFileSync(HARD_DELETE_MIGRATION, 'utf8'));
  await pg.db.exec(readFileSync(EDGE_PURGE_RETRY_MIGRATION, 'utf8'));
});

afterAll(async () => {
  await pg.db.close();
});

beforeEach(async () => {
  await pg.db.exec(`
    TRUNCATE "JobQueue", "Image", "Post", "ModelVersion", "Model", "ModActivity", "CsamReport",
      "ImageCdnAccess", "ImageCdnModeratorDelete", "ImageCdnAccessClaim",
      "Cosmetic", "CosmeticShopItem", "ItemDefinition", "ImageCdnShopTakedown", "ImageCdnHardDelete",
      "RetractedEdgePurgeRetry";
    INSERT INTO "Model" (id, status) VALUES (1, 'Published');
    INSERT INTO "ModelVersion" (id, "modelId", status) VALUES (1, 1, 'Published');
  `);
  calls.length = 0;
  scripted = [];
  respond = null;
  retractBody = FULL_RETRACTION;
  purged.length = 0;
  purgeFails = 0;
  combinedOk.clear();
  issuedTo.clear();
  issuersFail = false;
  unreadKeys.clear();
  purgeUrlsOrThrow.mockReset().mockImplementation(async (urls: string[]) => {
    if (purgeFails > 0) {
      purgeFails--;
      throw new Error('purge failed');
    }
    purged.push(urls);
  });
  loggingMock.logToAxiom.mockClear();
  fetchFake.mockClear();
  s3Send.mockClear();
  isFlipt.mockClear();
  vi.stubGlobal('fetch', fetchFake);
  setEnv({
    IMAGE_CACHER_URL: CACHER,
    IMAGE_CACHER_ADMIN_SECRET: 'secret',
    CDN_ACCESS_SYNC_MAX_RETRACTS_PER_RUN: 15,
    EDGE_PURGE_QUEUE_MAX_URLS_PER_RUN: 200,
  });
  const run = async (strings: TemplateStringsArray, ...values: unknown[]) =>
    sql(strings, ...values);
  dbMock.dbWrite.$queryRaw.mockImplementation(
    (async (...a: Parameters<typeof run>) => (await run(...a)).rows) as never
  );
  dbMock.dbWrite.$executeRaw.mockImplementation(
    (async (...a: Parameters<typeof run>) => (await run(...a)).affectedRows ?? 0) as never
  );
});

// ── the writes the real paths make ──────────────────────────────────────────────────────────────

const image = (id: number, over: { userId?: number; url?: string; postId?: number } = {}) =>
  sql`INSERT INTO "Image" (id, "userId", url, "postId")
      VALUES (${id}, ${over.userId ?? OWNER}, ${over.url ?? u(id)}, ${over.postId ?? null})`;

const publishedPost = (id: number, userId = OWNER) =>
  sql`INSERT INTO "Post" (id, "userId", "modelVersionId", "publishedAt")
      VALUES (${id}, ${userId}, 1, now() - interval '1 day')`;

/** Marks the queued rows of these ids as retention deletes, as the delete that queued them would. */
const markRetention = (from: number, count: number) =>
  sql`UPDATE "JobQueue" SET data = data || jsonb_build_object('retention', data->'seq')
      WHERE type = 'CdnAccessSync' AND "entityId" BETWEEN ${from}::int AND ${
    from + count - 1
  }::int`;

/** `handleBlockImages` / the moderator app's `blockImage`: the block, then the activity row. */
const moderatorBlock = async (id: number) => {
  await sql`UPDATE "Image" SET ingestion = 'Blocked', "blockedFor" = 'moderated' WHERE id = ${id}`;
  await sql`INSERT INTO "ModActivity" ("userId", activity, "entityType", "entityId")
            VALUES (${MOD}, 'review', 'image', ${id})`;
};
/** The scan pipeline: same `blockedFor`, no activity. */
const scannerBlock = (id: number) =>
  sql`UPDATE "Image" SET ingestion = 'Blocked', "blockedFor" = 'moderated' WHERE id = ${id}`;
/** `report.service` on a user's CSAM report. */
const reportCsamBlock = (id: number) =>
  sql`UPDATE "Image" SET ingestion = 'Blocked', "blockedFor" = 'CSAM' WHERE id = ${id}`;
/** The moderator app's `acceptImage`: un-blocks, drops the delete queue row, writes a `review` row. */
const acceptImage = async (id: number) => {
  await sql`UPDATE "Image" SET ingestion = 'Scanned', "blockedFor" = NULL WHERE id = ${id}`;
  await sql`DELETE FROM "JobQueue" WHERE type = 'BlockedImageDelete' AND "entityId" = ${id}`;
  await sql`INSERT INTO "ModActivity" ("userId", activity, "entityType", "entityId")
            VALUES (${MOD}, 'review', 'image', ${id})`;
};

/** The row a moderator delete records (`ImageCdnModeratorDelete`): the one thing that retracts a deny. */
const recordModeratorDelete = (id: number) =>
  sql`INSERT INTO "ImageCdnModeratorDelete" ("imageId", url, "userId", "csamReview")
      VALUES (${id}, ${u(id)}, ${OWNER}, false)`;

/** The post UPDATE in `unpublishModelById` / `unpublishModelVersionById`, as `actorId`. */
const modelCascade = async (
  postId: number,
  actorId: number,
  status: string,
  reason: string | null = null
) => {
  await sql`UPDATE "ModelVersion"
    SET status = ${status},
        meta = CASE WHEN ${reason}::text IS NULL THEN meta
                    ELSE meta || jsonb_build_object('unpublishedReason', ${reason}::text) END
    WHERE id = 1`;
  await sql`UPDATE "Post"
    SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(
          'unpublishedAt', now()::text, 'unpublishedBy', ${actorId}::int, 'prevPublishedAt', "publishedAt"),
        "publishedAt" = NULL
    WHERE id = ${postId} AND "publishedAt" IS NOT NULL`;
};
/** A moderator's unpublish, as `takeDownPost` stamps it (its takedown mark left out). */
const moderatorPostUnpublish = (postId: number, reason = 'other') =>
  sql`UPDATE "Post"
    SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(
          'unpublishedAt', now()::text, 'unpublishedBy', ${MOD}::int,
          'unpublishedReason', ${reason}::text, 'prevPublishedAt', "publishedAt"),
        "publishedAt" = NULL
    WHERE id = ${postId} AND "publishedAt" IS NOT NULL`;
/** The republish in `process-scheduled-publishing` / `publishModelById`. */
const republish = async (postId: number) => {
  await sql`UPDATE "ModelVersion" SET status = 'Published' WHERE id = 1`;
  await sql`UPDATE "Post"
    SET "publishedAt" = ("metadata"->>'prevPublishedAt')::timestamp,
        "metadata" = "metadata" - 'unpublishedAt' - 'unpublishedBy' - 'prevPublishedAt'
          - 'unpublishedReason'
    WHERE id = ${postId}`;
};

/** A sent CSAM report with a verified evidence copy, naming `userId` and listing `imageIds`. */
const verifiedReport = (imageIds: number[], userId = OWNER) =>
  sql`INSERT INTO "CsamReport" ("userId", "reportSentAt", details, images)
      VALUES (${userId}, now(), jsonb_build_object(${EVIDENCE_VERIFIED_KEY}::text, '2026-10-20T12:00:00Z'),
              ${JSON.stringify(imageIds.map((id) => ({ id })))}::jsonb)`;
const coverImages = (imageIds: number[]) =>
  sql`UPDATE "CsamReport" SET "reportSentAt" = now(), details = jsonb_build_object(${EVIDENCE_VERIFIED_KEY}::text, '2026-10-20T12:00:00Z'),
      images = ${JSON.stringify(imageIds.map((id) => ({ id })))}::jsonb`;

/** An unsent report naming `userId`, which holds them until it is sent. */
const unsentReport = (userId: number) =>
  sql`INSERT INTO "CsamReport" ("userId") VALUES (${userId})`;
const dropUnsentReports = () => sql`DELETE FROM "CsamReport" WHERE "reportSentAt" IS NULL`;

// ── observations ────────────────────────────────────────────────────────────────────────────────

const isPersist = (c: Call) => c.path.includes('persist=');
const kind = (c: Call) =>
  c.method === 'DELETE' ? 'allow' : c.path.includes('retractPublicBlobs=true') ? 'retract' : 'deny';
const onUrl = (url: string) => (c: Call) => c.path.includes(`imageKey=${encodeURIComponent(url)}`);
/** The calls that move a url's state. A persist follows a retraction and is read separately. */
const callsFor = (url: string) =>
  calls
    .filter(onUrl(url))
    .filter((c) => !isPersist(c))
    .map(kind);
const persistsFor = (url: string) => calls.filter(onUrl(url)).filter(isPersist);
/** Urls a test sends a retraction-carrying persist for on purpose: a hard-deleted takedown's retry. */
const combinedOk = new Set<string>();
const retryRows = async () =>
  (
    await sql`SELECT "entityId", data FROM "JobQueue" WHERE type = 'ImageCdnPersistRetry'
              ORDER BY "entityId"`
  ).rows as { entityId: number; data: Record<string, unknown> }[];
const logsOf = (type: string, name: string) =>
  loggingMock.logToAxiom.mock.calls
    .map((c) => c[0] as Record<string, unknown>)
    .filter((x) => x.type === type && x.name === name);
const errorLogs = (name: string) => logsOf('error', name);

/**
 * 🔴 Every scenario in this file doubles as a negative: a persist goes out only for a url this run
 * has retracted and not lifted since, and as exactly `&persist=true`. A persist leaking onto a deny,
 * a lift or a re-assert fails whichever test drove it there.
 */
afterEach(() => {
  const retracted = new Set<string>();
  for (const c of calls) {
    const key = /imageKey=([^&]+)/.exec(c.path)?.[1] ?? '';
    if (!isPersist(c)) {
      if (kind(c) === 'retract') retracted.add(key);
      if (kind(c) === 'allow') retracted.delete(key);
      continue;
    }
    expect(c.path, 'persist sent with a value other than true').toMatch(/&persist=true(&|$)/);
    expect(c.method).toBe('POST');
    // Only a retry for a hard-deleted takedown carries its own retraction.
    if (kind(c) === 'retract') {
      expect(
        combinedOk.has(decodeURIComponent(key)),
        `persist rode on a retraction: ${c.path}`
      ).toBe(true);
      continue;
    }
    expect(retracted.has(key), `persist sent for ${c.path} without a standing retraction`).toBe(
      true
    );
  }
});
const queued = async () =>
  (await sql`SELECT count(*)::int AS n FROM "JobQueue" WHERE type = 'CdnAccessSync'`).rows[0] as {
    n: number;
  };
const stateOf = async (url: string) =>
  (
    (await sql`SELECT state FROM "ImageCdnAccess" WHERE url = ${url}`).rows[0] as
      | { state: string }
      | undefined
  )?.state;

describe('image takedowns', () => {
  it('a moderator block denies and retracts', async () => {
    await image(1);
    await moderatorBlock(1);
    await syncCdnAccess();
    expect(callsFor(u(1))).toEqual(['retract']);
    expect(await stateOf(u(1))).toBe('Retracted');
    expect((await queued()).n).toBe(0);
  });

  // The moderator retracted-media reads take a retraction as outright only when both stamps are
  // equal, which holds only when one INSERT writes both from the database clock.
  it('stamps an outright retraction with its deny time exactly, and a deny with none', async () => {
    await image(1);
    await image(2);
    await moderatorBlock(1);
    await scannerBlock(2);
    await syncCdnAccess();
    const stamps = (
      await sql`SELECT url, "retractedAt" IS NULL AS unset, "retractedAt" = "deniedAt" AS equal
                FROM "ImageCdnAccess" ORDER BY url`
    ).rows;
    expect(stamps).toEqual([
      { url: u(1), unset: false, equal: true },
      { url: u(2), unset: true, equal: null },
    ]);
  });

  it('keeps the deny time when a later run upgrades it, so the stamps differ', async () => {
    setEnv({ CDN_ACCESS_SYNC_MAX_RETRACTS_PER_RUN: 1 });
    await image(1);
    await image(2);
    await moderatorBlock(1);
    await moderatorBlock(2);
    await syncCdnAccess();
    expect(callsFor(u(2))).toEqual(['deny']);
    await syncCdnAccess();
    expect(callsFor(u(2))).toEqual(['deny', 'retract']);
    const [row] = (
      await sql`SELECT "retractedAt" = "deniedAt" AS equal FROM "ImageCdnAccess" WHERE url = ${u(
        2
      )}`
    ).rows;
    expect(row).toEqual({ equal: false });
  });

  it('binds no timestamp in the state write, so both stamps come from the database clock', async () => {
    await image(1);
    await moderatorBlock(1);
    dbMock.dbWrite.$executeRaw.mockClear();
    await syncCdnAccess();
    const writes = dbMock.dbWrite.$executeRaw.mock.calls.filter(([strings]) =>
      (strings as TemplateStringsArray).join('?').includes('INSERT INTO "ImageCdnAccess"')
    );
    expect(writes.length).toBeGreaterThan(0);
    for (const [, ...values] of writes) expect(values.some((v) => v instanceof Date)).toBe(false);
  });

  it('an automated block denies without retracting', async () => {
    await image(1);
    await scannerBlock(1);
    await syncCdnAccess();
    expect(callsFor(u(1))).toEqual(['deny']);
    expect(await stateOf(u(1))).toBe('Denied');
  });

  it('a report-driven CSAM block stays denied after a moderator review', async () => {
    await image(1);
    await reportCsamBlock(1);
    await syncCdnAccess();
    expect(callsFor(u(1))).toEqual(['deny']);

    await sql`INSERT INTO "ModActivity" ("userId", activity, "entityType", "entityId")
              VALUES (${MOD}, 'review', 'image', 1)`;
    await syncCdnAccess();
    expect(callsFor(u(1))).toEqual(['deny']);
  });

  it('an activity older than the block does not make it a takedown', async () => {
    await image(1);
    await sql`INSERT INTO "ModActivity" ("userId", activity, "entityType", "entityId", "createdAt")
              VALUES (${MOD}, 'review', 'image', 1, now() - interval '1 hour')`;
    await scannerBlock(1);
    await syncCdnAccess();
    expect(callsFor(u(1))).toEqual(['deny']);
  });

  it('a moderator un-block lifts the deny and is never read as a takedown', async () => {
    await image(1);
    await scannerBlock(1);
    await syncCdnAccess();
    // The delete-queue row survives this un-block, and the review row post-dates it.
    await acceptImage(1);
    await syncCdnAccess();
    expect(callsFor(u(1))).toEqual(['deny', 'allow']);
    expect(await stateOf(u(1))).toBeUndefined();
  });

  it('a report-driven block after a moderator accept is deny only', async () => {
    await image(1);
    await scannerBlock(1);
    await syncCdnAccess();
    await acceptImage(1);
    await syncCdnAccess();
    calls.length = 0;
    await reportCsamBlock(1);
    await syncCdnAccess();
    expect(calls.map(kind)).toEqual(['deny']);
  });

  it('access case 1', async () => {
    await image(1);
    await scannerBlock(1);
    await syncCdnAccess();
    await sql`UPDATE "Image" SET ingestion = 'Error' WHERE id = 1`;
    expect((await queued()).n).toBe(1);
    await syncCdnAccess();
    expect(callsFor(u(1))).toEqual(['deny']);
    expect(await stateOf(u(1))).toBe('Denied');
  });

  it('access case 2', async () => {
    await sql`INSERT INTO "Image" (id, "userId", url, ingestion, "blockedFor")
              VALUES (1, ${OWNER}, ${u(1)}, 'Error', 'moderated')`;
    await sql`SELECT queue_cdn_access_sync(1, 'Image', NULL)`;
    await syncCdnAccess();
    expect(callsFor(u(1))).toEqual(['deny']);
    expect(await stateOf(u(1))).toBe('Denied');
  });

  it('an AiNotVerified block makes no call', async () => {
    await image(1);
    await sql`UPDATE "Image" SET ingestion = 'Blocked', "blockedFor" = 'AiNotVerified' WHERE id = 1`;
    expect((await queued()).n).toBe(1);
    await syncCdnAccess();
    expect(calls).toEqual([]);
  });

  it('an image inserted already Blocked is denied', async () => {
    await sql`INSERT INTO "Image" (id, "userId", url, ingestion, "blockedFor")
              VALUES (1, ${OWNER}, ${u(1)}, 'Blocked', 'moderated')`;
    await syncCdnAccess();
    expect(callsFor(u(1))).toEqual(['deny']);
  });

  it('restoring a retracted image lifts the deny', async () => {
    await image(1);
    await moderatorBlock(1);
    await syncCdnAccess();
    await sql`UPDATE "Image" SET ingestion = 'Scanned', "blockedFor" = NULL WHERE id = 1`;
    await syncCdnAccess();
    expect(callsFor(u(1))).toEqual(['retract', 'allow']);
    expect(await stateOf(u(1))).toBeUndefined();
  });

  it('only the takedown activity kinds queue a re-check', async () => {
    await image(1);
    for (const activity of MODERATOR_TAKEDOWN_ACTIVITIES) {
      await sql`DELETE FROM "JobQueue"`;
      await sql`INSERT INTO "ModActivity" ("userId", activity, "entityType", "entityId")
                VALUES (${MOD}, ${activity}, 'image', 1)`;
      expect((await queued()).n, activity).toBe(1);
    }
    await sql`DELETE FROM "JobQueue"`;
    await sql`INSERT INTO "ModActivity" ("userId", activity, "entityType", "entityId")
              VALUES (${MOD}, 'bulkRestore', 'image', 1)`;
    expect((await queued()).n).toBe(0);
  });
});

describe('post takedowns', () => {
  beforeEach(async () => {
    await publishedPost(5);
    await image(1, { postId: 5 });
    await image(2, { postId: 5 });
  });

  it('a violation unpublish by a moderator retracts every image, and a republish lifts them', async () => {
    await modelCascade(5, MOD, 'UnpublishedViolation');
    await syncCdnAccess();
    expect(callsFor(u(1))).toEqual(['retract']);
    expect(callsFor(u(2))).toEqual(['retract']);

    await republish(5);
    await syncCdnAccess();
    expect(callsFor(u(1))).toEqual(['retract', 'allow']);
    expect(callsFor(u(2))).toEqual(['retract', 'allow']);
  });

  // The stamp content-deletion's kept-post delete writes (-1: a system actor such as the account
  // deletion drain). Kept for an open case, nothing is decided yet: deny, reversible, never retract.
  const pendingDeleteStamp = (postId: number, by: number) =>
    sql`UPDATE "Post"
      SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(
            'unpublishedAt', now()::text, 'unpublishedBy', ${by}::int,
            'unpublishedReason', ${POST_PENDING_DELETE_REASON}::text, 'prevPublishedAt', "publishedAt"),
          "publishedAt" = NULL
      WHERE id = ${postId}`;

  it.each([
    ['a system', -1],
    ["a moderator's own", MOD],
    ["the owner's", OWNER],
  ])('%s delete a case keeps denies its post without retracting', async (_, by) => {
    await pendingDeleteStamp(5, by);
    await syncCdnAccess();
    expect(callsFor(u(1))).toEqual(['deny']);
    expect(callsFor(u(2))).toEqual(['deny']);
  });

  it.each([
    ['a system', -1],
    ["the owner's", OWNER],
  ])(
    "a kept post's stamp from %s delete does not soften a moderator's violation takedown of its version",
    async (_, by) => {
      await sql`UPDATE "ModelVersion" SET status = 'UnpublishedViolation' WHERE id = 1`;
      await pendingDeleteStamp(5, by);
      await syncCdnAccess();
      expect(callsFor(u(1))).toEqual(['retract']);
    }
  );

  it('a moderator post unpublish retracts', async () => {
    await moderatorPostUnpublish(5);
    await syncCdnAccess();
    expect(callsFor(u(1))).toEqual(['retract']);
  });

  it('a reason left by an earlier moderator unpublish does not make an owner unpublish a takedown', async () => {
    await moderatorPostUnpublish(5);
    await syncCdnAccess();
    // A republish that kept the reason, as one could before republishing cleared it.
    await sql`UPDATE "Post"
      SET "publishedAt" = ("metadata"->>'prevPublishedAt')::timestamp,
          "metadata" = "metadata" - 'unpublishedAt' - 'unpublishedBy' - 'prevPublishedAt'
      WHERE id = 5`;
    await syncCdnAccess();
    expect(callsFor(u(1))).toEqual(['retract', 'allow']);
    calls.length = 0;
    await modelCascade(5, OWNER, 'Unpublished');
    await syncCdnAccess();
    expect(calls).toEqual([]);
  });

  it('a csam-hold removal stays denied, report verified or not', async () => {
    await moderatorPostUnpublish(5, CSAM_HOLD_POST_UNPUBLISH_REASON);
    await syncCdnAccess();
    await reconcileCdnAccess();
    expect(callsFor(u(1))).toEqual(['deny']);

    await sql`INSERT INTO "CsamReport" ("userId") VALUES (${OWNER})`;
    await reconcileCdnAccess();
    expect(callsFor(u(1))).toEqual(['deny']);

    await coverImages([1, 2]);
    await reconcileCdnAccess();
    expect(callsFor(u(1))).toEqual(['deny']);
  });

  // A hold's takedown entry holds the post even when the reason shown is another unpublish's: a
  // takedown added after or before it, or a post already down when the hold took it.
  const withTakedown = (postId: number, keys: string[]) =>
    sql`UPDATE "Post" SET metadata = metadata || jsonb_build_object('takedown',
      (SELECT jsonb_object_agg(k, '{"kind":"rules"}'::jsonb) FROM unnest(${keys}::text[]) k))
      WHERE id = ${postId}`;
  it.each([
    ['another takedown shows its reason', 'moderator text', ['hold:1', 'manual']],
    ['the post was already down for another reason', 'other', ['hold:1']],
  ])('a hold takedown stays denied when %s', async (_, reason, keys) => {
    await moderatorPostUnpublish(5, reason);
    await withTakedown(5, keys);
    await syncCdnAccess();
    expect(callsFor(u(1))).toEqual(['deny']);
  });

  it('a manual takedown left after the hold is dismissed is not held', async () => {
    await moderatorPostUnpublish(5, 'moderator text');
    await withTakedown(5, ['manual']);
    await syncCdnAccess();
    expect(callsFor(u(1))).toEqual(['retract']);
  });

  it('a csam-hold removal is not released by an earlier report about other images', async () => {
    await verifiedReport([900]);
    await moderatorPostUnpublish(5, CSAM_HOLD_POST_UNPUBLISH_REASON);
    await syncCdnAccess();
    await reconcileCdnAccess();
    expect(callsFor(u(1))).toEqual(['deny']);
  });

  it('a mature-underage violation unpublish stays denied, report verified or not', async () => {
    await modelCascade(5, MOD, 'UnpublishedViolation', 'mature-underage');
    await syncCdnAccess();
    expect(callsFor(u(1))).toEqual(['deny']);

    // A report alone does not release it, sent or not, until its evidence is verified.
    await sql`INSERT INTO "CsamReport" ("userId", "reportSentAt") VALUES (${OWNER}, now())`;
    await reconcileCdnAccess();
    expect(callsFor(u(1))).toEqual(['deny']);

    await coverImages([1, 2]);
    await reconcileCdnAccess();
    expect(callsFor(u(1))).toEqual(['deny']);
  });

  it('a mature-underage violation unpublish is not released by an earlier report about other images', async () => {
    await verifiedReport([900]);
    await modelCascade(5, MOD, 'UnpublishedViolation', 'mature-underage');
    await syncCdnAccess();
    await reconcileCdnAccess();
    expect(callsFor(u(1))).toEqual(['deny']);
  });

  it('an owner unpublishing their own model makes no call', async () => {
    await modelCascade(5, OWNER, 'Unpublished');
    expect((await queued()).n).toBe(1);
    await syncCdnAccess();
    expect(calls).toEqual([]);
    expect((await queued()).n).toBe(0);
  });

  it('an owner-unpublished post stays allowed when its model later becomes a violation', async () => {
    await modelCascade(5, OWNER, 'Unpublished');
    await sql`UPDATE "ModelVersion" SET status = 'UnpublishedViolation' WHERE id = 1`;
    await sql`SELECT queue_cdn_access_sync(5, 'Post', NULL)`;
    await syncCdnAccess();
    expect(calls).toEqual([]);
  });

  it('the ban cascade denies without retracting', async () => {
    await modelCascade(5, MOD, 'Unpublished');
    await syncCdnAccess();
    expect(callsFor(u(1))).toEqual(['deny']);
    expect(callsFor(u(2))).toEqual(['deny']);
  });

  it('a draft that was never published makes no call', async () => {
    await sql`INSERT INTO "Post" (id, "userId", "modelVersionId") VALUES (6, ${OWNER}, 1)`;
    await image(3, { postId: 6 });
    await sql`UPDATE "ModelVersion" SET status = 'UnpublishedViolation' WHERE id = 1`;
    await sql`SELECT queue_cdn_access_sync(3, 'Image', NULL)`;
    await syncCdnAccess();
    expect(calls).toEqual([]);
  });

  it('a first publish queues nothing', async () => {
    await sql`INSERT INTO "Post" (id, "userId", "modelVersionId") VALUES (7, ${OWNER}, 1)`;
    await sql`UPDATE "Post" SET "publishedAt" = now() WHERE id = 7`;
    expect((await queued()).n).toBe(0);
  });
});

describe('shared url', () => {
  it('a takedown wins over a live image of the same owner, and retracts', async () => {
    await image(1, { url: SHARED });
    await image(2, { url: SHARED });
    await moderatorBlock(2);
    await syncCdnAccess();
    expect(callsFor(SHARED)).toEqual(['retract']);
  });

  it('a takedown on a url another owner also uses stops it serving but does not retract', async () => {
    await image(1, { url: SHARED });
    await image(2, { url: SHARED, userId: OTHER_OWNER });
    await moderatorBlock(2);
    await syncCdnAccess();
    await reconcileCdnAccess();
    expect(callsFor(SHARED)).toEqual(['deny']);
  });

  it('the live copy does not lift a deny the takedown holds', async () => {
    await image(1, { url: SHARED });
    await image(2, { url: SHARED, userId: OTHER_OWNER });
    await moderatorBlock(2);
    await syncCdnAccess();
    // Any later write to the live copy re-checks the url; it must stay taken down.
    await sql`SELECT queue_cdn_access_sync(1, 'Image', NULL)`;
    await syncCdnAccess();
    expect(callsFor(SHARED)).toEqual(['deny']);
  });
});

describe('holds', () => {
  it('a CSAM review flag caps a human takedown at deny, and the release does not upgrade it', async () => {
    await image(1);
    await sql`UPDATE "Image" SET "needsReview" = 'csam' WHERE id = 1`;
    await moderatorBlock(1);
    await syncCdnAccess();
    expect(callsFor(u(1))).toEqual(['deny']);

    await sql`UPDATE "Image" SET "needsReview" = NULL WHERE id = 1`;
    await reconcileCdnAccess();
    expect(callsFor(u(1))).toEqual(['deny']);
  });

  it('an unsent CSAM report on the owner caps it at deny', async () => {
    await image(1);
    await sql`INSERT INTO "CsamReport" ("userId") VALUES (${OWNER})`;
    await moderatorBlock(1);
    await syncCdnAccess();
    expect(callsFor(u(1))).toEqual(['deny']);
  });

  it('a sent report still holds while its evidence copy is unverified, archivedAt or not', async () => {
    await image(1);
    await sql`INSERT INTO "CsamReport" ("userId", "reportSentAt", "archivedAt")
              VALUES (${OWNER}, now(), now())`;
    await moderatorBlock(1);
    await syncCdnAccess();
    await reconcileCdnAccess();
    expect(callsFor(u(1))).toEqual(['deny']);

    // Verification of a report covering the image releases the hold, but not the deny.
    await coverImages([1]);
    await reconcileCdnAccess();
    expect(callsFor(u(1))).toEqual(['deny']);
  });

  it('a verification marker that is not a timestamp still holds', async () => {
    await image(1);
    await sql`INSERT INTO "CsamReport" ("userId", "reportSentAt", details)
              VALUES (${OWNER}, now(), jsonb_build_object(${EVIDENCE_VERIFIED_KEY}::text, 'pending'))`;
    await moderatorBlock(1);
    await syncCdnAccess();
    expect(callsFor(u(1))).toEqual(['deny']);
  });

  it('an unsent report naming the owner as its secondary user holds', async () => {
    await image(1);
    await sql`INSERT INTO "CsamReport" ("userId", details)
              VALUES (${OTHER_OWNER}, jsonb_build_object('secondaryUserId', ${OWNER}::int))`;
    await moderatorBlock(1);
    await syncCdnAccess();
    expect(callsFor(u(1))).toEqual(['deny']);
  });

  it('an unsent report on the owner holds an image another verified report covers', async () => {
    await image(1);
    await image(2, { userId: OTHER_OWNER });
    await verifiedReport([1]);
    await verifiedReport([2], OTHER_OWNER);
    await sql`INSERT INTO "CsamReport" ("userId") VALUES (${OWNER})`;
    await sql`INSERT INTO "CsamReport" ("userId", details)
              VALUES (${MOD}, jsonb_build_object('secondaryUserId', ${OTHER_OWNER}::int))`;
    await moderatorBlock(1);
    await moderatorBlock(2);
    await syncCdnAccess();
    expect(callsFor(u(1))).toEqual(['deny']);
    expect(callsFor(u(2))).toEqual(['deny']);
  });

  it('a failed hold lookup holds everyone', async () => {
    await image(1);
    await moderatorBlock(1);
    await pg.db.exec(`ALTER TABLE "CsamReport" RENAME TO "CsamReportAway"`);
    try {
      await syncCdnAccess();
    } finally {
      await pg.db.exec(`ALTER TABLE "CsamReportAway" RENAME TO "CsamReport"`);
    }
    expect(callsFor(u(1))).toEqual(['deny']);
  });

  it('a held image caps a shared url, even when the other row is a takedown', async () => {
    await image(1, { url: SHARED });
    await image(2, { url: SHARED, userId: OTHER_OWNER });
    await sql`UPDATE "Image" SET "needsReview" = 'csam' WHERE id = 1`;
    await moderatorBlock(2);
    await syncCdnAccess();
    expect(callsFor(SHARED)).toEqual(['deny']);
  });
});

describe('report coverage', () => {
  it('a takedown of a reported owner that no verified report covers is deny only', async () => {
    await image(1);
    await verifiedReport([2]);
    await moderatorBlock(1);
    await syncCdnAccess();
    await reconcileCdnAccess();
    expect(callsFor(u(1))).toEqual(['deny']);
  });

  it('a takedown a verified report covers retracts', async () => {
    await image(1);
    await verifiedReport([1]);
    await moderatorBlock(1);
    await syncCdnAccess();
    expect(callsFor(u(1))).toEqual(['retract']);
  });

  it('a takedown of an owner no report names retracts', async () => {
    await image(1);
    await verifiedReport([1], OTHER_OWNER);
    await moderatorBlock(1);
    await syncCdnAccess();
    expect(callsFor(u(1))).toEqual(['retract']);
  });

  it('a report that lists the image but names someone else does not release a reported owner', async () => {
    await image(1);
    await sql`INSERT INTO "CsamReport" ("userId", "reportSentAt", details)
              VALUES (${OWNER}, now(), jsonb_build_object(${EVIDENCE_VERIFIED_KEY}::text, '2026-10-20T12:00:00Z'))`;
    await verifiedReport([1], OTHER_OWNER);
    await moderatorBlock(1);
    await syncCdnAccess();
    expect(callsFor(u(1))).toEqual(['deny']);
  });

  it('a covering report that is not verified, or not sent, does not release', async () => {
    await image(1);
    await image(2);
    await sql`INSERT INTO "CsamReport" ("userId", "reportSentAt", images)
              VALUES (${OWNER}, now(), '[{"id": 1}]'::jsonb)`;
    await sql`INSERT INTO "CsamReport" ("userId", details, images)
              VALUES (${OWNER}, jsonb_build_object(${EVIDENCE_VERIFIED_KEY}::text, '2026-10-20T12:00:00Z'), '[{"id": 2}]'::jsonb)`;
    await moderatorBlock(1);
    await moderatorBlock(2);
    await syncCdnAccess();
    expect(callsFor(u(1))).toEqual(['deny']);
    expect(callsFor(u(2))).toEqual(['deny']);
  });

  it('a covering report that is unsent or unverified covers nothing on its own', async () => {
    await image(1);
    await image(2);
    await sql`INSERT INTO "CsamReport" ("userId", "reportSentAt", images)
              VALUES (${OWNER}, now(), '[{"id": 1}]'::jsonb)`;
    await sql`INSERT INTO "CsamReport" ("userId", details, images)
              VALUES (${OWNER}, jsonb_build_object(${EVIDENCE_VERIFIED_KEY}::text, '2026-10-20T12:00:00Z'),
                      '[{"id": 2}]'::jsonb)`;
    await moderatorBlock(1);
    await moderatorBlock(2);
    // The owner's report hold is read as lifted, so only coverage decides.
    const queryRaw = dbMock.dbWrite.$queryRaw.getMockImplementation();
    dbMock.dbWrite.$queryRaw.mockImplementation((async (...a: unknown[]) => {
      const rows = await queryRaw?.(...(a as Parameters<NonNullable<typeof queryRaw>>));
      return (a[0] as readonly string[]).join('').includes('AS reported')
        ? (rows as { held: boolean }[]).map((r) => ({ ...r, held: false }))
        : rows;
    }) as never);
    await syncCdnAccess();
    expect(callsFor(u(1))).toEqual(['deny']);
    expect(callsFor(u(2))).toEqual(['deny']);
  });

  it('a failed coverage lookup releases nothing', async () => {
    await image(1);
    await verifiedReport([1]);
    await moderatorBlock(1);
    await pg.db.exec(`ALTER TABLE "CsamReport" RENAME COLUMN images TO "imagesAway"`);
    try {
      await syncCdnAccess();
    } finally {
      await pg.db.exec(`ALTER TABLE "CsamReport" RENAME COLUMN "imagesAway" TO images`);
    }
    expect(callsFor(u(1))).toEqual(['deny']);
  });

  it('a verified report with no image list covers nothing', async () => {
    await image(1);
    await sql`INSERT INTO "CsamReport" ("userId", "reportSentAt", details, images)
              VALUES (${OWNER}, now(), jsonb_build_object(${EVIDENCE_VERIFIED_KEY}::text, '2026-10-20T12:00:00Z'), '{"id": 1}'::jsonb)`;
    await moderatorBlock(1);
    await syncCdnAccess();
    expect(callsFor(u(1))).toEqual(['deny']);
  });
});

describe('moderator-app deletes', () => {
  const queueDelete = (id: number, url: string, { userId = OWNER, csamReview = false } = {}) =>
    sql`SELECT queue_cdn_access_sync(${id}::int, 'Image',
          ${JSON.stringify({ url, userId, csamReview, moderatorDelete: true })}::jsonb)`;

  it('retracts a deleted image by the url the queue row carries', async () => {
    await queueDelete(1, GONE);
    await syncCdnAccess();
    expect(callsFor(GONE)).toEqual(['retract']);
  });

  it('denies only when the owner is held', async () => {
    await sql`INSERT INTO "CsamReport" ("userId") VALUES (${OWNER})`;
    await queueDelete(1, GONE);
    await syncCdnAccess();
    expect(callsFor(GONE)).toEqual(['deny']);
  });

  it('denies only when the deleted image was flagged for CSAM review, or the row does not say', async () => {
    await queueDelete(1, GONE, { csamReview: true });
    await sql`SELECT queue_cdn_access_sync(2, 'Image',
          ${JSON.stringify({ url: u(2), userId: OWNER, moderatorDelete: true })}::jsonb)`;
    await syncCdnAccess();
    expect(callsFor(GONE)).toEqual(['deny']);
    expect(callsFor(u(2))).toEqual(['deny']);
  });

  it('keeps a delete on a url the same owner still uses retracted through the reconciler', async () => {
    await image(1, { url: SHARED });
    await queueDelete(2, SHARED);
    await syncCdnAccess();
    await reconcileCdnAccess();
    // A later write to the surviving row re-checks the url.
    await sql`SELECT queue_cdn_access_sync(1, 'Image', NULL)`;
    await syncCdnAccess();
    expect(callsFor(SHARED)).toEqual(['retract']);
  });

  it('keeps a delete on a url another owner still uses denied through the reconciler', async () => {
    await image(1, { url: SHARED });
    await queueDelete(2, SHARED, { userId: OTHER_OWNER });
    await syncCdnAccess();
    await reconcileCdnAccess();
    expect(callsFor(SHARED)).toEqual(['deny']);
    expect(await stateOf(SHARED)).toBe('Denied');
  });

  it('keeps a held delete on record and retracts once the hold is released', async () => {
    await sql`INSERT INTO "CsamReport" ("userId") VALUES (${OWNER})`;
    await queueDelete(1, GONE);
    await syncCdnAccess();
    await reconcileCdnAccess();
    expect(await stateOf(GONE)).toBe('Denied');

    await coverImages([1]);
    await reconcileCdnAccess();
    expect(callsFor(GONE)).toEqual(['deny', 'retract']);
    expect(await stateOf(GONE)).toBe('Retracted');
  });

  it('releases a delete flagged for CSAM review only once a verified report covers it', async () => {
    await queueDelete(1, GONE, { csamReview: true });
    await verifiedReport([900]);
    await syncCdnAccess();
    await reconcileCdnAccess();
    expect(callsFor(GONE)).toEqual(['deny']);

    await verifiedReport([1]);
    await reconcileCdnAccess();
    expect(callsFor(GONE)).toEqual(['deny', 'retract']);
  });

  it('denies only when the queue row does not say whose image it was', async () => {
    await sql`SELECT queue_cdn_access_sync(1, 'Image',
          ${JSON.stringify({ url: GONE, moderatorDelete: true })}::jsonb)`;
    await syncCdnAccess();
    expect(callsFor(GONE)).toEqual(['deny']);
  });
});

describe('Creator Shop takedowns', () => {
  const ART = u(200);
  const COVER = u(201);
  const TAKEDOWN = { takedown: { reason: 'ip', moderatorId: MOD, at: '2026-10-29T00:00:00Z' } };
  /**
   * A listing of cosmetic `id`, whose art is stored as `stored` (shop columns hold what the client
   * sent). The art's key was issued to its creator unless `issued` says otherwise.
   */
  const listing = async (
    id: number,
    {
      stored = ART,
      creator = OWNER as number | null,
      lister = OWNER,
      issued = (creator ?? lister) as number | null,
      takenDown = false,
    } = {}
  ) => {
    if (issued !== null) issuedTo.set(ART, issued);
    await sql`INSERT INTO "Cosmetic" (id, "createdById", data)
              VALUES (${id}, ${creator}, jsonb_build_object('url', ${stored}::text))`;
    await sql`INSERT INTO "CosmeticShopItem" (id, "cosmeticId", "addedById", meta)
              VALUES (${id}, ${id}, ${lister}, ${JSON.stringify(
      takenDown ? TAKEDOWN : {}
    )}::jsonb)`;
  };
  const pack = (id: number, lister: number | null = OWNER) =>
    sql`INSERT INTO "CosmeticShopItem" (id, "cosmeticId", "addedById", meta)
        VALUES (${id}, NULL, ${lister}, jsonb_build_object('coverUrl', ${COVER}::text))`;
  /** `takedownCosmeticShopItem`: the archive writes `meta.takedown`, then records the artwork. */
  const takedown = async (id: number) => {
    await sql`UPDATE "CosmeticShopItem" SET meta = meta || ${JSON.stringify(TAKEDOWN)}::jsonb
              WHERE id = ${id}`;
    return recordShopTakedownArtwork(id);
  };
  /** A moderator or admin hard delete of the listing and its cosmetic. */
  const hardDelete = async (id: number) => {
    await sql`DELETE FROM "CosmeticShopItem" WHERE id = ${id}`;
    await sql`DELETE FROM "Cosmetic" WHERE id = ${id}`;
  };
  const leftServing = () => logsOf('warning', 'shop-takedown-artwork-left-serving');

  it('queues the listing under its id negated, apart from an image with the same id', async () => {
    await image(1, { url: u(1) });
    await sql`SELECT queue_cdn_access_sync(1, 'Image', NULL)`;
    await listing(1);
    await takedown(1);
    expect(
      (await sql`SELECT "entityId" FROM "JobQueue" WHERE type = 'CdnAccessSync' ORDER BY 1`).rows
    ).toEqual([{ entityId: -1 }, { entityId: 1 }]);
  });

  it('retracts the artwork and persists the deny, and never touches the stored original', async () => {
    await listing(1);
    expect(await takedown(1)).toEqual({ queued: 1, unproven: 0, otherOwner: 0, inUse: 0 });
    await syncCdnAccess();

    expect(callsFor(ART)).toEqual(['retract']);
    expect(persistsFor(ART)).toHaveLength(1);
    expect(await stateOf(ART)).toBe('Retracted');
    expect(await queued()).toEqual({ n: 0 });
    // The label's evidence is the stored original: every call is an invalidate on the image server,
    // which retracts its public variants only, and no storage request goes out.
    expect(calls.map((c) => `${c.method} ${c.path.split('?')[0]}`)).toEqual([
      'POST /admin/invalidate',
      'POST /admin/invalidate',
    ]);
    expect(s3Send).not.toHaveBeenCalled();
    expect(leftServing()).toEqual([]);
  });

  it('finds the art by its key whatever form the shop row stored it in', async () => {
    await listing(1, { stored: `https://example.test/${ART.toUpperCase()}` });
    await takedown(1);
    await syncCdnAccess();
    expect(callsFor(ART)).toEqual(['retract']);
  });

  it("retracts a pack's own cover issued to its lister", async () => {
    issuedTo.set(COVER, OWNER);
    await pack(5);
    await takedown(5);
    await syncCdnAccess();
    expect(callsFor(COVER)).toEqual(['retract']);
  });

  it('records nothing for a listing with no artwork key', async () => {
    await sql`INSERT INTO "CosmeticShopItem" (id, "cosmeticId", "addedById") VALUES (6, NULL, ${OWNER})`;
    expect(await takedown(6)).toEqual({ queued: 0, unproven: 0, otherOwner: 0, inUse: 0 });
    expect(await queued()).toEqual({ n: 0 });
  });

  describe("leaves the art serving, and says so, when the key is not shown to be the owner's", () => {
    it('no issue record', async () => {
      await listing(1, { issued: null });
      expect(await takedown(1)).toMatchObject({ queued: 0, unproven: 1 });
    });

    it('a stored value that names no key', async () => {
      await listing(1, { stored: 'https://example.test/art.png' });
      expect(await takedown(1)).toMatchObject({ queued: 0, unproven: 1 });
    });

    it('another user has an image on it', async () => {
      await image(1, { url: ART, userId: OTHER_OWNER });
      await listing(1);
      expect(await takedown(1)).toMatchObject({ queued: 0, inUse: 1 });
    });

    it('issued to someone else', async () => {
      await listing(1, { issued: OTHER_OWNER });
      expect(await takedown(1)).toMatchObject({ queued: 0, otherOwner: 1 });
    });

    it('no owner to prove it for', async () => {
      issuedTo.set(COVER, OWNER);
      await pack(5, null);
      expect(await takedown(5)).toMatchObject({ queued: 0, unproven: 1 });
    });

    it('another listing not taken down uses it', async () => {
      await listing(1);
      await sql`INSERT INTO "CosmeticShopItem" (id, "cosmeticId", "addedById") VALUES (2, 1, ${OWNER})`;
      expect(await takedown(1)).toMatchObject({ queued: 0, inUse: 1 });
    });

    it('a pack not taken down uses it as its cover', async () => {
      await listing(1);
      await sql`INSERT INTO "CosmeticShopItem" (id, "cosmeticId", "addedById", meta)
                VALUES (2, NULL, ${OWNER}, jsonb_build_object('coverUrl', ${ART}::text))`;
      expect(await takedown(1)).toMatchObject({ queued: 0, inUse: 1 });
    });

    it('a box uses it', async () => {
      await listing(1);
      await sql`INSERT INTO "ItemDefinition" (id, "imageUrl") VALUES (1, ${ART})`;
      expect(await takedown(1)).toMatchObject({ queued: 0, inUse: 1 });
    });

    afterEach(async () => {
      await syncCdnAccess();
      expect(calls).toEqual([]);
      expect(await queued()).toEqual({ n: 0 });
      expect(leftServing()).toEqual([expect.objectContaining({ shopItemId: expect.any(Number) })]);
      // Counts and the listing only.
      expect(JSON.stringify(leftServing())).not.toContain('00000000-');
    });
  });

  it('records the keys it proved, then fails for a lookup that failed', async () => {
    issuedTo.set(COVER, OWNER);
    await listing(1);
    await sql`UPDATE "CosmeticShopItem" SET meta = jsonb_build_object('coverUrl', ${COVER}::text)
              WHERE id = 1`;
    unreadKeys.add(COVER);

    await expect(takedown(1)).rejects.toThrow('lookup failed for 1 key(s)');
    expect(await sql`SELECT url FROM "ImageCdnShopTakedown"`.then((r) => r.rows)).toEqual([
      { url: ART },
    ]);
    await syncCdnAccess();
    expect(callsFor(ART)).toEqual(['retract']);
    expect(callsFor(COVER)).toEqual([]);
    expect(leftServing()).toEqual([expect.objectContaining({ unproven: 1, lookupFailed: 1 })]);
  });

  it('fails, recording nothing, when the lookup throws', async () => {
    await listing(1);
    issuersFail = true;
    await expect(takedown(1)).rejects.toThrow('lookup failed for 1 key(s)');
    expect(await sql`SELECT url FROM "ImageCdnShopTakedown"`.then((r) => r.rows)).toEqual([]);
  });

  it('records only the keys it proved, and queues them', async () => {
    await listing(1);
    issuedTo.set(COVER, OTHER_OWNER);
    await sql`UPDATE "CosmeticShopItem" SET meta = jsonb_build_object('coverUrl', ${COVER}::text)
              WHERE id = 1`;
    expect(await takedown(1)).toMatchObject({ queued: 1, otherOwner: 1 });
    expect(await sql`SELECT url FROM "ImageCdnShopTakedown"`.then((r) => r.rows)).toEqual([
      { url: ART },
    ]);
  });

  it("does not take an image of the owner's on the key as proof", async () => {
    await image(1, { url: ART });
    await listing(1, { issued: null });
    expect(await takedown(1)).toMatchObject({ queued: 0, unproven: 1 });
    expect(await sql`SELECT url FROM "ImageCdnShopTakedown"`.then((r) => r.rows)).toEqual([]);
  });

  it('does not record a key whose record names the owner when another read failed for it', async () => {
    await listing(1);
    unreadKeys.add(ART);
    await expect(takedown(1)).rejects.toThrow('lookup failed for 1 key(s)');
    expect(await sql`SELECT url FROM "ImageCdnShopTakedown"`.then((r) => r.rows)).toEqual([]);
  });

  it('a retry that proves fewer keys still queues every key the listing recorded', async () => {
    issuedTo.set(COVER, OWNER);
    await listing(1);
    await sql`UPDATE "CosmeticShopItem" SET meta = jsonb_build_object('coverUrl', ${COVER}::text)
              WHERE id = 1`;
    await takedown(1);
    await sql`DELETE FROM "JobQueue" WHERE type = 'CdnAccessSync'`;
    issuedTo.delete(COVER);

    expect(await recordShopTakedownArtwork(1)).toMatchObject({ queued: 1, unproven: 1 });
    await syncCdnAccess();
    expect(callsFor(ART)).toEqual(['retract']);
    expect(callsFor(COVER)).toEqual(['retract']);
  });

  it('other listings already taken down do not count as using the art', async () => {
    await listing(1);
    await sql`INSERT INTO "CosmeticShopItem" (id, "cosmeticId", "addedById", meta)
              VALUES (2, 1, ${OWNER}, ${JSON.stringify(TAKEDOWN)}::jsonb),
                     (3, NULL, ${OWNER},
                      ${JSON.stringify({ ...TAKEDOWN, coverUrl: ART })}::jsonb)`;
    expect(await takedown(1)).toMatchObject({ queued: 1, inUse: 0 });
  });

  it("caps a takedown at deny when another owner's image arrives before the drain", async () => {
    await listing(1);
    await takedown(1);
    await image(1, { url: ART, userId: OTHER_OWNER });
    await syncCdnAccess();
    await reconcileCdnAccess();
    expect(callsFor(ART)).toEqual(['deny']);
    expect(await stateOf(ART)).toBe('Denied');
  });

  it("retracts art the creator's own image also uses", async () => {
    await image(1, { url: ART });
    await listing(1);
    await takedown(1);
    await syncCdnAccess();
    expect(callsFor(ART)).toEqual(['retract']);
  });

  it('names the lister as the owner of a cosmetic with no creator', async () => {
    await image(1, { url: ART, userId: OTHER_OWNER });
    await listing(1, { creator: null, lister: OTHER_OWNER });
    await takedown(1);
    await syncCdnAccess();
    expect(callsFor(ART)).toEqual(['retract']);
  });

  it('caps a held creator at deny, and retracts once the hold is released', async () => {
    await unsentReport(OWNER);
    await listing(1);
    await takedown(1);
    await syncCdnAccess();
    expect(callsFor(ART)).toEqual(['deny']);

    await dropUnsentReports();
    await reconcileCdnAccess();
    expect(callsFor(ART)).toEqual(['deny', 'retract']);
  });

  it('leaves an upgrade to the drain while a takedown row still covers the art', async () => {
    await unsentReport(OWNER);
    await listing(1);
    await takedown(1);
    await syncCdnAccess();
    await dropUnsentReports();
    await takedown(1);

    expect(await reconcileCdnAccess()).toMatchObject({ leftToSync: 1 });
    expect(callsFor(ART)).toEqual(['deny']);
    await syncCdnAccess();
    expect(callsFor(ART)).toEqual(['deny', 'retract']);
  });

  it('holds the creator, not the lister, of a cosmetic someone else listed', async () => {
    await unsentReport(OWNER);
    await listing(1, { lister: OTHER_OWNER });
    await takedown(1);
    await syncCdnAccess();
    expect(callsFor(ART)).toEqual(['deny']);
  });

  it('caps a creator any CSAM report names at deny', async () => {
    await verifiedReport([999]);
    await listing(1);
    await takedown(1);
    await syncCdnAccess();
    expect(callsFor(ART)).toEqual(['deny']);
  });

  it('keeps the takedown through the reconciler: not dropped, not lifted by a live image', async () => {
    await image(1, { url: ART });
    await listing(1);
    await takedown(1);
    await syncCdnAccess();
    // The live image row is written again, which re-checks the url.
    await sql`SELECT queue_cdn_access_sync(1, 'Image', NULL)`;
    await syncCdnAccess();
    await sql`DELETE FROM "Image"`;
    await sql`UPDATE "ImageCdnAccess" SET "lastAssertedAt" = now() - interval '25 days'`;
    await reconcileCdnAccess();

    expect(callsFor(ART)).toEqual(['retract', 'deny']);
    expect(await stateOf(ART)).toBe('Retracted');
  });

  it('keeps a shared key denied after the listing and its cosmetic are deleted', async () => {
    await listing(1);
    await takedown(1);
    await image(1, { url: ART, userId: OTHER_OWNER });
    await syncCdnAccess();
    await hardDelete(1);
    // The other owner's image is written again, and the daily pass runs.
    await sql`SELECT queue_cdn_access_sync(1, 'Image', NULL)`;
    await syncCdnAccess();
    await sql`UPDATE "ImageCdnAccess" SET "lastAssertedAt" = now() - interval '25 days'`;
    await reconcileCdnAccess();

    expect(callsFor(ART)).toEqual(['deny', 'deny']);
    expect(await stateOf(ART)).toBe('Denied');
  });

  it('keeps re-asserting art no image uses after the listing is deleted', async () => {
    await listing(1);
    await takedown(1);
    await syncCdnAccess();
    await hardDelete(1);
    await sql`UPDATE "ImageCdnAccess" SET "lastAssertedAt" = now() - interval '25 days'`;
    await reconcileCdnAccess();

    expect(callsFor(ART)).toEqual(['retract', 'deny']);
    expect(await stateOf(ART)).toBe('Retracted');
  });

  it("queues each key's purge the CDN refused as busy, and the retry sends both", async () => {
    issuedTo.set(COVER, OWNER);
    await listing(1);
    await sql`UPDATE "CosmeticShopItem" SET meta = jsonb_build_object('coverUrl', ${COVER}::text)
              WHERE id = 1`;
    await takedown(1);
    const { CloudflarePurgeBusyError } = await import('~/server/cloudflare/client');
    const busy = async () => {
      throw new CloudflarePurgeBusyError([Object.assign(new Error('429'), { statusCode: 429 })]);
    };
    purgeUrlsOrThrow.mockImplementationOnce(busy).mockImplementationOnce(busy);
    await syncCdnAccess();
    const rows = await retryRows();
    expect(rows.map((r) => r.data.url).sort()).toEqual([ART, COVER].sort());
    expect(rows.every((r) => r.entityId < 0)).toBe(true);

    await retryTakedownPersists();
    expect(purged).toHaveLength(2);
    expect(await retryRows()).toEqual([]);
  });

  it('resends a persist for a recorded takedown whose access row is gone', async () => {
    await listing(1);
    await takedown(1);
    await syncCdnAccess();
    // Only the takedown row says the deny stands.
    await sql`DELETE FROM "ImageCdnAccess"`;
    await sql`INSERT INTO "JobQueue" ("entityId", "entityType", type, data)
              VALUES (-1, 'Image', 'ImageCdnPersistRetry',
                      ${JSON.stringify({ url: ART, retract: false, purgeEdge: false })}::jsonb)`;
    await retryTakedownPersists();
    expect(persistsFor(ART)).toHaveLength(2);
  });

  it("keeps a pack's cover re-asserted after the pack is deleted", async () => {
    issuedTo.set(COVER, OWNER);
    await pack(5);
    await takedown(5);
    await syncCdnAccess();
    await sql`DELETE FROM "CosmeticShopItem" WHERE id = 5`;
    await sql`UPDATE "ImageCdnAccess" SET "lastAssertedAt" = now() - interval '25 days'`;
    await reconcileCdnAccess();
    expect(callsFor(COVER)).toEqual(['retract', 'deny']);
    expect(await stateOf(COVER)).toBe('Retracted');
  });

  it('leaves art alone that no takedown recorded', async () => {
    await image(1, { url: ART });
    await listing(1, { takenDown: true });
    await sql`SELECT queue_cdn_access_sync(-1, 'Image',
          ${JSON.stringify({ shopTakedown: true, urls: [ART] })}::jsonb)`;
    await syncCdnAccess();
    expect(callsFor(ART)).toEqual([]);
  });
});

describe('image keys', () => {
  it('skips a url the image server does not serve', async () => {
    await image(1, { url: 'https://example.com/legacy.jpeg' });
    await moderatorBlock(1);
    await syncCdnAccess();
    expect(calls).toEqual([]);
    expect((await queued()).n).toBe(0);
  });

  it('sends a mixed-case uuid key in lowercase', async () => {
    const key = 'abcdef12-3456-4789-8abc-def012345678';
    await image(1, { url: key.toUpperCase() });
    await moderatorBlock(1);
    await syncCdnAccess();
    expect(callsFor(key)).toEqual(['retract']);
  });
});

describe('failures', () => {
  it('retries a failed call and drains once it succeeds', async () => {
    await image(1);
    await scannerBlock(1);
    scripted = [503];
    await syncCdnAccess();
    expect(calls.map(kind)).toEqual(['deny', 'deny']);
    expect((await queued()).n).toBe(0);
  });

  it('keeps the queue row and the old state when every attempt fails, and retries next run', async () => {
    await image(1);
    await scannerBlock(1);
    scripted = [503, 503, 503];
    const first = await syncCdnAccess();
    expect(first.failed).toBe(1);
    expect((await queued()).n).toBe(1);
    expect(await stateOf(u(1))).toBeUndefined();

    await syncCdnAccess();
    expect(calls.map(kind)).toEqual(['deny', 'deny', 'deny', 'deny']);
    expect(await stateOf(u(1))).toBe('Denied');
    expect((await queued()).n).toBe(0);
  });

  it('does not call the image server without the admin secret', async () => {
    setEnv({ IMAGE_CACHER_ADMIN_SECRET: '' });
    await image(1);
    await scannerBlock(1);
    const result = await syncCdnAccess();
    expect(calls).toEqual([]);
    expect(result.failed).toBe(1);
    expect((await queued()).n).toBe(1);
  });

  it('a run that overlaps another on the same url leaves the newer takedown in place', async () => {
    await image(1);
    await scannerBlock(1);
    await syncCdnAccess();
    await sql`UPDATE "Image" SET ingestion = 'Scanned', "blockedFor" = NULL WHERE id = 1`;
    fetchFake.mockImplementationOnce(async (input: string, init?: { method?: string }) => {
      calls.push({ method: init?.method ?? 'GET', path: input.replace(CACHER, '') });
      // A second run starts while this run's lift is in flight, after a fresh takedown.
      await moderatorBlock(1);
      await syncCdnAccess();
      return { ok: true, status: 200 } as Response;
    });
    await syncCdnAccess();
    await syncCdnAccess();
    expect(callsFor(u(1))).toEqual(['deny', 'allow', 'retract']);
    expect(await stateOf(u(1))).toBe('Retracted');
  });

  it("a re-takedown during another run's lift of a retracted url is not lost", async () => {
    await image(1);
    await moderatorBlock(1);
    await syncCdnAccess();
    await sql`UPDATE "Image" SET ingestion = 'Scanned', "blockedFor" = NULL WHERE id = 1`;
    fetchFake.mockImplementationOnce(async (input: string, init?: { method?: string }) => {
      calls.push({ method: init?.method ?? 'GET', path: input.replace(CACHER, '') });
      // The lift is in flight: the image is taken down again and a second run reads it as done.
      await moderatorBlock(1);
      await syncCdnAccess();
      return { ok: true, status: 200 } as Response;
    });
    await syncCdnAccess();
    await syncCdnAccess();
    expect(callsFor(u(1))).toEqual(['retract', 'allow', 'retract']);
    expect(await stateOf(u(1))).toBe('Retracted');
  });

  it('keeps the queue row of a url another run changed after this run read it', async () => {
    await image(1);
    await moderatorBlock(1);
    await syncCdnAccess();
    await sql`SELECT queue_cdn_access_sync(1, 'Image', NULL)`;
    const queryRaw = dbMock.dbWrite.$queryRaw.getMockImplementation();
    dbMock.dbWrite.$queryRaw.mockImplementation((async (...a: unknown[]) => {
      if ((a[0] as readonly string[]).join('').includes('"ImageCdnAccessClaim" k'))
        // Another run finished lifting the url between this run's read and its last look.
        await sql`DELETE FROM "ImageCdnAccess" WHERE url = ${u(1)}`;
      return queryRaw?.(...(a as Parameters<NonNullable<typeof queryRaw>>));
    }) as never);
    await syncCdnAccess();
    expect((await queued()).n).toBe(1);
  });

  it('removes the queue row of a url already in its state', async () => {
    await image(1);
    await moderatorBlock(1);
    await syncCdnAccess();
    await sql`SELECT queue_cdn_access_sync(1, 'Image', NULL)`;
    await syncCdnAccess();
    expect(callsFor(u(1))).toEqual(['retract']);
    expect((await queued()).n).toBe(0);
  });

  it('keeps a row that was queued again while the run was reading it', async () => {
    await image(1);
    await scannerBlock(1);
    fetchFake.mockImplementationOnce(async (input: string, init?: { method?: string }) => {
      calls.push({ method: init?.method ?? 'GET', path: input.replace(CACHER, '') });
      await sql`SELECT queue_cdn_access_sync(1, 'Image', NULL)`;
      return { ok: true, status: 202 } as Response;
    });
    await syncCdnAccess();
    expect((await queued()).n).toBe(1);
  });
});

// The image server answers 429 when its retraction limit is full. Retrying at once adds to the load
// it is shedding, so each path leaves the work for a later run.
describe('image server busy (429)', () => {
  it('the drain makes one call, keeps the queue row, and retracts on a later run', async () => {
    await image(1);
    await moderatorBlock(1);
    scripted = [429];
    const first = await syncCdnAccess();

    expect(callsFor(u(1))).toEqual(['retract']);
    expect(first).toMatchObject({ failed: 1, throttled: true });
    expect(await stateOf(u(1))).toBeUndefined();
    expect((await queued()).n).toBe(1);

    await syncCdnAccess();
    expect(callsFor(u(1))).toEqual(['retract', 'retract']);
    expect(await stateOf(u(1))).toBe('Retracted');
    expect((await queued()).n).toBe(0);
  });

  it('the drain leaves the rest of the run for later after a 429', async () => {
    const ids = Array.from({ length: 12 }, (_, i) => i + 1);
    for (const id of ids) {
      await image(id);
      await moderatorBlock(id);
    }
    scripted = ids.map(() => 429);
    await syncCdnAccess();

    // Fewer calls than urls, and never a second call for one url.
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.length).toBeLessThan(ids.length);
    for (const id of ids) expect(callsFor(u(id)).length).toBeLessThanOrEqual(1);
    expect((await queued()).n).toBe(ids.length);
  });

  it('counts a refused or held-back retraction as not sent, never as sent', async () => {
    const ids = Array.from({ length: 12 }, (_, i) => i + 1);
    for (const id of ids) {
      await image(id);
      await moderatorBlock(id);
    }
    scripted = ids.map(() => 429);

    expect(await syncCdnAccess()).toMatchObject({ retracts: 0 });
    expect(logsOf('info', 'cdn-access-sync-retracts')).toEqual([
      expect.objectContaining({
        retracts: 0,
        payload: { retractsNotSent: ids.length, retractsFailed: 0 },
      }),
    ]);

    scripted = [];
    await syncCdnAccess();
    expect(logsOf('info', 'cdn-access-sync-retracts').at(-1)).toMatchObject({
      retracts: ids.length,
      payload: { retractsNotSent: 0, retractsFailed: 0 },
    });
  });

  it('still reports a run whose only retraction failed', async () => {
    await image(1);
    await moderatorBlock(1);
    scripted = [500, 500, 500];

    expect(await syncCdnAccess()).toMatchObject({ retracts: 0, failed: 1 });
    expect(logsOf('info', 'cdn-access-sync-retracts')).toEqual([
      expect.objectContaining({ retracts: 0, payload: { retractsNotSent: 0, retractsFailed: 1 } }),
    ]);
  });

  // The image server took the retraction; only the CDN purge after it was refused.
  it('counts a retraction whose CDN purge was refused busy as sent', async () => {
    await image(1);
    await moderatorBlock(1);
    const { CloudflarePurgeBusyError } = await import('~/server/cloudflare/client');
    let refused = 0;
    purgeUrlsOrThrow.mockImplementationOnce(async () => {
      refused++;
      throw new CloudflarePurgeBusyError([Object.assign(new Error('429'), { statusCode: 429 })]);
    });

    expect(await syncCdnAccess()).toMatchObject({ retracts: 1, failed: 0 });
    expect(refused).toBe(1);
    expect(logsOf('info', 'cdn-access-sync-retracts')).toEqual([
      expect.objectContaining({ retracts: 1, payload: { retractsNotSent: 0, retractsFailed: 0 } }),
    ]);
    expect(await stateOf(u(1))).toBe('Retracted');
  });

  it('the persist retry keeps a busy row for the next run instead of dropping it', async () => {
    combinedOk.add(GONE);
    await sql`INSERT INTO "JobQueue" ("entityId", "entityType", type, data)
              VALUES (7, 'Image', 'ImageCdnPersistRetry',
                      ${JSON.stringify({ url: GONE, retract: true, purgeEdge: false })}::jsonb)`;
    scripted = [429];

    expect(await retryTakedownPersists()).toMatchObject({ queued: 1, sent: 0, throttled: 1 });
    expect(calls).toHaveLength(1);
    // Backed off, but a 429 is load shedding: it spends none of the row's attempts.
    expect(await retryRows()).toEqual([
      expect.objectContaining({
        data: expect.objectContaining({
          attempts: 0,
          backoffs: 1,
          nextAttemptAt: expect.any(String),
        }),
      }),
    ]);

    await sql`UPDATE "JobQueue" SET data = data - 'nextAttemptAt' WHERE type = 'ImageCdnPersistRetry'`;
    expect(await retryTakedownPersists()).toMatchObject({ queued: 1, sent: 1 });
    expect(calls).toHaveLength(2);
    expect(await retryRows()).toEqual([]);
  });

  it('the persist retry stops the batch after a 429', async () => {
    const urls = Array.from({ length: 12 }, (_, i) => u(200 + i));
    for (const [i, url] of urls.entries()) {
      combinedOk.add(url);
      await sql`INSERT INTO "JobQueue" ("entityId", "entityType", type, data)
                VALUES (${200 + i}, 'Image', 'ImageCdnPersistRetry',
                        ${JSON.stringify({ url, retract: true, purgeEdge: false })}::jsonb)`;
    }
    scripted = urls.map(() => 429);

    const totals = await retryTakedownPersists();
    expect(totals).toMatchObject({
      queued: urls.length,
      sent: 0,
      failed: 0,
      throttled: urls.length,
    });
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.length).toBeLessThan(urls.length);
    expect(await retryRows()).toHaveLength(urls.length);
  });

  it("the drain's denies still go after a 429 holds back its retractions", async () => {
    // Retractions first in the queue, so every deny is planned after the 429s land.
    for (let id = 1; id <= 8; id++) {
      await image(id);
      await moderatorBlock(id);
      await new Promise((r) => setTimeout(r, 2));
    }
    for (let id = 9; id <= 12; id++) {
      await image(id);
      await scannerBlock(id);
      await new Promise((r) => setTimeout(r, 2));
    }
    respond = (c) => (kind(c) === 'retract' ? 429 : undefined);
    await syncCdnAccess();

    for (let id = 9; id <= 12; id++) {
      expect(callsFor(u(id)), `image ${id}`).toEqual(['deny']);
      expect(await stateOf(u(id))).toBe('Denied');
    }
    for (let id = 1; id <= 8; id++) expect(await stateOf(u(id))).toBeUndefined();
    expect(calls.filter((c) => kind(c) === 'retract').length).toBeLessThanOrEqual(5);
    // Only the retractions' rows stay queued.
    expect((await queued()).n).toBe(8);
  });

  it('a retraction that runs out of wait time is left for the next run, not resent', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    try {
      await image(1);
      await moderatorBlock(1);
      respond = (c) =>
        kind(c) === 'retract'
          ? Object.assign(new Error('The operation timed out.'), { name: 'TimeoutError' })
          : undefined;
      const first = await syncCdnAccess();

      expect(callsFor(u(1))).toEqual(['retract']);
      expect(timeout).toHaveBeenCalledWith(70_000);
      expect(first).toMatchObject({ failed: 1 });
      expect(await stateOf(u(1))).toBeUndefined();
      expect((await queued()).n).toBe(1);

      respond = null;
      await syncCdnAccess();
      expect(callsFor(u(1))).toEqual(['retract', 'retract']);
      expect(await stateOf(u(1))).toBe('Retracted');
    } finally {
      timeout.mockRestore();
    }
  });

  it('the reconciler leaves a busy upgrade for the next run, at warn, and stops sending them', async () => {
    const ids = [...Array(10).keys()].map((i) => i + 1);
    for (const id of ids) {
      await image(id);
      await sql`UPDATE "Image" SET "needsReview" = 'csam' WHERE id = ${id}`;
      await moderatorBlock(id);
    }
    await syncCdnAccess();
    for (const id of ids) expect(callsFor(u(id))).toEqual(['deny']);
    await sql`UPDATE "Image" SET "needsReview" = NULL`;
    for (const id of ids) await recordModeratorDelete(id);
    calls.length = 0;

    respond = (c) => (kind(c) === 'retract' ? 429 : undefined);
    const totals = await reconcileCdnAccess();
    expect(totals).toMatchObject({ upgraded: 0, failed: 0, throttled: ids.length });
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.length).toBeLessThanOrEqual(5);
    expect(errorLogs('cdn-access-reconcile')).toEqual([]);
    for (const id of ids) expect(await stateOf(u(id))).toBe('Denied');

    respond = null;
    expect(await reconcileCdnAccess()).toMatchObject({ upgraded: ids.length, throttled: 0 });
    for (const id of ids) expect(await stateOf(u(id))).toBe('Retracted');
  });

  it('a retraction whose url claim was taken while it waited for a slot is not sent', async () => {
    const { callCdnAccess } = await import('~/server/services/cdn-access.service');
    let release!: () => void;
    const held = new Promise<number>((resolve) => (release = () => resolve(202)));
    const holderKeys = [...Array(5).keys()].map((i) => u(90 + i));
    respond = (c) => (holderKeys.some((k) => onUrl(k)(c)) ? held : undefined);
    const holders = holderKeys.map((k) => callCdnAccess(k, 'retract'));

    await image(1);
    await moderatorBlock(1);
    const run = syncCdnAccess();
    // The drain claims the url, then waits for a slot.
    for (let i = 0; i < 200; i++) {
      const { rows } = await sql`SELECT 1 FROM "ImageCdnAccessClaim" WHERE url = ${u(1)}`;
      if (rows.length) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    // A newer run takes the url over (e.g. after the claim lapsed).
    await sql`UPDATE "ImageCdnAccessClaim" SET token = gen_random_uuid() WHERE url = ${u(1)}`;
    release();
    await Promise.all(holders);
    await run;

    expect(callsFor(u(1))).toEqual([]);
    expect(await stateOf(u(1))).toBeUndefined();
    expect((await queued()).n).toBe(1);
  });

  it('a reserved retraction is left alone until its lease runs out, then sent', async () => {
    const { reserveTakedownRetractions, settleTakedownReservations } = await import(
      '~/server/services/cdn-access.service'
    );
    combinedOk.add(u(1));
    combinedOk.add(u(2));
    const reservation = await reserveTakedownRetractions([
      { id: 1, url: u(1) },
      { id: 2, url: u(2) },
      { id: 3, url: 'https://elsewhere.test/x.jpg' },
    ]);
    expect(reservation).toEqual(expect.any(String));
    expect((await retryRows()).map((r) => r.entityId)).toEqual([1, 2]);
    // The run is still deleting: not due.
    expect(await retryTakedownPersists()).toMatchObject({ queued: 0 });

    // Image 1's retraction landed; image 2's run died before it could settle.
    await settleTakedownReservations([1], reservation!);
    await sql`UPDATE "JobQueue" SET data = data - 'nextAttemptAt' WHERE type = 'ImageCdnPersistRetry'`;
    expect(await retryTakedownPersists()).toMatchObject({ queued: 1, sent: 1 });
    expect(calls.map((c) => c.path)).toEqual([
      `/admin/invalidate?imageKey=${u(2)}&retractPublicBlobs=true&persist=true`,
    ]);
    expect(await retryRows()).toEqual([]);
  });

  // A row already queued for the image is the sync's deny persist (with its edge purge) here.
  const queuedDenyPersist = async () => {
    await image(1);
    await moderatorBlock(1);
    scripted = [202, 500, 500, 500];
    await syncCdnAccess();
    expect(await retryRows()).toEqual([
      { entityId: 1, data: { url: u(1), retract: false, purgeEdge: true } },
    ]);
  };

  it('a reservation over a due retry holds it until settled, then hands back what it owed', async () => {
    const { reserveTakedownRetractions, settleTakedownReservations } = await import(
      '~/server/services/cdn-access.service'
    );
    await queuedDenyPersist();
    const reservation = await reserveTakedownRetractions([{ id: 1, url: u(1) }]);

    const [reserved] = await retryRows();
    expect(reserved.data).toMatchObject({ reservation, retract: true, purgeEdge: true });
    expect(new Date(String(reserved.data.nextAttemptAt)).getTime()).toBeGreaterThan(Date.now());
    // Not sent while the delete's own retraction may be in flight.
    expect(await retryTakedownPersists()).toMatchObject({ queued: 0 });

    await settleTakedownReservations([1], reservation!);
    expect(await retryRows()).toEqual([
      { entityId: 1, data: { url: u(1), retract: false, purgeEdge: true } },
    ]);
    const before = calls.length;
    expect(await retryTakedownPersists()).toMatchObject({ queued: 1, sent: 1 });
    expect(calls.slice(before).map(kind)).toEqual(['deny']);
    expect(purged).toHaveLength(1);
  });

  it("a reservation over a dead run's reservation takes it over, and settling removes it", async () => {
    const { reserveTakedownRetractions, settleTakedownReservations } = await import(
      '~/server/services/cdn-access.service'
    );
    await reserveTakedownRetractions([{ id: 1, url: u(1) }]);
    const second = await reserveTakedownRetractions([{ id: 1, url: u(1) }]);
    expect((await retryRows())[0].data).toMatchObject({ reservation: second });
    expect((await retryRows())[0].data.reservedOver).toBeUndefined();

    await settleTakedownReservations([1], second!);
    expect(await retryRows()).toEqual([]);
  });

  it('a deny persist failing on a reserved row keeps its retraction and its lease', async () => {
    const { reserveTakedownRetractions, queueTakedownPersistRetry } = await import(
      '~/server/services/cdn-access.service'
    );
    const reservation = await reserveTakedownRetractions([{ id: 1, url: u(1) }]);
    const lease = (await retryRows())[0].data.nextAttemptAt;
    await queueTakedownPersistRetry({ imageId: 1, url: u(1), retract: false, purgeEdge: true });

    expect((await retryRows())[0].data).toMatchObject({
      retract: true,
      purgeEdge: true,
      reservation,
      nextAttemptAt: lease,
    });
  });

  it("a failure merged into another delete's reservation survives that delete's settle", async () => {
    const { reserveTakedownRetractions, settleTakedownReservations, queueTakedownPersistRetry } =
      await import('~/server/services/cdn-access.service');
    const reservation = await reserveTakedownRetractions([{ id: 1, url: u(1) }]);
    // The sync's deny persist for the same image fails while the delete is still running.
    expect(
      await queueTakedownPersistRetry({ imageId: 1, url: u(1), retract: false, purgeEdge: true })
    ).toBe(true);

    // The delete's retraction landed, so it settles.
    await settleTakedownReservations([1], reservation!);
    expect(await retryRows()).toEqual([
      { entityId: 1, data: { url: u(1), retract: false, purgeEdge: true } },
    ]);
  });

  // Two overlapping runs select the same image. A deletes it and its retraction is refused, but B
  // has reserved the image since; B's delete finds nothing to delete and settles.
  it("a retraction one run still owes survives an overlapping run's settle", async () => {
    const { reserveTakedownRetractions, settleTakedownReservations, queueTakedownPersistRetry } =
      await import('~/server/services/cdn-access.service');
    const a = await reserveTakedownRetractions([{ id: 1, url: u(1) }]);
    const b = await reserveTakedownRetractions([{ id: 1, url: u(1) }]);
    await queueTakedownPersistRetry({
      imageId: 1,
      url: u(1),
      retract: true,
      purgeEdge: false,
      settles: a!,
    });
    await settleTakedownReservations([1], b!);

    const rows = await retryRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].data).toMatchObject({ url: u(1), retract: true });
    expect(rows[0].data.reservation).toBeUndefined();
    // Due now: the next retry run sends it.
    expect(rows[0].data.nextAttemptAt).toBeUndefined();
  });

  it('reports a takedown whose retry could not be written', async () => {
    scripted = [503];
    dbMock.dbWrite.$executeRaw.mockImplementationOnce((async () => {
      throw new Error('insert failed');
    }) as never);
    expect(await persistDeletedTakedowns([{ id: 1, url: u(1) }])).toMatchObject({
      queued: 1,
      unqueued: [1],
    });
    expect(await retryRows()).toEqual([]);
    calls.length = 0;
  });

  it('a new reservation clears the mark of a retention delete', async () => {
    const { reserveTakedownRetractions } = await import('~/server/services/cdn-access.service');
    await sql`INSERT INTO "JobQueue" ("entityId", "entityType", type, data)
              VALUES (1, 'Image', 'ImageCdnPersistRetry', ${JSON.stringify({
                url: u(1),
                retract: true,
                purgeEdge: false,
                retention: true,
              })}::jsonb)`;
    await reserveTakedownRetractions([{ id: 1, url: u(1) }]);
    expect((await retryRows())[0].data.retention).toBeUndefined();
  });

  it('a new reservation revives a retry that had run out of attempts, and says so once', async () => {
    const { reserveTakedownRetractions } = await import('~/server/services/cdn-access.service');
    await sql`INSERT INTO "JobQueue" ("entityId", "entityType", type, data)
              VALUES (1, 'Image', 'ImageCdnPersistRetry',
                      ${JSON.stringify({
                        url: u(1),
                        retract: true,
                        purgeEdge: false,
                        attempts: 24,
                        gaveUpAt: '2026-10-01T00:00:00Z',
                      })}::jsonb)`;
    await reserveTakedownRetractions([{ id: 1, url: u(1) }]);

    const [row] = await retryRows();
    expect(row.data.gaveUpAt).toBeUndefined();
    expect(row.data.attempts).toBeUndefined();
    expect(logsOf('info', 'takedown-persist-retry-revived')).toEqual([
      expect.objectContaining({ imageIds: [1] }),
    ]);
  });

  it('never resends a retraction for an image that is still there (a hold kept it)', async () => {
    await image(1);
    await moderatorBlock(1);
    await syncCdnAccess();
    expect(await stateOf(u(1))).toBe('Retracted');
    // A retraction retry left for the image, as by a reservation the delete never settled.
    await sql`INSERT INTO "JobQueue" ("entityId", "entityType", type, data)
              VALUES (1, 'Image', 'ImageCdnPersistRetry',
                      ${JSON.stringify({ url: u(1), retract: true, purgeEdge: false })}::jsonb)`;
    const before = calls.length;

    await retryTakedownPersists();
    const sent = calls.slice(before);
    expect(sent).toHaveLength(1);
    expect(kind(sent[0])).toBe('deny');
    expect(await retryRows()).toEqual([]);
  });

  it('a hard-deleted takedown whose retraction was busy is queued for the retry, not persisted', async () => {
    expect(
      await persistDeletedTakedowns([
        { id: 1, url: u(1), retraction: 'busy' },
        { id: 2, url: u(2), retraction: 'unconfirmed' },
        { id: 3, url: u(3), retraction: 'confirmed' },
      ])
    ).toMatchObject({ sent: 1, queued: 2, retractionPending: 2 });
    expect(calls.map((c) => c.path)).toEqual([`/admin/invalidate?imageKey=${u(3)}&persist=true`]);
    expect(await retryRows()).toEqual([
      { entityId: 1, data: { url: u(1), retract: true, purgeEdge: false } },
      { entityId: 2, data: { url: u(2), retract: true, purgeEdge: false } },
    ]);
    calls.length = 0;
  });
});

describe('reconciler', () => {
  it('re-asserts an old deny, leaves a fresh one, and forgets a url with no rows left', async () => {
    await image(1);
    await image(2);
    await scannerBlock(1);
    await scannerBlock(2);
    await syncCdnAccess();
    calls.length = 0;
    await sql`UPDATE "ImageCdnAccess" SET "lastAssertedAt" = now() - interval '25 days' WHERE url = ${u(
      1
    )}`;
    await sql`INSERT INTO "ImageCdnAccess" (url, state) VALUES (${DELETED}, 'Retracted')`;

    await reconcileCdnAccess();
    expect(callsFor(u(1))).toEqual(['deny']);
    expect(callsFor(u(2))).toEqual([]);
    expect(callsFor(DELETED)).toEqual([]);
    expect(await stateOf(DELETED)).toBeUndefined();
  });

  it('caps re-asserts per run and picks up the rest on the next one', async () => {
    for (const id of [1, 2, 3]) {
      await image(id);
      await scannerBlock(id);
    }
    await syncCdnAccess();
    calls.length = 0;
    await sql`UPDATE "ImageCdnAccess" SET "lastAssertedAt" = now() - interval '25 days'`;

    await reconcileCdnAccess({ reassertCap: 2 });
    expect(calls.map(kind)).toEqual(['deny', 'deny']);
    await reconcileCdnAccess({ reassertCap: 2 });
    expect(calls.map(kind)).toEqual(['deny', 'deny', 'deny']);
  });

  it('keeps a url a moderator delete was recorded for while it was deciding to forget it', async () => {
    await sql`INSERT INTO "ImageCdnAccess" (url, state) VALUES (${GONE}, 'Denied')`;
    const executeRaw = dbMock.dbWrite.$executeRaw.getMockImplementation();
    dbMock.dbWrite.$executeRaw.mockImplementation((async (...a: unknown[]) => {
      if ((a[0] as readonly string[]).join('').includes('DELETE FROM "ImageCdnAccess" a'))
        // A drain records the delete after this run read the url as having nothing left.
        await sql`INSERT INTO "ImageCdnModeratorDelete" ("imageId", url, "userId", "csamReview")
                  VALUES (1, ${GONE}, ${OWNER}, false)`;
      return executeRaw?.(...(a as Parameters<NonNullable<typeof executeRaw>>));
    }) as never);
    await reconcileCdnAccess();
    expect(await stateOf(GONE)).toBe('Denied');
  });

  it('re-asserts a retracted url with a deny, not another retraction', async () => {
    await image(1);
    await moderatorBlock(1);
    await syncCdnAccess();
    await sql`UPDATE "ImageCdnAccess" SET "lastAssertedAt" = now() - interval '25 days'`;
    await reconcileCdnAccess();
    expect(callsFor(u(1))).toEqual(['retract', 'deny']);
    expect(await stateOf(u(1))).toBe('Retracted');
  });
});

describe('scope of what it calls', () => {
  it('calls only the image server deny and invalidate endpoints, and never object storage', async () => {
    await publishedPost(5);
    await image(1);
    await image(2, { postId: 5 });
    await image(3);
    await moderatorBlock(1);
    await modelCascade(5, MOD, 'UnpublishedViolation');
    await scannerBlock(3);
    await sql`SELECT queue_cdn_access_sync(9, 'Image', ${JSON.stringify({
      url: GONE,
      userId: OWNER,
      moderatorDelete: true,
    })}::jsonb)`;
    await syncCdnAccess();
    await sql`UPDATE "Image" SET ingestion = 'Scanned', "blockedFor" = NULL WHERE id = 3`;
    await syncCdnAccess();
    await sql`UPDATE "ImageCdnAccess" SET "lastAssertedAt" = now() - interval '25 days'`;
    await reconcileCdnAccess();

    // Control: the scenario exercised every call kind, so the check below saw real traffic.
    expect(new Set(calls.map(kind))).toEqual(new Set(['retract', 'deny', 'allow']));
    expect(calls.some(isPersist)).toBe(true);
    // A takedown's persist is its own invalidate, after the retraction rather than on it.
    for (const c of calls)
      expect(c.path).toMatch(
        /^\/admin\/(invalidate|deny)\?imageKey=[^&]+(&retractPublicBlobs=true|&persist=true)?$/
      );
    expect(s3Send).not.toHaveBeenCalled();
  });
});

describe('image server requests', () => {
  const listen = (handler: Parameters<typeof createServer>[1]) =>
    new Promise<Server>((resolve) => {
      const server = createServer(handler);
      server.listen(0, '127.0.0.1', () => resolve(server));
    });
  const origin = (server: Server) => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const close = (server: Server) => new Promise((resolve) => server.close(resolve));

  it('sends the admin secret and never follows a redirect', async () => {
    const elsewhere: string[] = [];
    const target = await listen((req, res) => {
      elsewhere.push(String(req.headers['x-admin-secret']));
      res.writeHead(200).end();
    });
    const secrets: (string | undefined)[] = [];
    const cacher = await listen((req, res) => {
      secrets.push(req.headers['x-admin-secret'] as string | undefined);
      res.writeHead(307, { Location: `${origin(target)}${req.url}` }).end();
    });
    try {
      vi.stubGlobal('fetch', realFetch);
      setEnv({ IMAGE_CACHER_URL: origin(cacher) });
      await image(1);
      await scannerBlock(1);
      const result = await syncCdnAccess();
      expect(secrets).toEqual(['secret', 'secret', 'secret']);
      expect(elsewhere).toEqual([]);
      expect(result.failed).toBe(1);
      expect((await queued()).n).toBe(1);
    } finally {
      await Promise.all([close(cacher), close(target)]);
    }
  });
});

describe('flag', () => {
  it('does nothing while the flag is off', async () => {
    isFlipt.mockResolvedValueOnce(false);
    await image(1);
    await moderatorBlock(1);
    await cdnAccessSync.run({}).result;
    expect(calls).toEqual([]);
    expect((await queued()).n).toBe(1);
  });
});

describe('takedown persist', () => {
  const persistedBeforePurge = () =>
    Math.max(...fetchFake.mock.invocationCallOrder) <
    Math.min(...purgeUrlsOrThrow.mock.invocationCallOrder);

  it('a moderator block persists after the retraction, then purges the CDN', async () => {
    await image(1);
    await sql`UPDATE "Image" SET name = 'cat.png' WHERE id = 1`;
    await moderatorBlock(1);
    await syncCdnAccess();

    expect(callsFor(u(1))).toEqual(['retract']);
    expect(persistsFor(u(1)).map((c) => c.path)).toEqual([
      `/admin/invalidate?imageKey=${u(1)}&persist=true`,
    ]);
    expect(purged).toHaveLength(1);
    // Every name it is served under: its key first, then its id, then its own name.
    expect(purged[0][0]).toBe(`${u(1)}/original=true/${u(1)}.jpeg`);
    expect(purged[0]).toEqual(
      expect.arrayContaining([
        `${u(1)}/original=true/1.jpeg`,
        `${u(1)}/anim=false,original=true/cat.jpeg`,
        `${u(1)}/width=450,optimized=true/cat.jpeg`,
      ])
    );
    expect(purged[0]).toHaveLength(102);
    expect(persistedBeforePurge()).toBe(true);
    expect(await retryRows()).toEqual([]);
  });

  it('a moderator bulk removal persists', async () => {
    await image(1);
    await sql`UPDATE "Image" SET ingestion = 'Blocked', "blockedFor" = 'moderated' WHERE id = 1`;
    await sql`INSERT INTO "ModActivity" ("userId", activity, "entityType", "entityId")
              VALUES (${MOD}, 'bulkRemove', 'image', 1)`;
    await syncCdnAccess();
    expect(persistsFor(u(1))).toHaveLength(1);
  });

  it('a moderator violation unpublish persists every image on the post', async () => {
    await publishedPost(5);
    await image(1, { postId: 5 });
    await image(2, { postId: 5 });
    await modelCascade(5, MOD, 'UnpublishedViolation');
    await syncCdnAccess();
    expect(persistsFor(u(1))).toHaveLength(1);
    expect(persistsFor(u(2))).toHaveLength(1);
  });

  it('a moderator-app delete persists and purges under the key name', async () => {
    await sql`SELECT queue_cdn_access_sync(9, 'Image', ${JSON.stringify({
      url: DELETED,
      userId: OWNER,
      csamReview: false,
      moderatorDelete: true,
    })}::jsonb)`;
    await syncCdnAccess();
    expect(callsFor(DELETED)).toEqual(['retract']);
    expect(persistsFor(DELETED)).toHaveLength(1);
    expect(purged).toHaveLength(1);
    expect(purged[0]).toEqual(
      expect.arrayContaining([
        `${DELETED}/original=true/${DELETED}.jpeg`,
        `${DELETED}/original=true/9.jpeg`,
      ])
    );
    expect(purged[0]).toHaveLength(68);
  });

  it('a released CSAM hold persists once a moderator delete upgrades it to a retraction', async () => {
    await image(1);
    await image(2);
    await sql`UPDATE "Image" SET "needsReview" = 'csam' WHERE id IN (1, 2)`;
    await moderatorBlock(1);
    await moderatorBlock(2);
    await syncCdnAccess();
    expect(callsFor(u(1))).toEqual(['deny']);
    expect(persistsFor(u(1))).toEqual([]);

    // Released on the drain path: the next write queues a re-check, which leaves the deny alone.
    await sql`UPDATE "Image" SET "needsReview" = NULL WHERE id = 1`;
    await sql`INSERT INTO "ModActivity" ("userId", activity, "entityType", "entityId")
              VALUES (${MOD}, 'review', 'image', 1)`;
    await syncCdnAccess();
    expect(callsFor(u(1))).toEqual(['deny']);
    await recordModeratorDelete(1);
    await sql`INSERT INTO "ModActivity" ("userId", activity, "entityType", "entityId")
              VALUES (${MOD}, 'review', 'image', 1)`;
    await syncCdnAccess();
    expect(callsFor(u(1))).toEqual(['deny', 'retract']);
    expect(persistsFor(u(1))).toHaveLength(1);

    // Released with no write: the reconciler upgrades it once a moderator delete is recorded.
    await sql`UPDATE "Image" SET "needsReview" = NULL WHERE id = 2`;
    await sql`DELETE FROM "JobQueue" WHERE type = 'CdnAccessSync'`;
    await recordModeratorDelete(2);
    await reconcileCdnAccess();
    expect(callsFor(u(2))).toEqual(['deny', 'retract']);
    expect(persistsFor(u(2))).toHaveLength(1);
  });

  it('nothing but a retraction persists', async () => {
    await publishedPost(5);
    await image(1);
    await image(2);
    await image(3);
    await image(4, { postId: 5 });
    await image(6);
    await scannerBlock(1);
    await reportCsamBlock(2);
    await sql`UPDATE "Image" SET "needsReview" = 'csam' WHERE id = 3`;
    await moderatorBlock(3);
    await modelCascade(5, OTHER_OWNER, 'Published');
    // Control: a takedown in the same runs does persist, so the empty results below are not
    // a persist that never runs at all.
    await moderatorBlock(6);
    await syncCdnAccess();
    await sql`UPDATE "Image" SET ingestion = 'Scanned', "blockedFor" = NULL WHERE id = 1`;
    await syncCdnAccess();
    await sql`UPDATE "ImageCdnAccess" SET "lastAssertedAt" = now() - interval '25 days'`;
    await reconcileCdnAccess();

    expect(callsFor(u(1))).toEqual(['deny', 'allow']);
    expect(callsFor(u(2))).toEqual(['deny', 'deny']);
    expect(callsFor(u(3))).toEqual(['deny', 'deny']);
    expect(callsFor(u(4))).toEqual(['deny', 'deny']);
    for (const id of [1, 2, 3, 4]) expect(persistsFor(u(id)), `image ${id}`).toEqual([]);
    expect(persistsFor(u(6))).toHaveLength(1);
    expect(purged).toHaveLength(1);
  });

  it('a failed persist leaves the takedown standing and queues one retry', async () => {
    await image(1);
    await moderatorBlock(1);
    scripted = [202, 500, 500, 500];
    await syncCdnAccess();

    expect(callsFor(u(1))).toEqual(['retract']);
    expect(persistsFor(u(1))).toHaveLength(3);
    expect(await stateOf(u(1))).toBe('Retracted');
    expect((await queued()).n).toBe(0);
    expect(purged).toEqual([]);
    expect(logsOf('warning', 'takedown-persist-failed')).toEqual([
      expect.objectContaining({ imageIds: [1], imageKey: u(1) }),
    ]);
    expect(await retryRows()).toEqual([
      { entityId: 1, data: { url: u(1), retract: false, purgeEdge: true } },
    ]);

    expect(await retryTakedownPersists()).toMatchObject({ queued: 1, sent: 1 });
    expect(persistsFor(u(1))).toHaveLength(4);
    expect(callsFor(u(1))).toEqual(['retract']);
    expect(purged).toHaveLength(1);
    expect(await retryRows()).toEqual([]);
  });

  it('a failed retry backs off, and is kept for a human once its attempts run out', async () => {
    await image(1);
    await moderatorBlock(1);
    scripted = [202, 500, 500, 500];
    await syncCdnAccess();
    expect(await retryRows()).toHaveLength(1);
    const dueIn = async () =>
      new Date(String((await retryRows())[0].data.nextAttemptAt)).getTime() - Date.now();
    const makeDue = () =>
      sql`UPDATE "JobQueue" SET data = data || jsonb_build_object('nextAttemptAt', (now() - interval '1 second')::text)
          WHERE type = 'ImageCdnPersistRetry'`;

    scripted = [500, 500, 500];
    expect(await retryTakedownPersists()).toMatchObject({ queued: 1, failed: 1 });
    expect(await retryRows()).toEqual([
      expect.objectContaining({ data: expect.objectContaining({ attempts: 1 }) }),
    ]);
    expect(await dueIn()).toBeGreaterThan(50_000);
    expect(await dueIn()).toBeLessThanOrEqual(60_000);
    expect(logsOf('warning', 'takedown-persist-retry-failed')).toHaveLength(1);
    // Not due yet: the next run leaves it alone.
    expect(await retryTakedownPersists()).toMatchObject({ queued: 0 });

    await makeDue();
    scripted = [500, 500, 500];
    await retryTakedownPersists();
    expect((await retryRows())[0].data).toMatchObject({ attempts: 2 });
    expect(await dueIn()).toBeGreaterThan(4 * 60_000);

    await sql`UPDATE "JobQueue" SET data = data || '{"attempts": 23}'::jsonb
              WHERE type = 'ImageCdnPersistRetry'`;
    await makeDue();
    scripted = [500, 500, 500];
    expect(await retryTakedownPersists()).toMatchObject({ gaveUp: 1 });
    const [kept] = await retryRows();
    expect(kept.data).toMatchObject({ attempts: 24, gaveUpAt: expect.any(String) });
    expect(errorLogs('takedown-persist-retry-exhausted')).toEqual([
      expect.objectContaining({ imageId: 1, imageKey: u(1) }),
    ]);
    expect(await retryTakedownPersists()).toMatchObject({ queued: 0 });
    expect(await stateOf(u(1))).toBe('Retracted');
  });

  it('a deny-only retry is not stuck behind 100 retractions the image server is refusing', async () => {
    await image(1);
    await moderatorBlock(1);
    scripted = [202, 500, 500, 500];
    await syncCdnAccess();
    expect(await retryRows()).toHaveLength(1);
    const stuck = Array.from({ length: 101 }, (_, i) => u(300 + i));
    for (const url of stuck) combinedOk.add(url);
    await sql`INSERT INTO "JobQueue" ("entityId", "entityType", type, data, "createdAt")
              SELECT 300 + i, 'Image', 'ImageCdnPersistRetry',
                     jsonb_build_object('url', u, 'retract', true, 'purgeEdge', false),
                     now() - interval '1 hour'
              FROM unnest(${stuck}::text[]) WITH ORDINALITY AS t(u, i)`;
    respond = (c) => (kind(c) === 'retract' ? 429 : undefined);

    await retryTakedownPersists();
    expect(persistsFor(u(1)).filter((c) => kind(c) === 'deny')).toHaveLength(4);
    expect(await retryRows()).toHaveLength(101);
  });

  it('a failed CDN purge queues the retry, which purges', async () => {
    await image(1);
    await moderatorBlock(1);
    purgeFails = 1;
    await syncCdnAccess();
    expect(persistsFor(u(1))).toHaveLength(1);
    expect(await stateOf(u(1))).toBe('Retracted');
    expect(await retryRows()).toHaveLength(1);

    await retryTakedownPersists();
    expect(purged).toHaveLength(1);
    expect(await retryRows()).toEqual([]);
  });

  it('a retry for a url restored since is dropped without persisting it', async () => {
    await image(1);
    await moderatorBlock(1);
    scripted = [202, 500, 500, 500];
    await syncCdnAccess();
    await acceptImage(1);
    await syncCdnAccess();
    expect(callsFor(u(1))).toEqual(['retract', 'allow']);

    const before = calls.length;
    expect(await retryTakedownPersists()).toMatchObject({ queued: 1, skipped: 1 });
    expect(calls.slice(before)).toEqual([]);
    expect(await retryRows()).toEqual([]);
  });

  it('a retry for a deleted takedown resends the retraction it carried', async () => {
    combinedOk.add(GONE);
    await sql`INSERT INTO "JobQueue" ("entityId", "entityType", type, data)
              VALUES (7, 'Image', 'ImageCdnPersistRetry',
                      ${JSON.stringify({ url: GONE, retract: true, purgeEdge: false })}::jsonb)`;
    await retryTakedownPersists();
    expect(calls.map((c) => c.path)).toEqual([
      `/admin/invalidate?imageKey=${GONE}&retractPublicBlobs=true&persist=true`,
    ]);
    expect(purged).toEqual([]);
  });

  it('works before the retry label exists: nothing throws, the miss is logged', async () => {
    const bare = await PGlite.create();
    try {
      await bare.exec(`
        CREATE TYPE "EntityType" AS ENUM ('Image', 'Post');
        CREATE TYPE "JobQueueType" AS ENUM ('BlockedImageDelete');
        CREATE TABLE "JobQueue" (
          type "JobQueueType" NOT NULL, "entityType" "EntityType" NOT NULL, "entityId" int NOT NULL,
          "createdAt" timestamp(3) NOT NULL DEFAULT now(), data jsonb,
          PRIMARY KEY ("entityType", "entityId", type)
        );
        CREATE TABLE "Image" (id int PRIMARY KEY, url text, name text, type text);
        CREATE TABLE "ImageCdnModeratorDelete" ("imageId" int, url text);
      `);
      const run = (strings: TemplateStringsArray, ...values: unknown[]) => {
        const q = Prisma.sql(strings, ...(values as never[]));
        return bare.query(q.text, q.values as unknown[]);
      };
      dbMock.dbWrite.$queryRaw.mockImplementation(
        (async (...a: Parameters<typeof run>) => (await run(...a)).rows) as never
      );
      dbMock.dbWrite.$executeRaw.mockImplementation(
        (async (...a: Parameters<typeof run>) => (await run(...a)).affectedRows ?? 0) as never
      );

      scripted = [500, 500, 500];
      await expect(
        sendTakedownPersistOrRetry(u(1), { retract: false, purgeEdge: true }, { imageId: 1 })
      ).resolves.toBeUndefined();
      expect(errorLogs('takedown-persist-retry-not-queued')).toHaveLength(1);
      await expect(retryTakedownPersists()).resolves.toMatchObject({ queued: 0 });
    } finally {
      await bare.close();
      // Persists for a url this database never retracted; the file-wide check reads the main one.
      calls.length = 0;
    }
  });
});

describe('takedown persist retry scope', () => {
  it('drops a sync retry for a url restored and then deleted by its owner', async () => {
    await image(1);
    await moderatorBlock(1);
    scripted = [202, 500, 500, 500];
    await syncCdnAccess();
    await acceptImage(1);
    await syncCdnAccess();
    // The owner deletes it; the url has no image row left, but this was never a hard delete.
    await sql`DELETE FROM "Image" WHERE id = 1`;
    expect(await retryRows()).toHaveLength(1);

    const before = calls.length;
    expect(await retryTakedownPersists()).toMatchObject({ queued: 1, skipped: 1 });
    expect(calls.slice(before)).toEqual([]);
    expect(purged).toEqual([]);
  });
});

describe('persist after a takedown hard delete', () => {
  it('sends one persist per deleted url and queues nothing', async () => {
    expect(
      await persistDeletedTakedowns([
        { id: 1, url: u(1) },
        { id: 2, url: u(2) },
      ])
    ).toEqual({
      sent: 2,
      queued: 0,
      skipped: 0,
      notAttempted: 0,
      retractionPending: 0,
      unqueued: [],
    });
    expect(calls.map((c) => c.path)).toEqual([
      `/admin/invalidate?imageKey=${u(1)}&persist=true`,
      `/admin/invalidate?imageKey=${u(2)}&persist=true`,
    ]);
    expect(await retryRows()).toEqual([]);
    // Not retracted in this run: the retraction went out with the storage delete.
    calls.length = 0;
  });

  it('leaves a url another image still uses alone', async () => {
    await image(5, { url: SHARED });
    expect(await persistDeletedTakedowns([{ id: 1, url: SHARED }])).toMatchObject({ skipped: 1 });
    expect(calls).toEqual([]);
  });

  it('tries once, then queues a retry that resends the retraction', async () => {
    scripted = [503];
    expect(await persistDeletedTakedowns([{ id: 1, url: u(1) }])).toMatchObject({
      sent: 0,
      queued: 1,
    });
    expect(calls).toHaveLength(1);
    expect(logsOf('warning', 'takedown-persist-failed')).toEqual([
      expect.objectContaining({ imageIds: [1], imageKey: u(1) }),
    ]);
    expect(errorLogs('takedown-persist-budget-spent')).toEqual([]);
    expect(await retryRows()).toEqual([
      { entityId: 1, data: { url: u(1), retract: true, purgeEdge: false } },
    ]);
    calls.length = 0;
  });

  it('sends nothing past its time budget, and queues the rest', async () => {
    const rows = Array.from({ length: 30 }, (_, i) => ({ id: i + 1, url: u(i + 1) }));
    const started = Date.now();
    expect(await persistDeletedTakedowns(rows, { budgetMs: 0 })).toEqual({
      sent: 0,
      queued: 30,
      skipped: 0,
      notAttempted: 30,
      retractionPending: 0,
      unqueued: [],
    });
    expect(calls).toEqual([]);
    // One error for the run, the rows at warn.
    expect(errorLogs('takedown-persist-budget-spent')).toEqual([
      expect.objectContaining({ notAttempted: 30 }),
    ]);
    expect(errorLogs('takedown-persist-failed')).toEqual([]);
    expect(logsOf('warning', 'takedown-persist-failed')).toHaveLength(30);
    expect(await retryRows()).toHaveLength(30);
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

describe('the persist retry, as the job runs it', () => {
  const queueRetry = (id: number, url: string) =>
    sql`INSERT INTO "JobQueue" ("entityId", "entityType", type, data)
        VALUES (${id}, 'Image', 'ImageCdnPersistRetry',
                ${JSON.stringify({ url, retract: false, purgeEdge: true })}::jsonb)`;

  it('cdn-access-sync sends and drains a queued retry', async () => {
    await image(1);
    await moderatorBlock(1);
    await syncCdnAccess();
    expect(persistsFor(u(1))).toHaveLength(1);
    await queueRetry(1, u(1));

    await cdnAccessSync.run({}).result;
    expect(persistsFor(u(1))).toHaveLength(2);
    expect(purged).toHaveLength(2);
    expect(await retryRows()).toEqual([]);
  });

  it('leaves a row whose url another run holds, and counts it busy', async () => {
    await image(1);
    await moderatorBlock(1);
    await syncCdnAccess();
    await queueRetry(1, u(1));
    await sql`INSERT INTO "ImageCdnAccessClaim" (url, token, "claimedUntil")
              VALUES (${u(1)}, gen_random_uuid(), now() + interval '5 minutes')`;
    const before = calls.length;

    const totals = await retryTakedownPersists();
    expect(totals).toEqual({
      queued: 1,
      sent: 0,
      skipped: 0,
      failed: 0,
      busy: 1,
      throttled: 0,
      gaveUp: 0,
    });
    expect(Object.values(totals).every((n) => Number.isInteger(n))).toBe(true);
    expect(calls.slice(before)).toEqual([]);
    expect(await retryRows()).toHaveLength(1);
  });
});

describe('retractions per run', () => {
  const stateCalls = () => calls.filter((c) => !isPersist(c)).map(kind);
  const count = (call: string) => stateCalls().filter((c) => c === call).length;
  const blockAll = async (ids: number[]) => {
    for (const id of ids) {
      await image(id);
      await moderatorBlock(id);
    }
  };

  it('retracts at most the cap per run, denies the rest, and retracts them on later runs', async () => {
    const ids = Array.from({ length: 40 }, (_, i) => i + 1);
    await blockAll(ids);

    await syncCdnAccess();
    expect(count('retract')).toBe(15);
    expect(count('deny')).toBe(25);
    expect(purged).toHaveLength(15);
    const states = await Promise.all(ids.map((id) => stateOf(u(id))));
    expect(states.filter((s) => s === 'Retracted')).toHaveLength(15);
    expect(states.filter((s) => s === 'Denied')).toHaveLength(25);
    expect((await queued()).n).toBe(25);

    calls.length = 0;
    await syncCdnAccess();
    // Already denied: the rest wait for a later run without another deny.
    expect(stateCalls()).toEqual(Array(15).fill('retract'));
    expect((await queued()).n).toBe(10);

    calls.length = 0;
    await syncCdnAccess();
    expect(stateCalls()).toEqual(Array(10).fill('retract'));
    expect((await queued()).n).toBe(0);
    for (const id of ids) expect(await stateOf(u(id))).toBe('Retracted');
    expect(purged).toHaveLength(40);
  });

  it('reads the cap from the environment', async () => {
    setEnv({ CDN_ACCESS_SYNC_MAX_RETRACTS_PER_RUN: 3 });
    await blockAll([1, 2, 3, 4, 5]);

    expect(await syncCdnAccess()).toMatchObject({ retracts: 3, deferred: 2 });
    expect(count('retract')).toBe(3);
    expect(count('deny')).toBe(2);
    expect(logsOf('info', 'cdn-access-sync-retracts')).toEqual([
      expect.objectContaining({ retracts: 3, deferred: 2, maxRetracts: 3 }),
    ]);

    calls.length = 0;
    await syncCdnAccess();
    expect(stateCalls()).toEqual(['retract', 'retract']);
    expect((await queued()).n).toBe(0);
  });

  it('moves rows waiting on the cap behind newer work', async () => {
    setEnv({ CDN_ACCESS_SYNC_MAX_RETRACTS_PER_RUN: 2 });
    await blockAll([1, 2, 3, 4, 5, 6]);
    await image(7);
    await scannerBlock(7);
    await sql`UPDATE "JobQueue" SET "createdAt" = now() - interval '1 minute' * (100 - "entityId")
              WHERE type = 'CdnAccessSync'`;

    await syncCdnAccess({ limit: 4 });
    expect(callsFor(u(7))).toEqual([]);
    await syncCdnAccess({ limit: 4 });
    expect(callsFor(u(7))).toEqual(['deny']);
  });

  describe('with a long queue of deletions', () => {
    const BULK = 3000;
    const url = (n: number) => u(10_000 + n);
    const queueDeletions = async (
      from: number,
      count: number,
      userId: number,
      mark: object = {}
    ) => {
      await sql`SELECT count(queue_cdn_access_sync(${10_000}::int + n, 'Image', jsonb_build_object(
            'url', '00000000-0000-4000-8000-' || lpad((${10_000}::int + n)::text, 12, '0'),
            'userId', ${userId}::int, 'moderatorDelete', true, 'csamReview', false)
            || ${JSON.stringify(mark)}::jsonb))
          FROM generate_series(${from}::int, ${from + count - 1}::int) n`;
      if (mark === RETENTION) await markRetention(10_000 + from, count);
    };
    const RETENTION = {};
    const age = (minutes: number) =>
      sql`UPDATE "JobQueue" SET "createdAt" = now() - interval '1 minute' * ${minutes}::int
          WHERE type = 'CdnAccessSync'`;
    const retracted = () => calls.filter((c) => kind(c) === 'retract').length;

    it("retracts a moderator's takedown on the next run", async () => {
      await queueDeletions(1, BULK, OWNER);
      await age(600);
      await syncCdnAccess();
      await image(1, { userId: OTHER_OWNER });
      await moderatorBlock(1);

      await syncCdnAccess();
      expect(callsFor(u(1))).toEqual(['retract']);
      // Two runs at the default cap of 15.
      expect(retracted()).toBe(30);
    });

    it("retracts a moderator's deletion on the next run, ahead of every owner's retention deletes", async () => {
      for (let owner = 0; owner < 30; owner++)
        await queueDeletions(1 + owner * 100, 100, 5000 + owner, RETENTION);
      await age(600);
      await syncCdnAccess();
      await queueDeletions(BULK + 1, 1, OTHER_OWNER);

      await syncCdnAccess();
      expect(callsFor(url(BULK + 1))).toEqual(['retract']);
      expect(retracted()).toBe(30);
    });

    it.each([[true], ['true'], [1], [null], [{}]])(
      'reads the mark %j as no mark, so the deletion goes first',
      async (retention) => {
        setEnv({ CDN_ACCESS_SYNC_MAX_RETRACTS_PER_RUN: 1 });
        await queueDeletions(1, 20, OWNER, RETENTION);
        await age(600);
        await queueDeletions(21, 1, OTHER_OWNER, { retention });
        await syncCdnAccess();
        expect(callsFor(url(21))).toEqual(['retract']);
      }
    );

    it("drops the mark once a moderator's removal of the same image is recorded", async () => {
      setEnv({ CDN_ACCESS_SYNC_MAX_RETRACTS_PER_RUN: 1 });
      await queueDeletions(1, 20, OWNER, RETENTION);
      // This database's clock ticks in milliseconds, so the next write needs a later one.
      await sql`SELECT pg_sleep(0.005)`;
      await sql`INSERT INTO "ModActivity" ("userId", activity, "entityType", "entityId")
                VALUES (${MOD}, 'bulkRemove', 'image', 10020)`;
      await syncCdnAccess();
      expect(callsFor(url(20))).toEqual(['retract']);
    });

    it('sends takedowns that wait on the cap ahead of new retention deletes', async () => {
      for (let id = 1; id <= 40; id++) {
        await image(id);
        await moderatorBlock(id);
      }
      await syncCdnAccess();
      await queueDeletions(1, 3, OTHER_OWNER, RETENTION);
      calls.length = 0;
      await syncCdnAccess();
      const sent = calls.filter((c) => kind(c) === 'retract').map((c) => c.path);
      const firstRetention = sent.findIndex((p) => [1, 2, 3].some((n) => p.includes(url(n))));
      expect(sent).toHaveLength(15);
      // 12 takedowns are called before it, at most 8 at a time.
      expect(firstRetention).toBeGreaterThanOrEqual(5);
    });

    it('reaches a retention delete behind a full batch of older deletions', async () => {
      await queueDeletions(1, 600, OWNER);
      // An owner each, so none of them yields its turn.
      await sql`UPDATE "JobQueue" SET data = data || jsonb_build_object('userId', "entityId")`;
      await age(600);
      await queueDeletions(601, 1, OTHER_OWNER, RETENTION);
      await syncCdnAccess();
      expect(callsFor(url(601))).toEqual(['retract']);
    });

    it('retracts a takedown that already waits on the cap ahead of them', async () => {
      setEnv({ CDN_ACCESS_SYNC_MAX_RETRACTS_PER_RUN: 1 });
      await image(1);
      await image(2);
      await moderatorBlock(1);
      await moderatorBlock(2);
      await syncCdnAccess();
      expect(await stateOf(u(2))).toBe('Denied');
      await queueDeletions(1, BULK, OTHER_OWNER);
      await sql`UPDATE "JobQueue" SET "createdAt" = now() - interval '1 day'
                WHERE type = 'CdnAccessSync' AND "entityId" > 10000`;

      await syncCdnAccess();
      expect(await stateOf(u(2))).toBe('Retracted');
    });

    it('reaches a deletion on the next run behind a full batch of older images', async () => {
      const older = 600;
      await sql`INSERT INTO "Image" (id, url, "userId")
                SELECT n, '00000000-0000-4000-8000-' || lpad(n::text, 12, '0'), ${OWNER}::int
                FROM generate_series(1, ${older}::int) n`;
      await sql`SELECT count(queue_cdn_access_sync(n, 'Image', '{}'::jsonb))
                FROM generate_series(1, ${older}::int) n`;
      await age(600);
      await queueDeletions(1, 1, OTHER_OWNER);

      expect(await syncCdnAccess()).toMatchObject({ queued: 500 });
      expect(callsFor(url(1))).toEqual(['retract']);
      expect((await queued()).n).toBe(101);
    });

    it("retracts another owner's deleted image on the next run", async () => {
      await queueDeletions(1, BULK, OWNER);
      await age(600);
      await syncCdnAccess();
      await queueDeletions(BULK + 1, 1, OTHER_OWNER);

      await syncCdnAccess();
      expect(callsFor(url(BULK + 1))).toEqual(['retract']);
    });

    it('keeps retracting retention deletes while takedowns keep coming', async () => {
      await queueDeletions(1, 12, OWNER, RETENTION);
      await age(600);
      let next = 1;
      for (let run = 0; run < 4; run++) {
        // More than a run's cap, so only the reserved share leaves room for retention deletes.
        for (let i = 0; i < 40; i++, next++) {
          await image(next);
          await moderatorBlock(next);
        }
        await syncCdnAccess();
      }
      for (let n = 1; n <= 12; n++) expect(await stateOf(url(n))).toBe('Retracted');
    });

    it("retracts one owner's takedown ahead of another owner's waiting ones", async () => {
      for (let id = 1; id <= 80; id++) {
        await image(id, { userId: OWNER });
        await moderatorBlock(id);
      }
      await syncCdnAccess();
      await image(81, { userId: OTHER_OWNER });
      await moderatorBlock(81);

      await syncCdnAccess();
      expect(callsFor(u(81))).toEqual(['retract']);
      // Two runs at the default cap of 15.
      expect(retracted()).toBe(30);
    });

    it("does not count an owner's deletions against that owner's takedown", async () => {
      await queueDeletions(1, 30, OWNER);
      for (let id = 1; id <= 40; id++) {
        await image(id, { userId: OTHER_OWNER });
        await moderatorBlock(id);
      }
      await syncCdnAccess();
      await image(41, { userId: OWNER });
      await moderatorBlock(41);

      await syncCdnAccess();
      expect(callsFor(u(41))).toEqual(['retract']);
    });

    it('retracts a shop takedown as a takedown, not as a deletion', async () => {
      const art = u(200);
      await queueDeletions(1, BULK, OTHER_OWNER);
      await age(600);
      await syncCdnAccess();
      await sql`INSERT INTO "ImageCdnShopTakedown" (url, "shopItemId", "userId")
                VALUES (${art}, 1, ${OTHER_OWNER}::int)`;
      await sql`SELECT queue_cdn_access_sync(-1, 'Image',
            ${JSON.stringify({ shopTakedown: true, urls: [art] })}::jsonb)`;

      await syncCdnAccess();
      expect(callsFor(art)).toEqual(['retract']);
    });

    it('reports how long the oldest takedown has waited, leaving deletions out', async () => {
      const waitingSince = () => vi.mocked(oldestWaitingGauge.set).mock.lastCall?.[0];
      const lastCheck = () => vi.mocked(lastSyncGauge.set).mock.lastCall?.[0];
      setEnv({ CDN_ACCESS_SYNC_MAX_RETRACTS_PER_RUN: 1 });
      await queueDeletions(1, 20, OWNER);
      await age(600);
      const startedAt = Date.now() / 1000;
      await syncCdnAccess();
      expect(waitingSince()).toBe(0);
      expect(lastCheck()).toBeGreaterThanOrEqual(startedAt);

      await image(1, { userId: OTHER_OWNER });
      await image(2, { userId: OTHER_OWNER });
      await moderatorBlock(1);
      await moderatorBlock(2);
      const queuedAt = new Date(Date.now() - 2 * 60 * 60 * 1000);
      await sql`UPDATE "JobQueue" SET "createdAt" = ${queuedAt.toISOString()}::timestamptz,
                  data = jsonb_set(data, '{seq}', to_jsonb(${queuedAt.toISOString()}::text))
                WHERE type = 'CdnAccessSync' AND "entityId" IN (1, 2)`;
      await syncCdnAccess();
      expect(waitingSince()).toBeCloseTo(queuedAt.getTime() / 1000, 0);
      setEnv({ CDN_ACCESS_SYNC_MAX_RETRACTS_PER_RUN: 30 });
      await syncCdnAccess();
      expect(await stateOf(u(2))).toBe('Retracted');
      expect(waitingSince()).toBe(0);
    });
  });

  it('the reconciler leaves an upgrade the drain still has queued to the drain', async () => {
    setEnv({ CDN_ACCESS_SYNC_MAX_RETRACTS_PER_RUN: 1 });
    await blockAll([1, 2]);
    await syncCdnAccess();
    expect(await stateOf(u(2))).toBe('Denied');
    calls.length = 0;

    // The reconciler never upgrades a deny the drain paced; that is the drain's to finish.
    expect(await reconcileCdnAccess()).toMatchObject({ upgraded: 0, leftToSync: 0 });
    expect(calls).toEqual([]);
    // A moderator delete makes it the reconciler's to upgrade, but the drain still has it queued.
    await recordModeratorDelete(2);
    expect(await reconcileCdnAccess()).toMatchObject({ upgraded: 0, leftToSync: 1 });
    expect(calls).toEqual([]);
    expect(purged).toHaveLength(1);

    // Control: with no queue row covering it, the reconciler upgrades it itself.
    await sql`DELETE FROM "JobQueue" WHERE type = 'CdnAccessSync'`;
    expect(await reconcileCdnAccess()).toMatchObject({ upgraded: 1 });
    expect(callsFor(u(2))).toEqual(['retract']);
    expect(purged).toHaveLength(2);
  });

  it('keeps a held deny after the held row is deleted by its owner, through the drain', async () => {
    await image(1);
    await image(2, { url: u(1) });
    await sql`UPDATE "Image" SET "needsReview" = 'csam' WHERE id = 1`;
    await moderatorBlock(1);
    await moderatorBlock(2);
    await syncCdnAccess();
    expect(callsFor(u(1))).toEqual(['deny']);

    // The owner's hard delete leaves no moderator delete; a later write on the survivor queues a sync.
    await sql`DELETE FROM "Image" WHERE id = 1`;
    await sql`INSERT INTO "ModActivity" ("userId", activity, "entityType", "entityId")
              VALUES (${MOD}, 'review', 'image', 2)`;
    await syncCdnAccess();
    expect(callsFor(u(1))).toEqual(['deny']);
    expect(await stateOf(u(1))).toBe('Denied');
  });

  // The pacing marker is per url: a held url sharing a post row with a paced one never gets it.
  it('upgrades only the paced url of a deferred post row, not a held url beside it', async () => {
    setEnv({ CDN_ACCESS_SYNC_MAX_RETRACTS_PER_RUN: 1 });
    await publishedPost(5);
    for (const id of [1, 2, 3]) await image(id, { postId: 5 });
    await sql`UPDATE "Image" SET "needsReview" = 'csam' WHERE id = 3`;
    await moderatorPostUnpublish(5);
    await syncCdnAccess();
    expect([1, 2, 3].map((id) => callsFor(u(id)))).toEqual([['retract'], ['deny'], ['deny']]);

    await sql`UPDATE "Image" SET "needsReview" = NULL WHERE id = 3`;
    // Room for both, so only the marker decides.
    setEnv({ CDN_ACCESS_SYNC_MAX_RETRACTS_PER_RUN: 5 });
    await syncCdnAccess();
    expect(callsFor(u(2))).toEqual(['deny', 'retract']);
    expect(callsFor(u(3))).toEqual(['deny']);
    expect(await stateOf(u(3))).toBe('Denied');
  });

  it('records a deferral on a row that keeps a url pending, so it still retracts later', async () => {
    setEnv({ CDN_ACCESS_SYNC_MAX_RETRACTS_PER_RUN: 1 });
    await publishedPost(5);
    for (const id of [1, 2, 3]) await image(id, { postId: 5 });
    respond = (c) => (onUrl(u(3))(c) ? 500 : undefined);
    await moderatorPostUnpublish(5);
    await syncCdnAccess();
    expect(callsFor(u(2))).toEqual(['deny']);

    respond = null;
    setEnv({ CDN_ACCESS_SYNC_MAX_RETRACTS_PER_RUN: 5 });
    await syncCdnAccess();
    expect(callsFor(u(2))).toEqual(['deny', 'retract']);
  });

  it('drops the pacing marker once a hold lands, so deleting the held row does not retract', async () => {
    setEnv({ CDN_ACCESS_SYNC_MAX_RETRACTS_PER_RUN: 1 });
    await publishedPost(5);
    for (const id of [1, 2, 3]) await image(id, { postId: 5 });
    await moderatorPostUnpublish(5);
    await syncCdnAccess();
    expect(callsFor(u(2))).toEqual(['deny']);

    // A held row lands on the paced url; the post row stays queued behind a failing retraction.
    await image(9, { url: u(2) });
    await sql`UPDATE "Image" SET "needsReview" = 'csam' WHERE id = 9`;
    await moderatorBlock(9);
    respond = (c) => (onUrl(u(3))(c) ? 500 : undefined);
    await syncCdnAccess();
    expect(callsFor(u(2))).toEqual(['deny']);

    // Its owner deletes the held row, leaving no record.
    await sql`DELETE FROM "Image" WHERE id = 9`;
    respond = null;
    setEnv({ CDN_ACCESS_SYNC_MAX_RETRACTS_PER_RUN: 5 });
    await syncCdnAccess();
    expect(callsFor(u(3)).at(-1)).toBe('retract');
    expect(callsFor(u(2))).toEqual(['deny']);
    expect(await stateOf(u(2))).toBe('Denied');
  });

  it('drops the pacing marker from a row outside the batch once a hold lands', async () => {
    setEnv({ CDN_ACCESS_SYNC_MAX_RETRACTS_PER_RUN: 1 });
    await publishedPost(5);
    for (const id of [1, 2, 3]) await image(id, { postId: 5 });
    await moderatorPostUnpublish(5);
    await syncCdnAccess();
    expect(callsFor(u(2))).toEqual(['deny']);

    // An older deferred row takes the batch's one deferred slot, so the post row sits this run out.
    await image(50);
    await scannerBlock(50);
    await sql`UPDATE "JobQueue" SET data = data || jsonb_build_object('deferred', data->'seq'),
                "createdAt" = now() - interval '1 day'
              WHERE type = 'CdnAccessSync' AND "entityType" = 'Image' AND "entityId" = 50`;
    await image(9, { url: u(2) });
    await sql`UPDATE "Image" SET "needsReview" = 'csam' WHERE id = 9`;
    await moderatorBlock(9);
    await syncCdnAccess({ limit: 2 });
    expect(callsFor(u(3))).toEqual(['deny']);

    await sql`DELETE FROM "Image" WHERE id = 9`;
    setEnv({ CDN_ACCESS_SYNC_MAX_RETRACTS_PER_RUN: 5 });
    await syncCdnAccess();
    expect(callsFor(u(3))).toEqual(['deny', 'retract']);
    expect(callsFor(u(2))).toEqual(['deny']);
  });

  // A legacy row has 'deferred' and no pacedUrls.
  describe('a row deferred before per-url markers', () => {
    const deferredWithoutMarkers = async () => {
      setEnv({ CDN_ACCESS_SYNC_MAX_RETRACTS_PER_RUN: 1 });
      await publishedPost(5);
      for (const id of [1, 2, 3, 4]) await image(id, { postId: 5 });
      await moderatorPostUnpublish(5);
      await syncCdnAccess();
      expect([1, 2, 3, 4].map((id) => callsFor(u(id)))).toEqual([
        ['retract'],
        ['deny'],
        ['deny'],
        ['deny'],
      ]);
      await sql`UPDATE "JobQueue" SET data = data - 'pacedUrls' WHERE type = 'CdnAccessSync'`;
    };

    it('still retracts the urls it deferred', async () => {
      await deferredWithoutMarkers();
      setEnv({ CDN_ACCESS_SYNC_MAX_RETRACTS_PER_RUN: 5 });
      await syncCdnAccess();
      expect([2, 3, 4].map((id) => callsFor(u(id)))).toEqual([
        ['deny', 'retract'],
        ['deny', 'retract'],
        ['deny', 'retract'],
      ]);
    });

    it('keeps a url held when the row is first read, after its held row is deleted', async () => {
      await deferredWithoutMarkers();
      // A held row lands on one url; another url's retraction fails, so the post row stays queued.
      await image(9, { url: u(2) });
      await sql`UPDATE "Image" SET "needsReview" = 'csam' WHERE id = 9`;
      await moderatorBlock(9);
      respond = (c) => (onUrl(u(4))(c) ? 500 : undefined);
      setEnv({ CDN_ACCESS_SYNC_MAX_RETRACTS_PER_RUN: 5 });
      await syncCdnAccess();
      expect(callsFor(u(3))).toEqual(['deny', 'retract']);
      expect(callsFor(u(2))).toEqual(['deny']);

      // Its owner deletes the held row, leaving no record.
      respond = null;
      await sql`DELETE FROM "Image" WHERE id = 9`;
      await syncCdnAccess();
      expect(callsFor(u(4)).at(-1)).toBe('retract');
      expect(callsFor(u(2))).toEqual(['deny']);
      expect(await stateOf(u(2))).toBe('Denied');
    });
  });

  it('keeps a pacing marker an overlapping run wrote after this run read the url', async () => {
    setEnv({ CDN_ACCESS_SYNC_MAX_RETRACTS_PER_RUN: 1 });
    await image(1);
    await image(2);
    await moderatorBlock(1);
    // Image 2 is queued while it still serves.
    await sql`INSERT INTO "ModActivity" ("userId", activity, "entityType", "entityId")
              VALUES (${MOD}, 'review', 'image', 2)`;
    let overlapped = false;
    respond = async (c) => {
      if (overlapped || !onUrl(u(1))(c)) return 202;
      overlapped = true;
      // A second run, inside the first one's call: image 2 is taken down and the cap defers it.
      await moderatorBlock(2);
      await syncCdnAccess();
      return 202;
    };
    await syncCdnAccess();
    expect(overlapped).toBe(true);
    expect(callsFor(u(2))).toEqual(['deny']);

    respond = null;
    setEnv({ CDN_ACCESS_SYNC_MAX_RETRACTS_PER_RUN: 5 });
    await syncCdnAccess();
    expect(callsFor(u(2))).toEqual(['deny', 'retract']);
  });

  it('drops a deferral that a later read saw held, even when the deferring run writes its marker last', async () => {
    setEnv({ CDN_ACCESS_SYNC_MAX_RETRACTS_PER_RUN: 1 });
    await image(1);
    await image(2);
    await moderatorBlock(1);
    await moderatorBlock(2);
    const gate = () => {
      let open: () => void = () => undefined;
      const shut = new Promise<void>((resolve) => (open = resolve));
      return { shut, open };
    };
    const deferring = gate(); // the first run, paused on its deny of the deferred url
    const reading = gate(); // the second run, paused after its read
    const paused = gate();
    respond = async (c) => {
      if (onUrl(u(2))(c) && kind(c) === 'deny') {
        paused.open();
        await deferring.shut;
      }
      if (onUrl(u(3))(c)) {
        deferring.open();
        await reading.shut;
      }
      return 202;
    };
    // The first run defers u(2) past the cap and pauses before writing its marker.
    const first = syncCdnAccess();
    await paused.shut;
    // A hold lands on u(2), and a second run reads it held, then waits for the first to finish.
    await image(9, { url: u(2) });
    await sql`UPDATE "Image" SET "needsReview" = 'csam' WHERE id = 9`;
    await moderatorBlock(9);
    await image(3);
    await moderatorBlock(3);
    const second = syncCdnAccess();
    await first;
    reading.open();
    await second;

    // The held row is deleted by its owner, leaving no record.
    respond = null;
    await sql`DELETE FROM "Image" WHERE id = 9`;
    await sql`INSERT INTO "ModActivity" ("userId", activity, "entityType", "entityId")
              VALUES (${MOD}, 'review', 'image', 2)`;
    setEnv({ CDN_ACCESS_SYNC_MAX_RETRACTS_PER_RUN: 5 });
    await syncCdnAccess();
    expect(callsFor(u(2))).toEqual(['deny']);
    expect(await stateOf(u(2))).toBe('Denied');
  });

  it('drops the pacing marker once a paced url is lifted', async () => {
    const pacedOn = async (postId: number) =>
      Object.keys(
        (
          (
            await sql`SELECT data FROM "JobQueue"
                      WHERE type = 'CdnAccessSync' AND "entityType" = 'Post' AND "entityId" = ${postId}`
          ).rows[0] as { data: { pacedUrls?: Record<string, string> } } | undefined
        )?.data.pacedUrls ?? {}
      );
    setEnv({ CDN_ACCESS_SYNC_MAX_RETRACTS_PER_RUN: 1 });
    await publishedPost(5);
    for (const id of [1, 2, 3]) await image(id, { postId: 5 });
    await moderatorPostUnpublish(5);
    await syncCdnAccess();
    expect(callsFor(u(2))).toEqual(['deny']);
    expect(await pacedOn(5)).toContain(u(2));

    // The republish lifts the paced url; the post row stays queued behind a failing lift.
    await republish(5);
    respond = (c) => (onUrl(u(3))(c) ? 500 : undefined);
    await syncCdnAccess();
    expect(callsFor(u(2))).toEqual(['deny', 'allow']);
    expect(await pacedOn(5)).not.toContain(u(2));
  });

  const retracted = async (ids: number[]) => {
    await blockAll(ids);
    await syncCdnAccess();
    purged.length = 0;
  };
  const queuePersistRetry = (id: number, purgeEdge: boolean, minutesAgo: number) =>
    sql`INSERT INTO "JobQueue" ("entityId", "entityType", type, data, "createdAt")
        VALUES (${id}, 'Image', 'ImageCdnPersistRetry',
                ${JSON.stringify({ url: u(id), retract: false, purgeEdge })}::jsonb,
                now() - interval '1 minute' * ${minutesAgo})`;

  it('the persist retry purges at most the cap per run, and still persists rows that do not purge', async () => {
    await retracted([1, 2, 3, 4, 5]);
    for (const id of [1, 2, 3, 4]) await queuePersistRetry(id, true, 10 - id);
    await queuePersistRetry(5, false, 1);
    setEnv({ CDN_ACCESS_SYNC_MAX_RETRACTS_PER_RUN: 2 });

    expect(await retryTakedownPersists()).toMatchObject({ queued: 5, sent: 3, throttled: 2 });
    expect(purged).toHaveLength(2);
    expect(persistsFor(u(5))).toHaveLength(2);
    const left = await retryRows();
    expect(left).toHaveLength(2);
    // Left as they were: no attempt, no backoff.
    for (const row of left) expect(row.data).not.toHaveProperty('backoffs');

    await retryTakedownPersists();
    expect(purged).toHaveLength(4);
    expect(await retryRows()).toEqual([]);
  });

  it('the persist retry stops purging for the run once the CDN reports busy', async () => {
    const { CloudflarePurgeBusyError } = await import('~/server/cloudflare/client');
    const ids = Array.from({ length: 12 }, (_, i) => i + 1);
    await retracted([...ids, 13]);
    for (const id of ids) await queuePersistRetry(id, true, 30 - id);
    await queuePersistRetry(13, false, 1);
    // The first purge is refused; the rest answer once the retry has logged that refusal, which it
    // does after marking the run busy.
    let release = () => undefined as void;
    const refused = new Promise<void>((resolve) => (release = resolve));
    const logToAxiom = loggingMock.logToAxiom.getMockImplementation();
    loggingMock.logToAxiom.mockImplementation(async (data: { name?: string }) => {
      if (data.name === 'takedown-persist-retry-failed') release();
    });
    purgeUrlsOrThrow.mockImplementationOnce(async () => {
      throw new CloudflarePurgeBusyError([Object.assign(new Error('429'), { statusCode: 429 })]);
    });
    purgeUrlsOrThrow.mockImplementation(async (urls: string[]) => {
      await refused;
      purged.push(urls);
    });

    try {
      await retryTakedownPersists();
    } finally {
      loggingMock.logToAxiom.mockImplementation(logToAxiom ?? (async () => undefined));
    }
    // Eight were in flight when the CDN refused one; the other four were not sent.
    expect(purged).toHaveLength(7);
    expect(persistsFor(u(13))).toHaveLength(2);
    const left = await retryRows();
    expect(left).toHaveLength(5);
    expect(left.filter((r) => r.data.backoffs === 1)).toEqual([
      expect.objectContaining({ data: expect.objectContaining({ attempts: 0 }) }),
    ]);
  });

  it('the reconciler sees a url the drain has queued through its post', async () => {
    setEnv({ CDN_ACCESS_SYNC_MAX_RETRACTS_PER_RUN: 1 });
    await publishedPost(5);
    await image(1, { postId: 5 });
    await image(2, { postId: 5 });
    await moderatorPostUnpublish(5);
    await syncCdnAccess();
    await sql`DELETE FROM "JobQueue" WHERE type = 'CdnAccessSync' AND "entityType" = 'Image'`;
    expect((await queued()).n).toBe(1);
    // Only a url the reconciler would retract is checked against the queue.
    await recordModeratorDelete(2);
    calls.length = 0;

    expect(await reconcileCdnAccess()).toMatchObject({ upgraded: 0, leftToSync: 1 });
    expect(calls).toEqual([]);
  });

  it('the reconciler sees a deleted url the drain has queued by the url its row carries', async () => {
    setEnv({ CDN_ACCESS_SYNC_MAX_RETRACTS_PER_RUN: 1 });
    for (const [id, url] of [
      [1, GONE],
      [2, DELETED],
    ] as const)
      await sql`SELECT queue_cdn_access_sync(${id}::int, 'Image',
          ${JSON.stringify({
            url,
            userId: OWNER,
            csamReview: false,
            moderatorDelete: true,
          })}::jsonb)`;
    await syncCdnAccess();
    expect((await queued()).n).toBe(1);
    calls.length = 0;

    expect(await reconcileCdnAccess()).toMatchObject({ upgraded: 0, leftToSync: 1 });
    expect(calls).toEqual([]);
  });

  it('a retry whose persist landed but whose purge was rate limited owes only the purge', async () => {
    const { CloudflarePurgeBusyError } = await import('~/server/cloudflare/client');
    combinedOk.add(GONE);
    await sql`INSERT INTO "JobQueue" ("entityId", "entityType", type, data)
              VALUES (7, 'Image', 'ImageCdnPersistRetry',
                      ${JSON.stringify({ url: GONE, retract: true, purgeEdge: true })}::jsonb)`;
    purgeUrlsOrThrow.mockImplementationOnce(async () => {
      throw new CloudflarePurgeBusyError([Object.assign(new Error('429'), { statusCode: 429 })]);
    });

    await retryTakedownPersists();
    expect(calls.map(kind)).toEqual(['retract']);
    expect((await retryRows())[0].data).toMatchObject({
      retract: false,
      purgeOnly: true,
      attempts: 0,
    });

    await sql`UPDATE "JobQueue" SET data = data - 'nextAttemptAt' WHERE type = 'ImageCdnPersistRetry'`;
    expect(await retryTakedownPersists()).toMatchObject({ sent: 1 });
    // No second retraction or persist: only the purge was owed.
    expect(calls.map(kind)).toEqual(['retract']);
    expect(purged).toHaveLength(1);
    expect(await retryRows()).toEqual([]);
  });

  const purgeOnlyRow = (id: number, url: string) =>
    sql`INSERT INTO "JobQueue" ("entityId", "entityType", type, data)
        VALUES (${id}, 'Image', 'ImageCdnPersistRetry',
                ${JSON.stringify({
                  url,
                  retract: false,
                  purgeEdge: true,
                  purgeOnly: true,
                })}::jsonb)`;

  it('a new persist failure on a purge-only row owes the persist again', async () => {
    const { queueTakedownPersistRetry } = await import('~/server/services/cdn-access.service');
    await retracted([1]);
    await purgeOnlyRow(1, u(1));
    const before = persistsFor(u(1)).length;

    await queueTakedownPersistRetry({ imageId: 1, url: u(1), retract: false, purgeEdge: true });
    await retryTakedownPersists();
    expect(persistsFor(u(1)).slice(before).map(kind)).toEqual(['deny']);
    expect(purged).toHaveLength(1);
    expect(await retryRows()).toEqual([]);
  });

  it('a reservation over a purge-only row resends the retraction', async () => {
    const { reserveTakedownRetractions } = await import('~/server/services/cdn-access.service');
    combinedOk.add(GONE);
    await purgeOnlyRow(7, GONE);

    // The delete's run dies before it settles; once the lease is up the retry sends what it owes.
    await reserveTakedownRetractions([{ id: 7, url: GONE }]);
    await sql`UPDATE "JobQueue" SET data = data - 'nextAttemptAt' WHERE type = 'ImageCdnPersistRetry'`;
    await retryTakedownPersists();
    expect(calls.map((c) => c.path)).toEqual([
      `/admin/invalidate?imageKey=${GONE}&retractPublicBlobs=true&persist=true`,
    ]);
    expect(await retryRows()).toEqual([]);
  });

  it('a busy CDN purge on a persist retry spends no attempt and is retried', async () => {
    const { CloudflarePurgeBusyError } = await import('~/server/cloudflare/client');
    const busy = async () => {
      throw new CloudflarePurgeBusyError([Object.assign(new Error('429'), { statusCode: 429 })]);
    };
    await image(1);
    await moderatorBlock(1);
    purgeUrlsOrThrow.mockImplementationOnce(busy);
    await syncCdnAccess();
    expect(await retryRows()).toHaveLength(1);

    purgeUrlsOrThrow.mockImplementationOnce(busy);
    expect(await retryTakedownPersists()).toMatchObject({ queued: 1, failed: 0, throttled: 1 });
    expect(await retryRows()).toEqual([
      expect.objectContaining({
        data: expect.objectContaining({
          attempts: 0,
          backoffs: 1,
          nextAttemptAt: expect.any(String),
        }),
      }),
    ]);

    await sql`UPDATE "JobQueue" SET data = data - 'nextAttemptAt' WHERE type = 'ImageCdnPersistRetry'`;
    expect(await retryTakedownPersists()).toMatchObject({ queued: 1, sent: 1 });
    expect(purged).toHaveLength(1);
    expect(await retryRows()).toEqual([]);
  });
});

describe('new rows before deferred ones', () => {
  const range = (from: number, n: number) => Array.from({ length: n }, (_, i) => from + i);
  /** `n` images from `from`, each blocked by a moderator. */
  const blockRange = async (from: number, n: number) => {
    const to = from + n - 1;
    await sql`INSERT INTO "Image" (id, "userId", url)
              SELECT g, ${OWNER}, '00000000-0000-4000-8000-' || lpad(g::text, 12, '0')
              FROM generate_series(${from}::int, ${to}::int) g`;
    await sql`UPDATE "Image" SET ingestion = 'Blocked', "blockedFor" = 'moderated'
              WHERE id BETWEEN ${from} AND ${to}`;
    await sql`INSERT INTO "ModActivity" ("userId", activity, "entityType", "entityId")
              SELECT ${MOD}, 'review', 'image', g FROM generate_series(${from}::int, ${to}::int) g`;
  };
  const countIn = async (ids: number[], state?: string) =>
    (
      (
        await sql`SELECT count(*)::int AS n FROM "ImageCdnAccess"
                  WHERE url = ANY(${ids.map(u)}) AND (${state ?? null}::text IS NULL OR state = ${
          state ?? null
        })`
      ).rows[0] as { n: number }
    ).n;
  const row = async (id: number) =>
    (
      await sql`SELECT data, "createdAt" FROM "JobQueue"
                WHERE type = 'CdnAccessSync' AND "entityType" = 'Image' AND "entityId" = ${id}`
    ).rows[0] as { data: Record<string, unknown>; createdAt: Date } | undefined;
  /** Blocks 1-45 and one run, leaving 30 deferred. */
  const thirtyDeferred = async () => {
    await blockRange(1, 45);
    await syncCdnAccess();
    expect(await countIn(range(16, 30), 'Denied')).toBe(30);
    return range(16, 30);
  };

  // A small batch (the job runs 500) keeps these fast; its fifth for deferred rows covers the cap of 15.
  const BATCH = 75;
  const batched = () => syncCdnAccess({ limit: BATCH });

  it('denies a new block in the first run behind a full batch of deferred rows, and defers its retraction', async () => {
    await blockRange(1, BATCH + 15);
    await batched();
    expect((await queued()).n).toBe(BATCH);

    await image(5000);
    await moderatorBlock(5000);
    calls.length = 0;
    await batched();
    expect(callsFor(u(5000))).toEqual(['deny']);
    expect(await stateOf(u(5000))).toBe('Denied');
    const queuedRow = await row(5000);
    expect(queuedRow?.data.deferred).toBeDefined();
    expect(queuedRow?.data.deferred).toEqual(queuedRow?.data.seq);
  });

  it('keeps retracting the oldest deferrals under a batch of new blocks less its deferred share', async () => {
    const old = await thirtyDeferred();
    const n = BATCH - BATCH / 5;
    for (const batch of [1, 2]) {
      await blockRange(batch * 1000, n);
      expect(await batched()).toMatchObject({ retracts: 15 });
      expect(await countIn(range(batch * 1000, n))).toBe(n);
    }
    expect(await countIn(old, 'Retracted')).toBe(30);
  });

  it('keeps retracting the oldest deferrals through a burst of new blocks over the batch', async () => {
    const old = await thirtyDeferred();
    const n = BATCH + BATCH / 5;
    await blockRange(1000, n);
    expect(await batched()).toMatchObject({ queued: BATCH });
    await batched();
    expect(await countIn(old, 'Retracted')).toBe(30);
    expect(await countIn(range(1000, n))).toBe(n);
  });

  it('reads deferred rows even when every run brings a full batch of new blocks', async () => {
    const old = await thirtyDeferred();
    for (const batch of [1, 2]) {
      await blockRange(batch * 1000, BATCH);
      await batched();
    }
    expect(await countIn(old, 'Retracted')).toBe(30);
  });

  it('a deferred row keeps its marker and its place when deferred again', async () => {
    await blockRange(1, 35);
    await syncCdnAccess();
    const before = await row(35);
    expect(before?.data.deferred).toEqual(before?.data.seq);

    await syncCdnAccess();
    expect(await countIn(range(16, 15), 'Retracted')).toBe(15);
    const after = await row(35);
    // A deferral again restamps the marker's time, and keeps everything else.
    expect({ ...after?.data, pacedUrls: Object.keys(after?.data.pacedUrls ?? {}) }).toEqual({
      ...before?.data,
      pacedUrls: Object.keys(before?.data.pacedUrls ?? {}),
    });
    expect(after?.createdAt).toEqual(before?.createdAt);
  });

  it('a deferred row queued again is taken as a new row', async () => {
    await blockRange(1, 20);
    await syncCdnAccess();
    await sql`INSERT INTO "ModActivity" ("userId", activity, "entityType", "entityId")
              VALUES (${MOD}, 'review', 'image', 20)`;
    const requeued = await row(20);
    expect(requeued?.data.deferred).toBeDefined();
    expect(requeued?.data.deferred).not.toEqual(requeued?.data.seq);

    calls.length = 0;
    await syncCdnAccess({ limit: 2 });
    expect(callsFor(u(20))).toEqual(['retract']);
    expect(callsFor(u(17))).toEqual([]);
  });

  it('a re-queued row deferred again keeps its first-deferral time', async () => {
    await blockRange(1, 31);
    await syncCdnAccess();
    await sql`UPDATE "JobQueue" SET "createdAt" = now() - interval '2 hours'
              WHERE type = 'CdnAccessSync'`;
    const firstDeferral = (await row(31))?.createdAt;
    await sql`INSERT INTO "ModActivity" ("userId", activity, "entityType", "entityId")
              VALUES (${MOD}, 'review', 'image', 31)`;

    // 16-30 take the cap, so 31 is deferred again; the failures make the run eligible to alert.
    respond = (c) => (kind(c) === 'retract' ? 503 : undefined);
    await syncCdnAccess();
    const after = await row(31);
    expect(after?.data.deferred).toEqual(after?.data.seq);
    expect(after?.createdAt).toEqual(firstDeferral);
    expect(errorLogs('cdn-access-sync-stale')).toEqual([]);
  });

  it('leaves a row queued again mid-run in place, unmarked', async () => {
    await blockRange(1, 16);
    respond = (c) =>
      onUrl(u(16))(c) && kind(c) === 'deny'
        ? sql`SELECT queue_cdn_access_sync(16, 'Image', NULL)`.then(() => 202)
        : undefined;
    await syncCdnAccess();
    expect(callsFor(u(16))).toEqual(['deny']);
    expect((await row(16))?.data).not.toHaveProperty('deferred');
  });

  it('alerts on a failed deny, including one for a deferred row', async () => {
    await blockRange(1, 31);
    await syncCdnAccess();
    // The deny on 31 is gone, and its retraction is past this run's cap: it is denied again.
    await sql`DELETE FROM "ImageCdnAccess" WHERE url = ${u(31)}`;
    respond = (c) => (onUrl(u(31))(c) && kind(c) === 'deny' ? 503 : undefined);
    calls.length = 0;
    await syncCdnAccess();
    expect(callsFor(u(31))[0]).toBe('deny');
    expect(errorLogs('cdn-access-sync-call-failed')).toEqual([
      expect.objectContaining({ denyFailed: 1, liftFailed: 0 }),
    ]);

    loggingMock.logToAxiom.mockClear();
    await image(5000);
    await scannerBlock(5000);
    respond = (c) => (onUrl(u(5000))(c) ? 503 : undefined);
    await syncCdnAccess();
    expect(errorLogs('cdn-access-sync-call-failed')).toEqual([
      expect.objectContaining({ denyFailed: 1, liftFailed: 0 }),
    ]);
  });

  describe('a deferred retraction that keeps failing', () => {
    const failingAlerts = () => errorLogs('cdn-access-sync-retract-failing');
    const deferOne = async () => {
      await blockRange(1, 16);
      await syncCdnAccess();
      expect((await row(16))?.data.deferred).toBeDefined();
      respond = (c) => (kind(c) === 'retract' ? 503 : undefined);
    };

    it('alerts once at the fifth failure in a row, and again after a re-queue starts a new run', async () => {
      await deferOne();
      for (let run = 1; run <= 4; run++) await syncCdnAccess();
      expect(failingAlerts()).toEqual([]);
      await syncCdnAccess();
      expect(failingAlerts()).toEqual([
        expect.objectContaining({ entityType: 'Image', entityId: 16, failures: 5 }),
      ]);
      await syncCdnAccess();
      await syncCdnAccess();
      expect(failingAlerts()).toHaveLength(1);

      await sql`INSERT INTO "ModActivity" ("userId", activity, "entityType", "entityId")
                VALUES (${MOD}, 'review', 'image', 16)`;
      for (let run = 1; run <= 4; run++) await syncCdnAccess();
      expect(failingAlerts()).toHaveLength(1);
      await syncCdnAccess();
      expect(failingAlerts()).toHaveLength(2);
    });

    it('does not count load shedding, and still alerts on a real failure after it', async () => {
      await deferOne();
      respond = (c) => (kind(c) === 'retract' ? 429 : undefined);
      for (let run = 1; run <= 6; run++) await syncCdnAccess();
      expect(callsFor(u(16))).toContain('retract');
      expect(failingAlerts()).toEqual([]);
      expect((await row(16))?.data).not.toHaveProperty('retractFailures');

      respond = (c) => (kind(c) === 'retract' ? 503 : undefined);
      for (let run = 1; run <= 5; run++) await syncCdnAccess();
      expect(failingAlerts()).toEqual([expect.objectContaining({ entityId: 16, failures: 5 })]);
    });

    it('does not count a retraction whose url claim was lost', async () => {
      const { callCdnAccess } = await import('~/server/services/cdn-access.service');
      await deferOne();
      // Holds every retraction slot, so the drain waits with its claim while a newer run takes it.
      const loseClaim = async () => {
        let release!: () => void;
        const held = new Promise<number>((resolve) => (release = () => resolve(202)));
        const holderKeys = [...Array(5).keys()].map((i) => u(90 + i));
        respond = (c) => (holderKeys.some((k) => onUrl(k)(c)) ? held : undefined);
        const holders = holderKeys.map((k) => callCdnAccess(k, 'retract'));
        const run = syncCdnAccess();
        for (let i = 0; i < 200; i++) {
          const { rows } = await sql`SELECT 1 FROM "ImageCdnAccessClaim" WHERE url = ${u(16)}`;
          if (rows.length) break;
          await new Promise((r) => setTimeout(r, 10));
        }
        await sql`UPDATE "ImageCdnAccessClaim" SET token = gen_random_uuid() WHERE url = ${u(16)}`;
        release();
        await Promise.all(holders);
        await run;
        await sql`DELETE FROM "ImageCdnAccessClaim" WHERE url = ${u(16)}`;
      };
      for (let run = 1; run <= 5; run++) await loseClaim();
      expect(callsFor(u(16))).not.toContain('retract');
      expect(failingAlerts()).toEqual([]);
      expect((await row(16))?.data).not.toHaveProperty('retractFailures');
    });

    it('a retraction of the row that goes through starts the count again', async () => {
      setEnv({ CDN_ACCESS_SYNC_MAX_RETRACTS_PER_RUN: 1 });
      await publishedPost(50);
      for (const id of [101, 102, 103]) await image(id, { postId: 50 });
      await moderatorPostUnpublish(50);
      const postRow = async () =>
        (
          await sql`SELECT data FROM "JobQueue"
                    WHERE type = 'CdnAccessSync' AND "entityType" = 'Post' AND "entityId" = 50`
        ).rows[0] as { data: Record<string, unknown> };

      await syncCdnAccess();
      expect((await postRow()).data.deferred).toBeDefined();
      respond = (c) => (kind(c) === 'retract' ? 503 : undefined);
      await syncCdnAccess();
      expect((await postRow()).data.retractFailures).toMatchObject({ count: 1 });
      respond = null;
      await syncCdnAccess();
      expect((await postRow()).data).not.toHaveProperty('retractFailures');

      respond = (c) => (kind(c) === 'retract' ? 503 : undefined);
      for (let run = 1; run <= 4; run++) await syncCdnAccess();
      expect(failingAlerts()).toEqual([]);
      await syncCdnAccess();
      expect(failingAlerts()).toEqual([expect.objectContaining({ entityId: 50, failures: 5 })]);
    });

    it('does not count a row that was never deferred', async () => {
      await image(1);
      await moderatorBlock(1);
      respond = (c) => (kind(c) === 'retract' ? 503 : undefined);
      for (let run = 1; run <= 5; run++) await syncCdnAccess();
      expect(failingAlerts()).toEqual([]);
      expect((await row(1))?.data).not.toHaveProperty('retractFailures');
    });

    it('a re-queued row past 24 hours with a failing retraction still alerts', async () => {
      await deferOne();
      await sql`UPDATE "JobQueue" SET "createdAt" = now() - interval '25 hours'
                WHERE type = 'CdnAccessSync' AND "entityId" = 16`;
      await sql`INSERT INTO "ModActivity" ("userId", activity, "entityType", "entityId")
                VALUES (${MOD}, 'review', 'image', 16)`;
      await syncCdnAccess();
      expect(callsFor(u(16))).toContain('retract');
      expect(errorLogs('cdn-access-sync-deferred-stale')).toHaveLength(1);
    });

    it('a re-queued row waiting over 15 minutes since its re-queue trips the stale alert', async () => {
      await deferOne();
      await sql`INSERT INTO "ModActivity" ("userId", activity, "entityType", "entityId")
                VALUES (${MOD}, 'review', 'image', 16)`;
      const requeuedAt = new Date(Date.now() - 20 * 60 * 1000).toISOString();
      await sql`UPDATE "JobQueue" SET data = jsonb_set(data, '{seq}', to_jsonb(${requeuedAt}::text))
                WHERE type = 'CdnAccessSync' AND "entityId" = 16`;
      await syncCdnAccess();
      expect(errorLogs('cdn-access-sync-stale')).toHaveLength(1);
    });

    it('alerts once a failure run passes an hour', async () => {
      await deferOne();
      await syncCdnAccess();
      expect(failingAlerts()).toEqual([]);
      const since = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
      await sql`UPDATE "JobQueue"
                SET data = jsonb_set(data, '{retractFailures,since}', to_jsonb(${since}::text))
                WHERE type = 'CdnAccessSync' AND "entityId" = 16`;
      await syncCdnAccess();
      expect(failingAlerts()).toEqual([expect.objectContaining({ entityId: 16, failures: 2 })]);
    });
  });

  it('alerts on a failed lift of a row deferred before', async () => {
    await blockRange(1, 16);
    await syncCdnAccess();
    await acceptImage(16);
    respond = (c) => (onUrl(u(16))(c) && kind(c) === 'allow' ? 503 : undefined);
    calls.length = 0;
    await syncCdnAccess();
    expect(callsFor(u(16))[0]).toBe('allow');
    expect(errorLogs('cdn-access-sync-call-failed')).toEqual([
      expect.objectContaining({ denyFailed: 0, liftFailed: 1 }),
    ]);
  });

  it('alerts on a retraction deferred for over 24 hours, not on a younger one that failed', async () => {
    await blockRange(1, 16);
    await syncCdnAccess();
    const age = (hours: number) =>
      sql`UPDATE "JobQueue" SET "createdAt" = now() - interval '1 hour' * ${hours}
          WHERE type = 'CdnAccessSync' AND "entityId" = 16`;

    await age(2);
    respond = (c) => (kind(c) === 'retract' ? 503 : undefined);
    await syncCdnAccess();
    expect(errorLogs('cdn-access-sync-stale')).toEqual([]);
    expect(errorLogs('cdn-access-sync-deferred-stale')).toEqual([]);
    expect(errorLogs('cdn-access-sync-call-failed')).toEqual([]);

    await age(25);
    await syncCdnAccess();
    expect(errorLogs('cdn-access-sync-deferred-stale')).toHaveLength(1);
  });
});

// ── heldUrlSql against loadFacts ───────────────────────────────────────────────────────────────

/**
 * The sync reads held twice while the TypeScript rule is still live: from loadFacts' facts and from
 * `heldUrlSql`, logging `cdn-access-held-parity` where they differ. Every url here carries a human
 * takedown, so `held` decides deny or retract. One fact per url; the clean one is the control.
 * Dropping a leg from `heldUrlSql` turns its case's parity line on.
 */
describe('heldUrlSql parity with loadFacts', () => {
  const blockedImage = async (id: number, over: Parameters<typeof image>[1] = {}) => {
    await image(id, over);
    await moderatorBlock(id);
  };
  const parityLines = () => errorLogs('cdn-access-held-parity');
  const cases: [name: string, held: boolean, setup: () => Promise<unknown>][] = [
    ['no hold', false, () => blockedImage(1)],
    [
      'a CSAM review flag',
      true,
      async () => {
        await image(1);
        await sql`UPDATE "Image" SET "needsReview" = 'csam' WHERE id = 1`;
        await moderatorBlock(1);
      },
    ],
    [
      'an unsent report on the owner',
      true,
      async () => (
        await sql`INSERT INTO "CsamReport" ("userId") VALUES (${OWNER})`, blockedImage(1)
      ),
    ],
    [
      'an unsent report naming the owner as secondary user',
      true,
      async () => (
        await sql`INSERT INTO "CsamReport" ("userId", details)
                  VALUES (${OTHER_OWNER}, jsonb_build_object('secondaryUserId', ${OWNER}::int))`,
        blockedImage(1)
      ),
    ],
    [
      'a sent report without a verified evidence copy',
      true,
      async () => (
        await sql`INSERT INTO "CsamReport" ("userId", "reportSentAt") VALUES (${OWNER}, now())`,
        blockedImage(1)
      ),
    ],
    [
      'a verified report covering the image',
      false,
      async () => (await verifiedReport([1]), blockedImage(1)),
    ],
    [
      'a verified report naming the owner but not the image',
      true,
      async () => (await verifiedReport([2]), blockedImage(1)),
    ],
    [
      'a csam-hold post removal',
      true,
      async () => {
        await publishedPost(5);
        await blockedImage(1, { postId: 5 });
        await moderatorPostUnpublish(5, CSAM_HOLD_POST_UNPUBLISH_REASON);
      },
    ],
    [
      'a mature-underage version unpublish',
      true,
      async () => {
        await publishedPost(5);
        await blockedImage(1, { postId: 5 });
        await sql`UPDATE "ModelVersion" SET meta = '{"unpublishedReason": "mature-underage"}' WHERE id = 1`;
      },
    ],
    [
      'a mature-underage model unpublish',
      true,
      async () => {
        await publishedPost(5);
        await blockedImage(1, { postId: 5 });
        await sql`UPDATE "Model" SET meta = '{"unpublishedReason": "mature-underage"}' WHERE id = 1`;
      },
    ],
    [
      'a moderator delete on the url with no owner recorded',
      true,
      async () => (
        await blockedImage(1),
        sql`INSERT INTO "ImageCdnModeratorDelete" ("imageId", url, "userId", "csamReview")
            VALUES (901, ${u(1)}, NULL, false)`
      ),
    ],
    [
      'a CSAM-review moderator delete no report covers',
      true,
      async () => (
        await blockedImage(1),
        sql`INSERT INTO "ImageCdnModeratorDelete" ("imageId", url, "userId", "csamReview")
            VALUES (901, ${u(1)}, ${OWNER}, true)`
      ),
    ],
    [
      'a CSAM-review moderator delete a verified report covers',
      false,
      async () => (
        await verifiedReport([1, 901]),
        await blockedImage(1),
        sql`INSERT INTO "ImageCdnModeratorDelete" ("imageId", url, "userId", "csamReview")
            VALUES (901, ${u(1)}, ${OWNER}, true)`
      ),
    ],
    [
      'a clean moderator delete',
      false,
      async () => (
        await blockedImage(1),
        sql`INSERT INTO "ImageCdnModeratorDelete" ("imageId", url, "userId", "csamReview")
            VALUES (901, ${u(1)}, ${OWNER}, false)`
      ),
    ],
    [
      'a shop takedown with no owner recorded',
      true,
      async () => (
        await blockedImage(1),
        sql`INSERT INTO "ImageCdnShopTakedown" (url, "shopItemId", "userId") VALUES (${u(
          1
        )}, 1, NULL)`
      ),
    ],
    [
      'a shop takedown of a reported owner',
      true,
      async () => (
        await verifiedReport([1]),
        // The image on the url is another owner's, so only the takedown's owner can hold it.
        await blockedImage(2, { userId: OTHER_OWNER }),
        sql`INSERT INTO "ImageCdnShopTakedown" (url, "shopItemId", "userId") VALUES (${u(
          2
        )}, 1, ${OWNER})`
      ),
    ],
  ];

  it.each(cases)('agrees on %s', async (name, held, setup) => {
    await setup();
    await syncCdnAccess();
    const urls = new Set(
      calls.filter((c) => !isPersist(c)).map((c) => /imageKey=([^&]+)/.exec(c.path)?.[1])
    );
    expect({ name, urls: urls.size }).toEqual({ name, urls: 1 });
    expect({ name, call: calls.filter((c) => !isPersist(c)).map(kind) }).toEqual({
      name,
      call: [held ? 'deny' : 'retract'],
    });
    expect({ name, parity: parityLines() }).toEqual({ name, parity: [] });
    expect(errorLogs('cdn-access-held-predicate-failed')).toEqual([]);
  });

  it('holds every url when the predicate cannot be read, one line per failed lookup, comparing nothing', async () => {
    await blockedImage(1);
    await blockedImage(2, { userId: OTHER_OWNER });
    const real = dbMock.dbWrite.$queryRaw.getMockImplementation()!;
    let failed = 0;
    dbMock.dbWrite.$queryRaw.mockImplementation(((
      strings: TemplateStringsArray,
      ...v: unknown[]
    ) => {
      if (!strings.join('').includes('AS u("url")'))
        return (real as (...a: unknown[]) => unknown)(strings, ...v);
      failed++;
      return Promise.reject(new Error('predicate down'));
    }) as never);
    await syncCdnAccess();
    expect(callsFor(u(1))).toEqual(['deny']);
    expect(callsFor(u(2))).toEqual(['deny']);
    expect(failed).toBeGreaterThan(0);
    expect(errorLogs('cdn-access-held-predicate-failed')).toHaveLength(failed);
    expect(parityLines()).toEqual([]);
  });
});

describe('hard deletes', () => {
  /** As `deleteImageRows` records an image hard delete that removes its files. */
  const hardDelete = (id: number, over: { url?: string } = {}) =>
    sql`INSERT INTO "ImageCdnHardDelete" ("imageId", url) VALUES (${id}, ${over.url ?? u(id)})`;
  const owed = async (url: string) =>
    (
      await sql`SELECT "retractedAt" IS NULL AS owed, attempts,
                   "nextAttemptAt" > now() AS "backedOff",
                   round(extract(epoch FROM "nextAttemptAt" - now()) / 86400)::int AS "dueInDays"
                 FROM "ImageCdnHardDelete" WHERE url = ${url} ORDER BY "imageId" LIMIT 1`
    ).rows[0] as
      | { owed: boolean; attempts: number; backedOff: boolean; dueInDays: number }
      | undefined;
  const hardDeletesFlag = (on: boolean) =>
    isFlipt.mockImplementation(async (flag: string) =>
      flag === 'cdn-access-retract-hard-deletes' ? on : true
    );
  afterEach(() => {
    isFlipt.mockImplementation(async () => true);
  });

  it('retracts a hard-deleted url no live row uses, and only once', async () => {
    await hardDelete(1);
    await retractHardDeletes();
    expect(callsFor(u(1))).toEqual(['retract']);
    expect(await owed(u(1))).toMatchObject({ owed: false });
    await retractHardDeletes();
    expect(callsFor(u(1))).toEqual(['retract']);
  });

  // A hard delete retracts only a url no live row uses. Whoever relaxes this deletes what a live image serves.
  it('never retracts a hard-deleted url a live row still uses', async () => {
    await image(2, { url: u(1) });
    await hardDelete(1);
    await retractHardDeletes();
    expect(callsFor(u(1))).toEqual([]);
    expect(await owed(u(1))).toMatchObject({ owed: true, dueInDays: 7 });

    // The live row goes by a delete that records nothing (keep-files): the kept fact still retracts.
    await sql`DELETE FROM "Image" WHERE id = 2`;
    await sql`UPDATE "ImageCdnHardDelete" SET "nextAttemptAt" = now()`;
    await retractHardDeletes();
    expect(callsFor(u(1))).toEqual(['retract']);
  });

  // 🔴 No holds, on purpose (moderation lead's policy): preservation is the evidence
  // archiver's job, so a hard delete is purged even where a takedown of the same url would be held.
  // The control shows the hold is live in this fixture.
  it('retracts a hard delete whose owner is held, where a takedown would be capped at deny', async () => {
    await unsentReport(OWNER);
    await hardDelete(1);
    await retractHardDeletes();
    expect(callsFor(u(1))).toEqual(['retract']);

    await sql`SELECT queue_cdn_access_sync(2, 'Image', jsonb_build_object(
      'moderatorDelete', true, 'url', ${u(
        2
      )}::text, 'userId', ${OWNER}::int, 'csamReview', false))`;
    await syncCdnAccess();
    expect(callsFor(u(2))).toEqual(['deny']);
    expect(callsFor(u(2))).not.toContain('retract');
  });

  it('leaves a url to the takedown path or shop artwork alone', async () => {
    await recordModeratorDelete(1);
    await hardDelete(1);
    await sql`INSERT INTO "ItemDefinition" (id, "imageUrl") VALUES (1, ${u(2)})`;
    await hardDelete(2);
    await retractHardDeletes();
    expect(calls).toEqual([]);
    expect(await owed(u(1))).toBeUndefined();
    expect(await owed(u(2))).toMatchObject({ owed: true, dueInDays: 1 });
  });

  // Moderation lead's ruling: the owner count is no refusal. Once every row is gone, storage has
  // deleted the object; refusing a url two owners deleted would hold its derived copies forever.
  it('retracts a url two owners deleted once no live row remains, and marks both deletes', async () => {
    await image(2, { url: u(1), userId: OTHER_OWNER });
    await hardDelete(1);
    await retractHardDeletes();
    expect(callsFor(u(1))).toEqual([]);
    expect(await owed(u(1))).toMatchObject({ owed: true, dueInDays: 7 });

    await sql`UPDATE "ImageCdnHardDelete" SET "nextAttemptAt" = now()`;
    await retractHardDeletes();
    expect(callsFor(u(1))).toEqual([]);
    expect(await owed(u(1))).toMatchObject({ owed: true, dueInDays: 7 });

    await sql`DELETE FROM "Image" WHERE id = 2`;
    await hardDelete(2, { url: u(1) });
    await sql`UPDATE "ImageCdnHardDelete" SET "nextAttemptAt" = now()`;
    await retractHardDeletes();
    await retractHardDeletes();
    expect(callsFor(u(1))).toEqual(['retract']);
    const owedRows = await sql`SELECT 1 FROM "ImageCdnHardDelete"
                               WHERE url = ${u(1)} AND "retractedAt" IS NULL`;
    expect(owedRows.rows).toEqual([]);
  });

  it('retracts a url denied before its hard delete', async () => {
    await sql`INSERT INTO "ImageCdnAccess" (url, state) VALUES (${u(1)}, 'Denied')`;
    await hardDelete(1);
    await retractHardDeletes();
    expect(callsFor(u(1))).toEqual(['retract']);
  });

  it('does not repeat a retraction a takedown already made', async () => {
    await sql`INSERT INTO "ImageCdnAccess" (url, state, "retractedAt") VALUES (${u(
      1
    )}, 'Retracted', now())`;
    await hardDelete(1);
    await retractHardDeletes();
    expect(calls).toEqual([]);
    expect(await owed(u(1))).toMatchObject({ owed: false });
  });

  const BLOB = 'https://blobs.example/file/public/BLOB1.jpg';
  const retractAnswer = () =>
    fetchFake.mockImplementationOnce(async (input: string, init?: { method?: string }) => {
      calls.push({ method: init?.method ?? 'GET', path: input.replace(CACHER, '') });
      return new Response(
        JSON.stringify({
          retracted: [{ variant: '450', url: BLOB }],
          publicBlobRetraction: {
            ...FULL_RETRACTION.publicBlobRetraction,
            candidates: 1,
            retracted: 1,
          },
        }),
        { status: 200 }
      );
    });

  // Moderation lead's ruling: a retraction exists so the derived copies stop being served. The edge
  // serves the image host's urls and the deleted blobs themselves until purged, as the takedown path
  // purges its own.
  // A 503 partial failure that deleted BLOB; the retry that follows names nothing.
  const partialAnswer = () =>
    fetchFake.mockImplementationOnce(async (input: string, init?: { method?: string }) => {
      calls.push({ method: init?.method ?? 'GET', path: input.replace(CACHER, '') });
      return new Response(
        JSON.stringify({
          retracted: [{ variant: '450', url: BLOB }],
          publicBlobRetraction: { ...FULL_RETRACTION.publicBlobRetraction, failed: 1 },
        }),
        { status: 503 }
      );
    });

  it('purges the blobs a partial-failure answer deleted', async () => {
    partialAnswer();
    await hardDelete(1);
    await retractHardDeletes();
    await retryRetractedEdgePurges();
    expect(purged.flat()).toContain(BLOB);
  });

  it('purges the image host urls and the deleted blobs at the edge after a retraction', async () => {
    retractAnswer();
    await hardDelete(1);
    await retractHardDeletes();
    await retryRetractedEdgePurges();
    expect(purged.flat()).toEqual(
      expect.arrayContaining([...getImageEdgePurgeUrls({ url: u(1), id: 1 }), BLOB])
    );
    expect(await owed(u(1))).toMatchObject({ owed: false });
  });

  // Moderation lead's ruling: the retraction is sent once per url. A failed purge is retried as a
  // purge (`edge purge retry` below), never answered with a second retraction.
  it('marks a url whose edge purge failed, and never sends its retraction again', async () => {
    retractAnswer();
    await hardDelete(1);
    purgeFails = 1;
    await retractHardDeletes();
    expect(await owed(u(1))).toMatchObject({ owed: false });
    expect(logsOf('error', 'cdn-access-hard-delete-edge-purge-failed')).toHaveLength(1);

    await sql`UPDATE "ImageCdnHardDelete" SET "nextAttemptAt" = now()`;
    await retractHardDeletes();
    expect(callsFor(u(1))).toEqual(['retract']);
  });

  it('resends exactly the urls of a hard-delete purge the CDN refused as busy', async () => {
    retractAnswer();
    await hardDelete(1);
    const refused: string[][] = [];
    const { CloudflarePurgeBusyError } = await import('~/server/cloudflare/client');
    const busy = new CloudflarePurgeBusyError([
      Object.assign(new Error('429'), { statusCode: 429 }),
    ]);
    purgeUrlsOrThrow.mockImplementationOnce(async (urls: string[]) => {
      refused.push(urls);
      throw busy;
    });
    await retractHardDeletes();
    expect(refused).toHaveLength(1);
    purged.length = 0;

    // The refused urls are not resent into the window that refused them; the queued blob is sent.
    await retryRetractedEdgePurges();
    expect(purged).toEqual([[BLOB]]);
    purged.length = 0;

    await sql`UPDATE "RetractedEdgePurgeRetry" SET "nextAttemptAt" = now()`;
    await retryRetractedEdgePurges();
    expect(purged).toEqual(refused);
    expect((await sql`SELECT 1 FROM "RetractedEdgePurgeRetry"`).rows).toEqual([]);
  });

  // Storage deletes the original first: a variant asked for while it is still in the bucket is
  // derived again after the retraction, and nothing would retract it then.
  it('waits for the storage delete of the original before retracting', async () => {
    await hardDelete(1);
    await sql`INSERT INTO "JobQueue" ("entityId", "entityType", type, data)
              VALUES (1, 'Image', 'ImageStorageDelete', ${JSON.stringify({
                url: u(1),
                attempted: true,
              })}::jsonb)`;
    await retractHardDeletes();
    expect(callsFor(u(1))).toEqual([]);
    expect(purged).toEqual([]);
    expect(await owed(u(1))).toMatchObject({ owed: true, backedOff: true, dueInDays: 0 });

    await sql`DELETE FROM "JobQueue" WHERE type = 'ImageStorageDelete'`;
    await sql`UPDATE "ImageCdnHardDelete" SET "nextAttemptAt" = now()`;
    await retractHardDeletes();
    expect(callsFor(u(1))).toEqual(['retract']);
  });

  it('purges the deleted blobs even when the image host urls fail to purge', async () => {
    retractAnswer();
    await hardDelete(1);
    purgeFails = 1;
    await retractHardDeletes();
    await retryRetractedEdgePurges();
    expect(purged.flat()).toContain(BLOB);
  });

  // Sent once: the url is marked straight after the send. A read that failed in between would leave
  // it owed, and the next run would send the retraction again.
  it('sends a retraction once when a read after it fails', async () => {
    await hardDelete(1);
    const real = dbMock.dbWrite.$queryRaw.getMockImplementation()!;
    let sent = false;
    let failed = 0;
    respond = (c) => {
      if (kind(c) === 'retract') sent = true;
      return undefined;
    };
    dbMock.dbWrite.$queryRaw.mockImplementation(((
      strings: TemplateStringsArray,
      ...v: unknown[]
    ) => {
      if (!sent || failed) return (real as (...a: unknown[]) => unknown)(strings, ...v);
      failed++;
      return Promise.reject(new Error('db blip'));
    }) as never);
    await retractHardDeletes();
    expect(failed).toBe(1);
    expect(await owed(u(1))).toMatchObject({ owed: false });

    await sql`UPDATE "ImageCdnHardDelete" SET "nextAttemptAt" = now()`;
    await retractHardDeletes();
    expect(callsFor(u(1))).toEqual(['retract']);
  });

  it('backs off only the deletes a failed attempt read, not one recorded during it', async () => {
    await hardDelete(1);
    let recordedLate = false;
    respond = async (c) => {
      if (kind(c) === 'retract' && !recordedLate) {
        recordedLate = true;
        await hardDelete(2, { url: u(1) });
      }
      return 500;
    };
    await expect(retractHardDeletes()).resolves.toMatchObject({ failed: 1 });
    const rows = await sql`SELECT "imageId", attempts, "nextAttemptAt" > now() AS "backedOff"
                           FROM "ImageCdnHardDelete" ORDER BY "imageId"`;
    expect(rows.rows).toEqual([
      { imageId: 1, attempts: 1, backedOff: true },
      { imageId: 2, attempts: 0, backedOff: false },
    ]);
  });

  it('retracts a url only a non-Image column still names, as storage deletes its object', async () => {
    await sql`ALTER TABLE "User" ADD COLUMN IF NOT EXISTS image text`;
    await sql`INSERT INTO "User" (id, image) VALUES (7701, ${u(1)}) ON CONFLICT DO NOTHING`;
    await hardDelete(1);
    await retractHardDeletes();
    expect(callsFor(u(1))).toEqual(['retract']);
  });

  // The migration keeps a delete after its retraction; the takedown path's drop takes only the
  // deletes still owed.
  it('keeps a retracted delete when the takedown path takes its url', async () => {
    await hardDelete(1);
    await retractHardDeletes();
    await recordModeratorDelete(1);
    await hardDelete(2, { url: u(1) });
    await retractHardDeletes();
    const rows = await sql`SELECT "imageId", "retractedAt" IS NOT NULL AS retracted
                           FROM "ImageCdnHardDelete" WHERE url = ${u(1)}`;
    expect(rows.rows).toEqual([{ imageId: 1, retracted: true }]);
  });

  // An owner can re-add their own key while the retraction waits for a slot; the facts are read
  // again just before the call.
  it('does not send a retraction once a live row has taken the key back', async () => {
    await hardDelete(1);
    const executeRaw = dbMock.dbWrite.$executeRaw.getMockImplementation();
    dbMock.dbWrite.$executeRaw.mockImplementation((async (...a: unknown[]) => {
      if ((a[0] as readonly string[]).join('').includes('SET "claimedUntil"'))
        await sql`INSERT INTO "Image" (id, "userId", url) VALUES (9, ${OWNER}, ${u(1)})
                  ON CONFLICT DO NOTHING`;
      return executeRaw?.(...(a as Parameters<NonNullable<typeof executeRaw>>));
    }) as never);
    await retractHardDeletes();
    expect(callsFor(u(1))).toEqual([]);
    expect(await owed(u(1))).toMatchObject({ owed: true });
  });

  it('backs a failing url off, so backed-off urls never fill the run', async () => {
    setEnv({ CDN_ACCESS_SYNC_MAX_HARD_DELETE_RETRACTS_PER_RUN: 2 });
    scripted = [500, 500, 500];
    await hardDelete(1);
    await retractHardDeletes();
    expect(await owed(u(1))).toMatchObject({ owed: true, attempts: 1, backedOff: true });

    for (const n of [2, 3]) {
      await hardDelete(n);
      await sql`UPDATE "ImageCdnHardDelete" SET "nextAttemptAt" = now() + interval '1 hour' WHERE "imageId" = ${n}`;
    }
    await hardDelete(4);
    calls.length = 0;
    await retractHardDeletes();
    expect(calls.map(kind)).toEqual(['retract']);
    expect(callsFor(u(4))).toEqual(['retract']);
  });

  // Every retraction path is bounded by attempts, as the persist retry is. A url out of attempts stays
  // owed for a human, logged and counted, never marked retracted.
  it('backs off a day at most, then gives up for a human after the last attempt', async () => {
    await hardDelete(1);
    await sql`UPDATE "ImageCdnHardDelete" SET attempts = ${PERSIST_RETRY_MAX_ATTEMPTS - 2}`;
    scripted = [500, 500, 500];
    await expect(retractHardDeletes()).resolves.toMatchObject({ failed: 1 });
    expect(await owed(u(1))).toMatchObject({
      owed: true,
      attempts: PERSIST_RETRY_MAX_ATTEMPTS - 1,
      dueInDays: 1,
    });
    expect(errorLogs('cdn-access-retraction-gave-up')).toEqual([]);

    await sql`UPDATE "ImageCdnHardDelete" SET "nextAttemptAt" = now()`;
    scripted = [500, 500, 500];
    await retractHardDeletes();
    expect(errorLogs('cdn-access-retraction-gave-up')).toEqual([
      expect.objectContaining({ path: 'hard-delete', imageKey: u(1) }),
    ]);

    await sql`UPDATE "ImageCdnHardDelete" SET "nextAttemptAt" = now()`;
    calls.length = 0;
    await expect(retractHardDeletes()).resolves.toMatchObject({ looked: 0 });
    expect(calls).toEqual([]);
    expect(await owed(u(1))).toMatchObject({ owed: true, attempts: PERSIST_RETRY_MAX_ATTEMPTS });
  });

  it('gives up once when a fresh delete shares a url already out of attempts', async () => {
    await hardDelete(1);
    await hardDelete(2, { url: u(1) });
    await sql`UPDATE "ImageCdnHardDelete"
              SET attempts = CASE WHEN "imageId" = 1 THEN ${PERSIST_RETRY_MAX_ATTEMPTS}::int
                                  ELSE ${PERSIST_RETRY_MAX_ATTEMPTS - 1}::int END`;
    scripted = [500, 500, 500];
    await retractHardDeletes();
    const rows = await sql`SELECT "imageId", attempts FROM "ImageCdnHardDelete" ORDER BY "imageId"`;
    expect(rows.rows).toEqual([
      { imageId: 1, attempts: PERSIST_RETRY_MAX_ATTEMPTS },
      { imageId: 2, attempts: PERSIST_RETRY_MAX_ATTEMPTS },
    ]);
    expect(errorLogs('cdn-access-retraction-gave-up')).toHaveLength(1);
  });

  it.each(SHORTFALLS)('leaves a hard delete owed and retries it after %s', async (_, body) => {
    retractBody = body;
    await hardDelete(1);
    await expect(retractHardDeletes()).resolves.toMatchObject({ failed: 1 });
    expect(await owed(u(1))).toMatchObject({ owed: true, attempts: 1, backedOff: true });
    expect(errorLogs('cdn-access-hard-delete-retract-shortfall')).toEqual([
      expect.objectContaining({ imageKey: u(1), attempts: 1 }),
    ]);

    retractBody = FULL_RETRACTION;
    await sql`UPDATE "ImageCdnHardDelete" SET "nextAttemptAt" = now()`;
    await retractHardDeletes();
    expect(callsFor(u(1))).toEqual(['retract', 'retract']);
    expect(await owed(u(1))).toMatchObject({ owed: false });
  });

  it('still purges the blobs a short retraction did delete', async () => {
    retractBody = { ...shortOf({ failed: 1 }), retracted: [{ variant: '450', url: BLOB }] };
    await hardDelete(1);
    await retractHardDeletes();
    await retryRetractedEdgePurges();
    expect(purged.flat()).toContain(BLOB);
    expect(await owed(u(1))).toMatchObject({ owed: true });
  });

  // 🔴 `unverified` counts successes the image server cannot confirm existed. Whoever retries on it
  // resends every retraction.
  it('marks a hard delete retracted when the only thing short is unverified deletes', async () => {
    retractBody = shortOf({ unverified: 2 });
    await hardDelete(1);
    await retractHardDeletes();
    expect(await owed(u(1))).toMatchObject({ owed: false });
    expect(errorLogs('cdn-access-hard-delete-retract-shortfall')).toEqual([]);
  });

  it('logs what the image server says it deleted', async () => {
    fetchFake.mockImplementationOnce(async (input: string, init?: { method?: string }) => {
      calls.push({ method: init?.method ?? 'GET', path: input.replace(CACHER, '') });
      return new Response(
        JSON.stringify({
          retracted: [
            { variant: 'tagged', url: 'https://blobs.test/tagged-1' },
            { variant: 'tagged', url: 'https://blobs.test/tagged-2' },
            { variant: '450' },
          ],
          notCovered: ['a', 'b'],
          publicBlobRetraction: {
            ...FULL_RETRACTION.publicBlobRetraction,
            candidates: 4,
            retracted: 3,
            unverified: 1,
          },
        }),
        { status: 200 }
      );
    });
    await hardDelete(1);
    await retractHardDeletes();
    expect(logsOf('info', 'cdn-access-retraction')).toEqual([
      expect.objectContaining({
        imageKey: u(1),
        payload: {
          requestedBy: 'hard-delete',
          candidates: 4,
          retracted: 3,
          unverified: 1,
          failed: 0,
          notRetracted: 0,
          lookupErrors: 0,
          tagged: 2,
          notCovered: 2,
          urls: ['https://blobs.test/tagged-1', 'https://blobs.test/tagged-2'],
        },
      }),
    ]);
  });

  it('records hard deletes with the flag off, and retracts them once it is on', async () => {
    hardDeletesFlag(false);
    await hardDelete(1);
    await cdnAccessSync.run({}).result;
    expect(calls).toEqual([]);
    hardDeletesFlag(true);
    await cdnAccessSync.run({}).result;
    expect(callsFor(u(1))).toEqual(['retract']);
  });

  it('holds hard-delete retractions while the image server sheds load', async () => {
    await image(2);
    await moderatorBlock(2);
    await hardDelete(1);
    scripted = [429];
    expect(await cdnAccessSync.run({}).result).toMatchObject({ hardDeletes: 'throttled' });
    expect(callsFor(u(1))).toEqual([]);
  });

  it('holds hard-delete retractions while a persist retry is shed', async () => {
    combinedOk.add(GONE);
    await sql`INSERT INTO "JobQueue" ("entityId", "entityType", type, data)
              VALUES (7, 'Image', 'ImageCdnPersistRetry',
                      ${JSON.stringify({ url: GONE, retract: true, purgeEdge: false })}::jsonb)`;
    await hardDelete(1);
    scripted = [429];
    expect(await cdnAccessSync.run({}).result).toMatchObject({
      persistRetries: { throttled: 1 },
      hardDeletes: 'throttled',
    });
    expect(callsFor(u(1))).toEqual([]);
  });

  // Moderation lead's ruling: takedowns go first. A run that deferred takedown retractions past the
  // cap spends nothing on hard deletes.
  it('holds hard-delete retractions while takedown retractions are deferred', async () => {
    setEnv({ CDN_ACCESS_SYNC_MAX_RETRACTS_PER_RUN: 1 });
    await image(2);
    await image(3);
    await moderatorBlock(2);
    await moderatorBlock(3);
    await hardDelete(1);
    expect(await cdnAccessSync.run({}).result).toMatchObject({
      deferred: 1,
      hardDeletes: 'takedowns-deferred',
    });
    expect(callsFor(u(1))).toEqual([]);
    expect(logsOf('info', 'cdn-access-hard-deletes-skipped')).toHaveLength(1);
  });

  it('keeps the state of a url still owed a retraction through the reconciler', async () => {
    await sql`INSERT INTO "ImageCdnAccess" (url, state) VALUES (${u(1)}, 'Denied')`;
    await hardDelete(1);
    await reconcileCdnAccess();
    expect(await stateOf(u(1))).toBe('Denied');
  });
});

// A takedown retraction that may have left copies behind keeps its deny, is logged, and is sent again
// by the persist retry, bounded by its attempts.
describe('takedown retraction shortfall', () => {
  const retryRow = (data: Record<string, unknown>) =>
    sql`INSERT INTO "JobQueue" ("entityId", "entityType", type, data)
        VALUES (1, 'Image', 'ImageCdnPersistRetry', ${JSON.stringify(data)}::jsonb)`;
  const retried = async () => {
    const before = calls.length;
    await retryTakedownPersists();
    return calls.slice(before).map(kind);
  };

  it.each(SHORTFALLS)('keeps the deny and sends the retraction again after %s', async (_, body) => {
    await image(1);
    await moderatorBlock(1);
    retractBody = body;
    await syncCdnAccess();
    expect(await stateOf(u(1))).toBe('Retracted');
    expect(errorLogs('cdn-access-takedown-retract-shortfall')).toEqual([
      expect.objectContaining({ imageKey: u(1) }),
    ]);
    expect(await retryRows()).toEqual([
      {
        entityId: 1,
        data: { url: u(1), retract: true, purgeEdge: true, resendRetraction: true },
      },
    ]);

    retractBody = FULL_RETRACTION;
    combinedOk.add(u(1));
    expect(await retried()).toEqual(['retract']);
    expect(await retryRows()).toEqual([]);
  });

  // 🔴 `unverified` is a success. Whoever retries on it resends every takedown retraction.
  it('queues nothing when the only thing short is unverified deletes', async () => {
    await image(1);
    await moderatorBlock(1);
    retractBody = shortOf({ unverified: 2 });
    await syncCdnAccess();
    expect(await retryRows()).toEqual([]);
    expect(errorLogs('cdn-access-takedown-retract-shortfall')).toEqual([]);
  });

  it('backs off a resend that falls short again, and gives up for a human after the last', async () => {
    await image(1);
    await moderatorBlock(1);
    await syncCdnAccess();
    combinedOk.add(u(1));
    retractBody = shortOf({ failed: 1, retracted: 1 });
    await retryRow({ url: u(1), retract: true, purgeEdge: false, resendRetraction: true });
    expect(await retryTakedownPersists()).toMatchObject({ failed: 1 });
    expect((await retryRows())[0].data).toMatchObject({ attempts: 1 });
    expect(errorLogs('takedown-persist-retry-failed')).toHaveLength(1);

    await sql`UPDATE "JobQueue" SET data = (data - 'nextAttemptAt')
                || jsonb_build_object('attempts', ${PERSIST_RETRY_MAX_ATTEMPTS - 1}::int)
              WHERE type = 'ImageCdnPersistRetry'`;
    expect(await retryTakedownPersists()).toMatchObject({ gaveUp: 1 });
    expect(errorLogs('cdn-access-retraction-shortfall-gave-up')).toEqual([
      expect.objectContaining({ path: 'takedown', imageKey: u(1) }),
    ]);
    expect((await retryRows())[0].data).toMatchObject({ gaveUpAt: expect.any(String) });
  });

  it("gives up on a hard-deleted takedown's retraction under its own path", async () => {
    combinedOk.add(GONE);
    await sql`INSERT INTO "JobQueue" ("entityId", "entityType", type, data)
              VALUES (7, 'Image', 'ImageCdnPersistRetry',
                      ${JSON.stringify({
                        url: GONE,
                        retract: true,
                        purgeEdge: false,
                        attempts: PERSIST_RETRY_MAX_ATTEMPTS - 1,
                      })}::jsonb)`;
    retractBody = shortOf({ notRetracted: 1, retracted: 1 });
    expect(await retryTakedownPersists()).toMatchObject({ gaveUp: 1 });
    expect(errorLogs('cdn-access-retraction-shortfall-gave-up')).toEqual([
      expect.objectContaining({ path: 'deleted-takedown', imageKey: GONE }),
    ]);
  });

  it("gives up on a hard-deleted takedown's retraction that keeps failing outright", async () => {
    combinedOk.add(GONE);
    await sql`INSERT INTO "JobQueue" ("entityId", "entityType", type, data)
              VALUES (7, 'Image', 'ImageCdnPersistRetry',
                      ${JSON.stringify({
                        url: GONE,
                        retract: true,
                        purgeEdge: false,
                        attempts: PERSIST_RETRY_MAX_ATTEMPTS - 1,
                      })}::jsonb)`;
    respond = (c) => (kind(c) === 'retract' ? 500 : undefined);
    expect(await retryTakedownPersists()).toMatchObject({ gaveUp: 1 });
    expect(errorLogs('cdn-access-retraction-gave-up')).toEqual([
      expect.objectContaining({ path: 'deleted-takedown', imageKey: GONE }),
    ]);
  });

  // 🔴 The resend marker widens the retry's guard only for its own rows. A retraction row without
  // it, on a url an image still uses, sends no retraction: that image was kept by its delete.
  it('a retry row without the resend marker keeps the gone-only guard', async () => {
    await image(1);
    await moderatorBlock(1);
    await syncCdnAccess();
    await retryRow({ url: u(1), retract: true, purgeEdge: false });
    expect(await retried()).toEqual(['deny']);

    combinedOk.add(u(1));
    await retryRow({ url: u(1), retract: true, purgeEdge: false, resendRetraction: true });
    expect(await retried()).toEqual(['retract']);
  });

  // 🔴 A hold that came after the short retraction caps the resend at deny, as it caps the sync.
  it('a held owner stops a resend', async () => {
    await image(1);
    await moderatorBlock(1);
    await syncCdnAccess();
    await unsentReport(OWNER);
    await retryRow({ url: u(1), retract: true, purgeEdge: false, resendRetraction: true });
    expect(await retried()).toEqual(['deny']);
  });

  it('a busy CDN purge does not hide a resend that fell short again', async () => {
    await image(1);
    await moderatorBlock(1);
    await syncCdnAccess();
    combinedOk.add(u(1));
    retractBody = shortOf({ lookupErrors: 1 });
    const { CloudflarePurgeBusyError } = await import('~/server/cloudflare/client');
    purgeUrlsOrThrow.mockImplementationOnce(async () => {
      throw new CloudflarePurgeBusyError([Object.assign(new Error('429'), { statusCode: 429 })]);
    });
    await retryRow({ url: u(1), retract: true, purgeEdge: true, resendRetraction: true });
    await retryTakedownPersists();
    const [row] = await retryRows();
    expect(row.data).toMatchObject({ retract: true, attempts: 1 });
    expect(row.data.purgeOnly).toBeUndefined();
    expect(errorLogs('takedown-persist-retry-failed')).toHaveLength(1);
  });

  it('sends no resend for a url lifted since', async () => {
    await image(1);
    await moderatorBlock(1);
    await syncCdnAccess();
    await sql`DELETE FROM "ImageCdnAccess" WHERE url = ${u(1)}`;
    await retryRow({ url: u(1), retract: true, purgeEdge: false, resendRetraction: true });
    expect(await retried()).toEqual([]);
    expect(await retryRows()).toEqual([]);
  });
});
// Every path that sends a retraction purges the blobs it deleted; the edge caches them past their own
// headers.
describe('takedown retractions purge the blobs they deleted', () => {
  const BLOB = 'https://blobs.example/file/public/BLOB1.jpg';
  const retractAnswer = () =>
    fetchFake.mockImplementationOnce(async (input: string, init?: { method?: string }) => {
      calls.push({ method: init?.method ?? 'GET', path: input.replace(CACHER, '') });
      return new Response(
        JSON.stringify({
          retracted: [{ variant: '450', url: BLOB }],
          publicBlobRetraction: {
            ...FULL_RETRACTION.publicBlobRetraction,
            candidates: 1,
            retracted: 1,
          },
        }),
        { status: 200 }
      );
    });

  // A 503 partial failure that deleted BLOB; the retry that follows names nothing.
  const partialAnswer = () =>
    fetchFake.mockImplementationOnce(async (input: string, init?: { method?: string }) => {
      calls.push({ method: init?.method ?? 'GET', path: input.replace(CACHER, '') });
      return new Response(
        JSON.stringify({
          retracted: [{ variant: '450', url: BLOB }],
          publicBlobRetraction: { ...FULL_RETRACTION.publicBlobRetraction, failed: 1 },
        }),
        { status: 503 }
      );
    });

  it('the sync purges the blobs a partial-failure answer deleted', async () => {
    partialAnswer();
    await image(1);
    await moderatorBlock(1);
    await syncCdnAccess();
    expect(purged.flat()).toContain(BLOB);
  });

  it("a hard-deleted takedown's retry purges the blobs a partial-failure answer deleted", async () => {
    combinedOk.add(GONE);
    await sql`INSERT INTO "JobQueue" ("entityId", "entityType", type, data)
              VALUES (7, 'Image', 'ImageCdnPersistRetry',
                      ${JSON.stringify({ url: GONE, retract: true, purgeEdge: false })}::jsonb)`;
    partialAnswer();
    await retryTakedownPersists();
    await retryRetractedEdgePurges();
    expect(purged.flat()).toContain(BLOB);
  });

  it("the sync purges a moderator takedown's deleted blobs", async () => {
    retractAnswer();
    await image(1);
    await moderatorBlock(1);
    await syncCdnAccess();
    expect(callsFor(u(1))).toEqual(['retract']);
    // Once: the persist that follows the retraction is a deny, which names no blobs.
    expect(purged.filter((urls) => urls.includes(BLOB))).toHaveLength(1);
    expect(await stateOf(u(1))).toBe('Retracted');
  });

  it("a hard-deleted takedown's retried retraction purges its deleted blobs", async () => {
    combinedOk.add(GONE);
    await sql`INSERT INTO "JobQueue" ("entityId", "entityType", type, data)
              VALUES (7, 'Image', 'ImageCdnPersistRetry',
                      ${JSON.stringify({ url: GONE, retract: true, purgeEdge: false })}::jsonb)`;
    retractAnswer();
    expect(await retryTakedownPersists()).toMatchObject({ sent: 1 });
    await retryRetractedEdgePurges();
    expect(purged).toEqual([[BLOB]]);
    expect(await retryRows()).toEqual([]);
  });

  it('a failed blob purge leaves the takedown standing and queues no retry', async () => {
    retractAnswer();
    await image(1);
    await moderatorBlock(1);
    // The image host purge lands; the blob purge is refused.
    purgeUrlsOrThrow
      .mockImplementationOnce(async (urls: string[]) => void purged.push(urls))
      .mockImplementationOnce(async () => {
        throw new Error('purge refused');
      });
    await syncCdnAccess();
    expect(await stateOf(u(1))).toBe('Retracted');
    expect(await retryRows()).toEqual([]);
    expect(errorLogs('cdn-access-takedown-edge-purge-failed')).toHaveLength(1);
  });
});

describe('edge purge retry', () => {
  const busyError = async () => {
    const { CloudflarePurgeBusyError } = await import('~/server/cloudflare/client');
    return new CloudflarePurgeBusyError([Object.assign(new Error('429'), { statusCode: 429 })]);
  };
  const queued = async () =>
    (await sql`SELECT "imageKey", urls, "by", attempts FROM "RetractedEdgePurgeRetry" ORDER BY id`)
      .rows as { imageKey: string; urls: string[]; by: string; attempts: number }[];

  it('stops the run at a busy answer, which costs the refused row no attempt', async () => {
    await sql`INSERT INTO "RetractedEdgePurgeRetry" ("imageKey", urls, "by")
              VALUES ('a', ARRAY['https://a.example/1'], 'takedown'),
                     ('b', ARRAY['https://b.example/1'], 'takedown')`;
    const busy = await busyError();
    purgeUrlsOrThrow.mockImplementationOnce(async () => {
      throw busy;
    });
    expect(await retryRetractedEdgePurges()).toMatchObject({ failed: 1, purged: 0, busy: true });
    expect(purgeUrlsOrThrow).toHaveBeenCalledTimes(1);
    expect((await queued()).map((r) => r.attempts)).toEqual([0, 0]);

    // The refused row waits; the other is due at once.
    await retryRetractedEdgePurges();
    expect(purged).toEqual([['https://b.example/1']]);
  });

  it('sends each queued purge once when two runs overlap', async () => {
    await sql`INSERT INTO "RetractedEdgePurgeRetry" ("imageKey", urls, "by")
              VALUES ('a', ARRAY['/a'], 'takedown'), ('b', ARRAY['/b'], 'takedown')`;
    await Promise.all([retryRetractedEdgePurges(), retryRetractedEdgePurges()]);
    expect(purged.flat().sort()).toEqual(['/a', '/b']);
  });

  it('never throws when a failed purge cannot be queued', async () => {
    const { purgeRetractedEdge } = await import('~/server/services/retracted-edge-purge');
    purgeFails = 1;
    await sql`ALTER TABLE "RetractedEdgePurgeRetry" RENAME TO "RetractedEdgePurgeRetryGone"`;
    try {
      await expect(purgeRetractedEdge('a', ['/a'], 'takedown')).resolves.toBe(false);
    } finally {
      await sql`ALTER TABLE "RetractedEdgePurgeRetryGone" RENAME TO "RetractedEdgePurgeRetry"`;
    }
    expect(errorLogs('cdn-access-takedown-edge-purge-not-queued')).toHaveLength(1);
  });

  it("ends only the failing host's turn at any other failure", async () => {
    await sql`INSERT INTO "RetractedEdgePurgeRetry" ("imageKey", urls, "by")
              VALUES ('a', ARRAY['https://a.example/1'], 'takedown'),
                     ('a', ARRAY['https://a.example/2'], 'hard-delete'),
                     ('b', ARRAY['https://b.example/1'], 'takedown')`;
    purgeFails = 1;
    expect(await retryRetractedEdgePurges()).toMatchObject({ failed: 1, purged: 1 });
    expect(purged).toEqual([['https://b.example/1']]);
    expect((await queued()).map((r) => r.attempts)).toEqual([1, 0]);
  });

  it('requeues only the batches a partly failed purge left unpurged', async () => {
    const { CloudflarePurgeBusyError } = await import('~/server/cloudflare/client');
    purgeUrlsOrThrow.mockImplementationOnce(async () => {
      throw Object.assign(
        new CloudflarePurgeBusyError([Object.assign(new Error('429'), { statusCode: 429 })]),
        { unpurged: ['/b'] }
      );
    });
    const { purgeRetractedEdge } = await import('~/server/services/retracted-edge-purge');
    await purgeRetractedEdge('a', ['/a', '/b'], 'takedown');
    expect((await queued()).map((r) => r.urls)).toEqual([['/b']]);
  });

  it('sends at most the cap a run', async () => {
    await sql`INSERT INTO "RetractedEdgePurgeRetry" ("imageKey", urls, "by")
              VALUES ('a', ARRAY['/a'], 'takedown'), ('b', ARRAY['/b'], 'takedown')`;
    await retryRetractedEdgePurges({ maxUrls: 1 });
    expect(purged).toEqual([['/a']]);
  });

  it('narrows a retried row to what its failed resend left unpurged', async () => {
    await sql`INSERT INTO "RetractedEdgePurgeRetry" ("imageKey", urls, "by")
              VALUES ('a', ARRAY['/a', '/b'], 'takedown')`;
    purgeUrlsOrThrow.mockImplementationOnce(async () => {
      throw Object.assign(new Error('purge failed'), { unpurged: ['/b', '/elsewhere'] });
    });
    await retryRetractedEdgePurges();
    // Never widened: a url the row did not hold is not added.
    expect((await queued()).map((r) => r.urls)).toEqual([['/b']]);
  });

  // Never before five failed resends.
  it('gives up only past the window and after five failed resends, with one error log', async () => {
    await sql`INSERT INTO "RetractedEdgePurgeRetry" ("imageKey", urls, "by", attempts, "createdAt")
              VALUES ('a', ARRAY['https://a.example/1'], 'hard-delete', 3, now() - interval '49 hours')`;
    purgeFails = 2;
    expect(await retryRetractedEdgePurges()).toMatchObject({ failed: 1, gaveUp: 0 });
    await sql`UPDATE "RetractedEdgePurgeRetry" SET "nextAttemptAt" = now()`;
    expect(await retryRetractedEdgePurges()).toMatchObject({ failed: 0, gaveUp: 1 });
    expect(errorLogs('cdn-access-hard-delete-edge-purge-gave-up')).toMatchObject([
      { imageKey: 'a', payload: { host: 'a.example' } },
    ]);
    expect(await queued()).toEqual([]);
  });

  // Moderation lead's ruling: a row queued while the job was off (flag, Flipt or job outage) is
  // never dropped before one real resend. Do not give up on age alone.
  it('resends a purge past its window that was never retried, instead of dropping it', async () => {
    await sql`INSERT INTO "RetractedEdgePurgeRetry" ("imageKey", urls, "by", "createdAt")
              VALUES ('a', ARRAY['/a'], 'takedown', now() - interval '49 hours')`;
    expect(await retryRetractedEdgePurges()).toMatchObject({ purged: 1, gaveUp: 0 });
    expect(purged).toEqual([['/a']]);
    expect(await queued()).toEqual([]);
  });

  it('never gives up on a purge that only met busy answers', async () => {
    await sql`INSERT INTO "RetractedEdgePurgeRetry" ("imageKey", urls, "by", attempts, "createdAt")
              VALUES ('a', ARRAY['/a'], 'takedown', 4, now() - interval '49 hours')`;
    const busy = await busyError();
    purgeUrlsOrThrow.mockImplementationOnce(async () => {
      throw busy;
    });
    expect(await retryRetractedEdgePurges()).toMatchObject({ gaveUp: 0 });
    expect(await queued()).toHaveLength(1);
  });

  it('keeps every row of a refused joined request, and later gets past the one bad url', async () => {
    await sql`INSERT INTO "RetractedEdgePurgeRetry" ("imageKey", urls, "by")
              SELECT 'k' || n, ARRAY['https://a.example/' || n], 'takedown'
              FROM generate_series(1, 5) n`;
    const bad = 'https://a.example/1';
    purgeUrlsOrThrow.mockImplementation(async (urls: string[]) => {
      if (urls.includes(bad)) throw new Error('refused');
      purged.push(urls);
    });
    await retryRetractedEdgePurges();
    expect((await queued()).map((r) => r.attempts)).toEqual([1, 1, 1, 1, 1]);
    for (let run = 0; run < 6; run++) {
      await sql`UPDATE "RetractedEdgePurgeRetry" SET "nextAttemptAt" = now()
                WHERE urls <> ARRAY[${bad}] OR attempts < 4`;
      await retryRetractedEdgePurges();
    }
    expect((await queued()).map((r) => r.urls)).toEqual([[bad]]);
  });

  it('keeps a share of the requests for retention deletes when many rows go alone', async () => {
    await sql`INSERT INTO "RetractedEdgePurgeRetry" ("imageKey", urls, "by", attempts)
              SELECT 'k' || n, ARRAY['https://h' || n || '.example/1'], b, 3
              FROM generate_series(1, 60) n, unnest(ARRAY['takedown', 'retention']) b`;
    await retryRetractedEdgePurges();
    expect(purged).toHaveLength(50);
    expect((await queued()).filter((r) => r.by === 'retention')).toHaveLength(40);
  });

  it('gives the whole run to takedowns when nothing else waits', async () => {
    await sql`INSERT INTO "RetractedEdgePurgeRetry" ("imageKey", urls, "by")
              SELECT 'k' || n, ARRAY['https://a.example/' || n], 'takedown'
              FROM generate_series(1, 30) n`;
    await retryRetractedEdgePurges({ maxUrls: 20 });
    expect(purged.flat()).toHaveLength(20);
  });

  it('sends takedowns and any unknown kind, then hard deletes, then retention deletes, spaced out and by path', async () => {
    await sql`INSERT INTO "RetractedEdgePurgeRetry" ("imageKey", urls, "by")
              VALUES ('d', ARRAY['/d'], 'later-version'), ('c', ARRAY['/c'], 'retention'),
                     ('b', ARRAY['/b'], 'hard-delete'), ('a', ARRAY['/a'], 'takedown-retry')`;
    await retryRetractedEdgePurges();
    expect(purged.map((urls) => [...urls].sort())).toEqual([['/a', '/d'], ['/b'], ['/c']]);
    for (const [, options] of purgeUrlsOrThrow.mock.calls as unknown as [string[], unknown][])
      expect(options).toMatchObject({ filesByPath: true, spacingMs: 1000 });
  });

  it('ends 50 seconds into the job run, and always gets 10', async () => {
    await sql`INSERT INTO "RetractedEdgePurgeRetry" ("imageKey", urls, "by")
              SELECT 'k' || n, ARRAY['https://h' || n || '.example/1'], 'takedown'
              FROM generate_series(1, 200) n`;
    // A fresh module has met no busy answer yet.
    vi.resetModules();
    const fresh = await import('~/server/services/retracted-edge-purge');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    await fresh.retryRetractedEdgePurges({ busySince: Date.now() - 30_000 });
    expect(purged).toHaveLength(20);
    purged.length = 0;
    await fresh.retryRetractedEdgePurges({ busySince: Date.now() - 300_000 });
    clock.mockRestore();
    expect(purged).toHaveLength(10);
  });

  it('starts no send after that when the CDN is slow', async () => {
    await sql`INSERT INTO "RetractedEdgePurgeRetry" ("imageKey", urls, "by")
              SELECT 'k' || n, ARRAY['https://h' || n || '.example/1'], 'takedown'
              FROM generate_series(1, 200) n`;
    const start = Date.now();
    let late = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => start + late);
    purgeUrlsOrThrow.mockImplementation(async (urls: string[]) => {
      late += 4_900;
      purged.push(urls);
    });
    try {
      await retryRetractedEdgePurges();
    } finally {
      clock.mockRestore();
    }
    expect(purged).toHaveLength(11);
  });

  it('logs a cap above what a run can send, once', async () => {
    setEnv({ EDGE_PURGE_QUEUE_MAX_URLS_PER_RUN: 9000 });
    await retryRetractedEdgePurges();
    await retryRetractedEdgePurges();
    expect(logsOf('warning', 'edge-purge-queue-cap-config')).toMatchObject([
      { payload: { setting: 9000, max: 5000 } },
    ]);
  });

  it.each([
    ['1 hour', 'info', 60],
    ['49 hours', 'error', 49 * 60],
  ])('logs how much waits and since when, %s old as %s', async (age, type, oldestMinutes) => {
    await sql`INSERT INTO "RetractedEdgePurgeRetry" ("imageKey", urls, "by", "createdAt", "nextAttemptAt")
              VALUES ('a', ARRAY['/a'], 'takedown', now() - ${age}::interval, now() + interval '1 hour')`;
    await retryRetractedEdgePurges();
    expect(logsOf(type, 'cdn-access-edge-purge-backlog')).toMatchObject([
      { payload: { waiting: 1, oldestMinutes } },
    ]);
  });

  it('keeps a young row however often it failed', async () => {
    await sql`INSERT INTO "RetractedEdgePurgeRetry" ("imageKey", urls, "by", attempts, "createdAt")
              VALUES ('a', ARRAY['/a'], 'takedown', 20, now() - interval '47 hours')`;
    purgeFails = 1;
    expect(await retryRetractedEdgePurges()).toMatchObject({ failed: 1, gaveUp: 0 });
    expect(await queued()).toHaveLength(1);
  });

  it('sends rows that never failed ahead of rows that go alone', async () => {
    await sql`INSERT INTO "RetractedEdgePurgeRetry" ("imageKey", urls, "by", attempts)
              SELECT 'old' || n, ARRAY['https://a' || n || '.example/1'], 'takedown', 3
              FROM generate_series(1, 30) n`;
    await sql`INSERT INTO "RetractedEdgePurgeRetry" ("imageKey", urls, "by")
              VALUES ('new', ARRAY['https://z.example/1'], 'takedown')`;
    await retryRetractedEdgePurges();
    expect(purged[0]).toEqual(['https://z.example/1']);
  });

  it("joins a host's rows again once one that went alone is purged", async () => {
    await sql`INSERT INTO "RetractedEdgePurgeRetry" ("imageKey", urls, "by", attempts)
              SELECT 'k' || n, ARRAY['https://a.example/' || n], 'takedown', 4
              FROM generate_series(1, 100) n`;
    await retryRetractedEdgePurges();
    expect(purged.map((urls) => urls.length)).toEqual([1, 99]);
    expect(await queued()).toEqual([]);
  });

  it('never charges or gives up rows refused together after one that went alone is purged', async () => {
    await sql`INSERT INTO "RetractedEdgePurgeRetry" ("imageKey", urls, "by", attempts, "createdAt")
              SELECT 'k' || n, ARRAY['https://a.example/' || n], 'takedown', 4,
                now() - interval '49 hours' + n * interval '1 second'
              FROM generate_series(1, 5) n`;
    purgeUrlsOrThrow.mockImplementation(async (urls: string[]) => {
      if (urls.includes('https://a.example/3')) throw new Error('refused');
      purged.push(urls);
    });
    expect(await retryRetractedEdgePurges()).toMatchObject({ purged: 1, gaveUp: 0 });
    expect((await queued()).map((r) => r.attempts)).toEqual([4, 4, 4, 4]);
    for (let run = 0; run < 3; run++) {
      await sql`UPDATE "RetractedEdgePurgeRetry" SET "nextAttemptAt" = now()`;
      await retryRetractedEdgePurges();
    }
    expect(purged.flat().sort()).toEqual([1, 2, 4, 5].map((n) => `https://a.example/${n}`));
    expect(errorLogs('cdn-access-takedown-edge-purge-gave-up')).toHaveLength(1);
  });

  it('keeps a share of the time for later groups when each send is slow', async () => {
    await sql`INSERT INTO "RetractedEdgePurgeRetry" ("imageKey", urls, "by")
              SELECT b || n, ARRAY['https://' || b || '.example/' || n], b
              FROM generate_series(1, 3000) n, unnest(ARRAY['takedown', 'hard-delete', 'retention']) b
              WHERE b = 'takedown' OR n <= 10`;
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    purgeUrlsOrThrow.mockImplementation(async (urls: string[]) => {
      purged.push(urls);
      now += Math.ceil(urls.length / 100) * 3000;
    });
    try {
      await retryRetractedEdgePurges({ maxUrls: 5000 });
    } finally {
      clock.mockRestore();
    }
    const sent = (host: string) => purged.flat().filter((url) => url.includes(host)).length;
    expect([sent('hard-delete'), sent('retention')]).toEqual([10, 10]);
  });

  it("does not hold up a host's later groups for one refused row", async () => {
    await sql`INSERT INTO "RetractedEdgePurgeRetry" ("imageKey", urls, "by", attempts)
              VALUES ('bad', ARRAY['https://a.example/bad'], 'hard-delete', 3),
                     ('good', ARRAY['https://a.example/good'], 'later-version', 0)`;
    purgeUrlsOrThrow.mockImplementation(async (urls: string[]) => {
      if (urls.includes('https://a.example/bad')) throw new Error('refused');
      purged.push(urls);
    });
    await retryRetractedEdgePurges();
    expect(purged).toEqual([['https://a.example/good']]);
  });

  it('sends a row alone in each group, whatever an earlier group of its host showed', async () => {
    await sql`INSERT INTO "RetractedEdgePurgeRetry" ("imageKey", urls, "by", attempts)
              VALUES ('a', ARRAY['https://a.example/1'], 'takedown', 3),
                     ('b', ARRAY['https://a.example/bad'], 'hard-delete', 3),
                     ('c', ARRAY['https://a.example/2'], 'hard-delete', 3)`;
    purgeUrlsOrThrow.mockImplementation(async (urls: string[]) => {
      if (urls.includes('https://a.example/bad')) throw new Error('refused');
      purged.push(urls);
    });
    await retryRetractedEdgePurges();
    expect((await queued()).map((r) => r.attempts)).toContain(4);
    await retryRetractedEdgePurges();
    expect(purged.flat()).toContain('https://a.example/2');
  });

  it('sends fewer urls at a time near the end of the run', async () => {
    await sql`INSERT INTO "RetractedEdgePurgeRetry" ("imageKey", urls, "by")
              SELECT 'k' || n, ARRAY['https://a.example/' || n], 'takedown'
              FROM generate_series(1, 1000) n`;
    vi.resetModules();
    const fresh = await import('~/server/services/retracted-edge-purge');
    await fresh.retryRetractedEdgePurges({ maxUrls: 5000, busySince: Date.now() - 300_000 });
    expect(Math.max(...purged.map((urls) => urls.length))).toBe(200);
  });

  it('drains while the sync is switched off', async () => {
    await sql`INSERT INTO "RetractedEdgePurgeRetry" ("imageKey", urls, "by")
              VALUES ('a', ARRAY['/a'], 'later-version')`;
    isFlipt.mockImplementation(async () => false);
    try {
      expect(await cdnAccessSync.run({}).result).toMatchObject({ reason: 'flag-off' });
    } finally {
      isFlipt.mockImplementation(async () => true);
    }
    expect(purged).toEqual([['/a']]);
  });

  it('sends nothing when an earlier purge of the same job run was refused as busy', async () => {
    await sql`INSERT INTO "RetractedEdgePurgeRetry" ("imageKey", urls, "by")
              VALUES ('a', ARRAY['/a'], 'takedown')`;
    await image(1);
    await moderatorBlock(1);
    const busy = await busyError();
    purgeUrlsOrThrow.mockImplementationOnce(async () => {
      throw busy;
    });
    await cdnAccessSync.run({}).result;
    expect(purged.flat()).not.toContain('/a');
    expect((await queued()).map((r) => r.imageKey)).toEqual(['a']);
  });

  it('drains even when an earlier step of the job throws, and the run still fails', async () => {
    await sql`INSERT INTO "RetractedEdgePurgeRetry" ("imageKey", urls, "by")
              VALUES ('a', ARRAY['/a'], 'takedown')`;
    await sql`ALTER TABLE "JobQueue" RENAME TO "JobQueueGone"`;
    try {
      await expect(cdnAccessSync.run({}).result).rejects.toThrow();
    } finally {
      await sql`ALTER TABLE "JobQueueGone" RENAME TO "JobQueue"`;
    }
    expect(purged).toEqual([['/a']]);
    expect(await queued()).toEqual([]);
  });
});

describe('the hosts to purge for a public blob', () => {
  const HOSTS = ['one.example', 'two.example', 'three.example'];
  const path = (url: string) => `/file/public/${url}.jpg?v=1`;
  const on = (host: string, url: string) => `https://${host}${path(url)}`;
  const queued = async () =>
    (await sql`SELECT "imageKey", urls, "by" FROM "RetractedEdgePurgeRetry" ORDER BY id`).rows as {
      imageKey: string;
      urls: string[];
      by: string;
    }[];

  beforeEach(() => {
    setEnv({ PUBLIC_BLOB_PURGE_HOSTS: HOSTS.join(','), EDGE_PURGE_QUEUE_MAX_URLS_PER_RUN: 200 });
    // Each retraction names one blob of its own, on the first host.
    fetchFake.mockImplementation(async (input: string, init?: { method?: string }) => {
      const call = { method: init?.method ?? 'GET', path: input.replace(CACHER, '') };
      calls.push(call);
      const key = new URL(input).searchParams.get('imageKey')!;
      const body =
        kind(call) === 'retract'
          ? { ...FULL_RETRACTION, retracted: [{ variant: '450', url: on(HOSTS[0], key) }] }
          : {};
      return new Response(JSON.stringify(body), { status: 200 });
    });
  });
  afterEach(() => {
    setEnv({ PUBLIC_BLOB_PURGE_HOSTS: undefined });
    fetchFake.mockReset();
  });

  const takeDown = async (id: number) => {
    await image(id, { userId: OTHER_OWNER });
    await moderatorBlock(id);
  };
  const deleteByModerator = async (from: number, count: number, retention = true) => {
    await sql`SELECT count(queue_cdn_access_sync(n, 'Image', jsonb_build_object(
          'url', '00000000-0000-4000-8000-' || lpad(n::text, 12, '0'),
          'userId', ${OWNER}::int, 'moderatorDelete', true, 'csamReview', false)))
        FROM generate_series(${from}::int, ${from + count - 1}::int) n`;
    if (retention) await markRetention(from, count);
  };

  it('purges a deleted blob on every configured host in the same job run', async () => {
    await takeDown(1);
    await cdnAccessSync.run({}).result;
    for (const host of HOSTS) expect(purged).toContainEqual([on(host, u(1))]);
    expect(purgeUrlsOrThrow).toHaveBeenCalledWith([on(HOSTS[0], u(1))], {
      filesByPath: true,
      spacingMs: 200,
    });
    // The image host urls go by url, and the queue is empty.
    expect(purged).toHaveLength(HOSTS.length + 1);
    expect(await queued()).toEqual([]);
  });

  it.each(['takedown', 'deletion'])(
    'purges the urls in a partly failed %s answer',
    async (kindOf) => {
      fetchFake.mockImplementationOnce(async (input: string, init?: { method?: string }) => {
        calls.push({ method: init?.method ?? 'GET', path: input.replace(CACHER, '') });
        const body = {
          publicBlobRetraction: { ...FULL_RETRACTION.publicBlobRetraction, failed: 1 },
          retracted: [{ variant: '450', url: on(HOSTS[0], 'partial') }],
        };
        return new Response(JSON.stringify(body), { status: 503 });
      });
      if (kindOf === 'takedown') await takeDown(1);
      else await deleteByModerator(1, 1);
      await syncCdnAccess();
      expect(purged.flat().includes(on(HOSTS[0], 'partial'))).toBe(kindOf === 'takedown');
      expect(new Set((await queued()).map((r) => r.by))).toEqual(
        new Set([kindOf === 'takedown' ? 'takedown' : 'retention'])
      );
      await retryRetractedEdgePurges();
      expect(callsFor(u(1))).toEqual(['retract', 'retract']);
      for (const host of HOSTS) expect(purged.flat()).toContain(on(host, 'partial'));
    }
  );

  it('keeps only the failing host queued', async () => {
    await takeDown(1);
    purgeUrlsOrThrow.mockImplementation(async (urls: string[]) => {
      if (urls[0].includes(HOSTS[1])) throw new Error('refused');
      purged.push(urls);
    });
    await cdnAccessSync.run({}).result;
    expect(purged).toContainEqual([on(HOSTS[0], u(1))]);
    expect(purged).toContainEqual([on(HOSTS[2], u(1))]);
    expect((await queued()).map((r) => r.urls)).toEqual([[on(HOSTS[1], u(1))]]);
  });

  it('loses no host to a busy answer on one', async () => {
    await takeDown(1);
    const { CloudflarePurgeBusyError } = await import('~/server/cloudflare/client');
    purgeUrlsOrThrow.mockImplementation(async (urls: string[]) => {
      if (urls[0].includes(HOSTS[1])) throw new CloudflarePurgeBusyError([]);
      purged.push(urls);
    });
    await cdnAccessSync.run({}).result;
    expect((await queued()).map((r) => r.urls[0]).sort()).toEqual(
      [on(HOSTS[1], u(1)), on(HOSTS[2], u(1))].sort()
    );
  });

  it.each([
    ['a whole answer', 200, {}, 'takedown-retry'],
    ['a partly failed one', 503, {}, 'takedown-retry'],
    ["a retention delete's", 200, { retention: true }, 'retention'],
  ])("queues a retried retraction's urls as what it was, on %s", async (_, status, mark, by) => {
    combinedOk.add(GONE);
    await sql`INSERT INTO "JobQueue" ("entityId", "entityType", type, data)
              VALUES (7, 'Image', 'ImageCdnPersistRetry',
                      ${JSON.stringify({
                        url: GONE,
                        retract: true,
                        purgeEdge: false,
                        ...mark,
                      })}::jsonb)`;
    fetchFake.mockImplementationOnce(async (input: string, init?: { method?: string }) => {
      calls.push({ method: init?.method ?? 'GET', path: input.replace(CACHER, '') });
      const body = {
        ...FULL_RETRACTION,
        retracted: [{ variant: '450', url: on(HOSTS[0], 'x') }],
      };
      return new Response(JSON.stringify(body), { status });
    });
    await retryTakedownPersists();
    expect(purged).toEqual([]);
    const rows = (await queued()).filter((r) => r.urls[0].endsWith(path('x')));
    expect(rows.map((r) => r.by)).toEqual(HOSTS.map(() => by));
  });

  it.each([200, 503])(
    'keeps the mark of a retention delete on the retry of a retraction that fell short, its persist answered %i',
    async (persist) => {
      await deleteByModerator(1, 1);
      await deleteByModerator(2, 1, false);
      fetchFake.mockImplementation(async (input: string, init?: { method?: string }) => {
        const call = { method: init?.method ?? 'GET', path: input.replace(CACHER, '') };
        calls.push(call);
        const body =
          kind(call) === 'retract'
            ? { publicBlobRetraction: { ...FULL_RETRACTION.publicBlobRetraction, failed: 1 } }
            : {};
        return new Response(JSON.stringify(body), { status: isPersist(call) ? persist : 200 });
      });
      await syncCdnAccess();
      expect((await retryRows()).map((r) => [r.entityId, r.data.retention])).toEqual([
        [1, true],
        [2, undefined],
      ]);
    }
  );

  it.each([
    [{ retention: true }, { retention: true as const }, true],
    [{ retention: true }, {}, undefined],
    [{}, { retention: true as const }, undefined],
  ])('merges a retry marked %j with one marked %j', async (earlier, later, mark) => {
    const { queueTakedownPersistRetry } = await import('~/server/services/cdn-access.service');
    const row = { imageId: 7, url: GONE, retract: true, purgeEdge: false };
    await sql`INSERT INTO "JobQueue" ("entityId", "entityType", type, data)
              VALUES (7, 'Image', 'ImageCdnPersistRetry',
                      ${JSON.stringify({ url: GONE, retract: true, ...earlier })}::jsonb)`;
    await queueTakedownPersistRetry({ ...row, ...later });
    expect((await retryRows())[0].data.retention).toBe(mark);
  });

  it('purges for some retention deletes while more retries wait than a run may purge for', async () => {
    for (let id = 1; id <= 40; id++) {
      combinedOk.add(u(id));
      const retention = id > 30 ? { retention: true } : {};
      await sql`INSERT INTO "JobQueue" ("entityId", "entityType", type, data, "createdAt")
                VALUES (${id}, 'Image', 'ImageCdnPersistRetry',
                        ${JSON.stringify({
                          url: u(id),
                          retract: true,
                          purgeEdge: true,
                          ...retention,
                        })}::jsonb, now() - ${41 - id} * interval '1 minute')`;
    }
    await retryTakedownPersists();
    const done = [...Array(40)].map((_, i) => i + 1).filter((id) => persistsFor(u(id)).length);
    expect(done).toEqual([...Array.from({ length: 12 }, (_, i) => i + 1), 31, 32, 33]);
  });

  it('resends a retraction while more deny retries wait than a run may purge for', async () => {
    for (let id = 1; id <= 21; id++) {
      combinedOk.add(u(id));
      if (id <= 20)
        await sql`INSERT INTO "ImageCdnAccess" (url, state) VALUES (${u(id)}, 'Retracted')`;
      await sql`INSERT INTO "JobQueue" ("entityId", "entityType", type, data)
                VALUES (${id}, 'Image', 'ImageCdnPersistRetry',
                        ${JSON.stringify({
                          url: u(id),
                          retract: id === 21,
                          purgeEdge: true,
                        })}::jsonb)`;
    }
    await retryTakedownPersists();
    expect(persistsFor(u(21))).toHaveLength(1);
    expect(calls.filter(isPersist)).toHaveLength(15);
    // The denies stand on retractions from before this test.
    calls.length = 0;
  });

  it('reads a retention retry behind a full batch of others', async () => {
    for (const [from, to, mark] of [
      [1, 10, {}],
      [11, 11, { retention: true }],
    ] as const)
      for (let id = from; id <= to; id++) {
        combinedOk.add(u(id));
        await sql`INSERT INTO "JobQueue" ("entityId", "entityType", type, data)
                  VALUES (${id}, 'Image', 'ImageCdnPersistRetry',
                          ${JSON.stringify({
                            url: u(id),
                            retract: true,
                            purgeEdge: false,
                            ...mark,
                          })}::jsonb)`;
      }
    await retryTakedownPersists({ limit: 5 });
    expect(persistsFor(u(11))).toHaveLength(1);
  });

  it('sends the image host urls as given', async () => {
    const { purgeRetractedEdge } = await import('~/server/services/retracted-edge-purge');
    await purgeRetractedEdge('a', ['https://image.example/k.jpeg'], 'hard-delete');
    expect(purged).toEqual([['https://image.example/k.jpeg']]);
    expect(await queued()).toEqual([]);
  });

  it("works other retries ahead of a retention delete's", async () => {
    for (const [id, mark] of [
      [7, { retention: true }],
      [8, {}],
    ] as const) {
      combinedOk.add(u(id));
      await sql`INSERT INTO "JobQueue" ("entityId", "entityType", type, data, "createdAt")
                VALUES (${id}, 'Image', 'ImageCdnPersistRetry',
                        ${JSON.stringify({
                          url: u(id),
                          retract: true,
                          purgeEdge: false,
                          ...mark,
                        })}::jsonb,
                        now() - ${id === 7 ? '2 hours' : '1 hour'}::interval)`;
    }
    await retryTakedownPersists({ limit: 1 });
    expect(persistsFor(u(8))).toHaveLength(1);
    expect(persistsFor(u(7))).toEqual([]);
  });

  it('sends nothing more in a run once a blob purge was refused as busy', async () => {
    await takeDown(1);
    const { CloudflarePurgeBusyError } = await import('~/server/cloudflare/client');
    purgeUrlsOrThrow.mockImplementation(async (urls: string[]) => {
      if (urls[0] === on(HOSTS[0], u(1))) throw new CloudflarePurgeBusyError([]);
      purged.push(urls);
    });
    await cdnAccessSync.run({}).result;
    expect(purged.flat().filter((url) => url.includes('/file/'))).toEqual([]);
    expect(await queued()).toHaveLength(HOSTS.length);
  });

  it('purges by url, and logs, a url that names no file', async () => {
    const { purgeRetractedBlobs } = await import('~/server/services/retracted-edge-purge');
    const url = `https://${HOSTS[0]}/file/public/`;
    await purgeRetractedBlobs('a', [url], 'takedown');
    expect(purged).toEqual([[url]]);
    expect(errorLogs('public-blob-purge-no-path')).toMatchObject([{ payload: { urls: [url] } }]);
  });

  it('sends the other hosts once when they cannot be queued', async () => {
    const { purgeRetractedBlobs } = await import('~/server/services/retracted-edge-purge');
    await sql`ALTER TABLE "RetractedEdgePurgeRetry" RENAME TO "RetractedEdgePurgeRetryGone"`;
    try {
      await purgeRetractedBlobs('a', [on(HOSTS[0], 'a')], 'takedown');
    } finally {
      await sql`ALTER TABLE "RetractedEdgePurgeRetryGone" RENAME TO "RetractedEdgePurgeRetry"`;
    }
    expect(purged.flat().sort()).toEqual(HOSTS.map((host) => on(host, 'a')).sort());
    expect(errorLogs('cdn-access-takedown-edge-purge-not-queued')).toHaveLength(1);
  });

  it('sends every host once when none can be queued, whichever fails', async () => {
    const { purgeRetractedBlobs } = await import('~/server/services/retracted-edge-purge');
    purgeUrlsOrThrow.mockImplementation(async (urls: string[]) => {
      if (urls[0].includes(HOSTS[1])) throw new Error('refused');
      purged.push(urls);
    });
    await sql`ALTER TABLE "RetractedEdgePurgeRetry" RENAME TO "RetractedEdgePurgeRetryGone"`;
    try {
      expect(await purgeRetractedBlobs('a', [on(HOSTS[0], 'a')], 'hard-delete')).toBe(false);
    } finally {
      await sql`ALTER TABLE "RetractedEdgePurgeRetryGone" RENAME TO "RetractedEdgePurgeRetry"`;
    }
    expect(purged.flat()).toEqual([on(HOSTS[0], 'a'), on(HOSTS[2], 'a')]);
    expect(errorLogs('cdn-access-hard-delete-edge-purge-not-queued')).toMatchObject([
      { payload: { failedHosts: [HOSTS[1]] } },
    ]);
  });

  it.each([
    ['unset', undefined, [HOSTS[0]]],
    ['only bad entries', 'https://two.example/, ,nodot', [HOSTS[0]]],
    ['one bad entry among good ones', 'two.example,https://x/,three.example', HOSTS],
  ])('purges what it can with the list %s, and logs that once', async (_, value, expected) => {
    setEnv({ PUBLIC_BLOB_PURGE_HOSTS: value });
    // A fresh module: the log is once per process.
    vi.resetModules();
    const fresh = await import('~/server/services/retracted-edge-purge');
    for (const key of ['a', 'b'])
      expect(await fresh.purgeRetractedBlobs(key, [on(HOSTS[0], key)], 'takedown')).toBe(true);
    await fresh.retryRetractedEdgePurges();
    expect(purged.flat().sort()).toEqual(
      expected.flatMap((host) => ['a', 'b'].map((key) => on(host, key))).sort()
    );
    expect(errorLogs('public-blob-purge-hosts-config')).toHaveLength(1);
  });

  it.each([
    ['set', HOSTS.join(','), HOSTS],
    ['missing', undefined, [HOSTS[0]]],
    ['malformed', 'https://two.example/', [HOSTS[0]]],
  ])('queues and purges a deletion with the list %s', async (_, value, expected) => {
    setEnv({ PUBLIC_BLOB_PURGE_HOSTS: value });
    await deleteByModerator(1, 1);
    await syncCdnAccess();
    expect(purged.flat()).not.toContain(on(HOSTS[0], u(1)));
    expect((await queued()).map((r) => r.urls)).toEqual(expected.map((host) => [on(host, u(1))]));
    await retryRetractedEdgePurges();
    for (const host of expected) expect(purged).toContainEqual([on(host, u(1))]);
    expect(await queued()).toEqual([]);
  });

  it('sends a deletion at once when it cannot be queued', async () => {
    const { purgeRetractedBlobs } = await import('~/server/services/retracted-edge-purge');
    await sql`ALTER TABLE "RetractedEdgePurgeRetry" RENAME TO "RetractedEdgePurgeRetryGone"`;
    try {
      await purgeRetractedBlobs('a', [on(HOSTS[0], 'a')], 'hard-delete');
    } finally {
      await sql`ALTER TABLE "RetractedEdgePurgeRetryGone" RENAME TO "RetractedEdgePurgeRetry"`;
    }
    expect(purged.flat().sort()).toEqual(HOSTS.map((host) => on(host, 'a')).sort());
  });

  it("sends a moderator's deletion at once, its other hosts ahead of hard deletes", async () => {
    await sql`INSERT INTO "RetractedEdgePurgeRetry" ("imageKey", urls, "by", "createdAt")
              SELECT 'h' || n, ARRAY['https://one.example/h' || n], 'hard-delete', now() - interval '1 day'
              FROM generate_series(1, 300) n`;
    await deleteByModerator(1, 1, false);
    await syncCdnAccess();
    expect(purged).toContainEqual([on(HOSTS[0], u(1))]);
    expect((await queued()).filter((r) => r.by !== 'hard-delete')).toMatchObject(
      HOSTS.slice(1).map((host) => ({ urls: [on(host, u(1))], by: 'takedown' }))
    );
    purged.length = 0;
    await retryRetractedEdgePurges();
    expect(purged.slice(0, 2)).toEqual(HOSTS.slice(1).map((host) => [on(host, u(1))]));
  });

  it('sends a new takedown on the next run, ahead of older retention deletes', async () => {
    await deleteByModerator(10_001, 10);
    await syncCdnAccess();
    const rows = await queued();
    expect(new Set(rows.map((r) => r.by))).toEqual(new Set(['retention']));
    // Copies of the rows the sync wrote, with an older createdAt.
    await sql`INSERT INTO "RetractedEdgePurgeRetry" ("imageKey", urls, "by", "createdAt", "nextAttemptAt")
              SELECT "imageKey", ARRAY[urls[1] || '&n=' || n], "by", now() - interval '1 day', now()
              FROM "RetractedEdgePurgeRetry", generate_series(1, 200) n`;
    await takeDown(1);
    purged.length = 0;
    await cdnAccessSync.run({}).result;
    for (const host of HOSTS) expect(purged.flat()).toContain(on(host, u(1)));
    expect((await queued()).every((r) => r.by === 'retention')).toBe(true);
  });

  it('keeps a share of each run for retention deletes while takedowns keep coming', async () => {
    await sql`INSERT INTO "RetractedEdgePurgeRetry" ("imageKey", urls, "by")
              SELECT b || n, ARRAY['https://one.example/' || b || n], b
              FROM generate_series(1, 400) n,
                unnest(ARRAY['takedown', 'hard-delete', 'retention']) b`;
    await retryRetractedEdgePurges();
    const sent = (by: string) =>
      purged.flat().filter((url) => url.startsWith(`https://one.example/${by}`)).length;
    expect([sent('takedown'), sent('hard-delete'), sent('retention')]).toEqual([120, 40, 40]);
  });
});

// The rule and its reasons: civitai/civitai#13110.
describe('a block the owner could lift, on a banned account', () => {
  const awaitingVerification = async (id: number, over?: Parameters<typeof image>[1]) => {
    await image(id, over);
    await sql`UPDATE "Image" SET ingestion = 'Blocked', "blockedFor" = 'AiNotVerified' WHERE id = ${id}`;
  };
  const setBanned = async (banned: boolean, userId = OWNER) => {
    await sql`INSERT INTO "User" (id, "bannedAt") VALUES (${userId}, ${banned ? new Date() : null})
              ON CONFLICT (id) DO UPDATE SET "bannedAt" = EXCLUDED."bannedAt"`;
    await queueOwnerBanAccess(userId);
  };
  beforeEach(async () => {
    await sql`DELETE FROM "User"`;
    dbMock.dbRead.$queryRaw.mockImplementation(
      (async (strings: TemplateStringsArray, ...values: unknown[]) =>
        (await sql(strings, ...values)).rows) as never
    );
    dbMock.dbRead.$executeRaw.mockResolvedValue(0 as never);
    dbMock.dbRead.$transaction.mockImplementation(((queries: Promise<unknown>[]) =>
      Promise.all(queries)) as never);
  });
  afterEach(async () => {
    await sql`DELETE FROM "User"`;
  });

  it('is denied by the ban, never retracted, and served again after an unban', async () => {
    await awaitingVerification(1);
    await syncCdnAccess();
    expect(callsFor(u(1))).toEqual([]);

    await setBanned(true);
    await syncCdnAccess();
    expect(callsFor(u(1))).toEqual(['deny']);

    await setBanned(false);
    await syncCdnAccess();
    expect(callsFor(u(1))).toEqual(['deny', 'allow']);
  });

  it.each([
    ['its owner is on an unsent report', () => unsentReport(OWNER)],
    ['a sent report with a verified copy covers it', () => verifiedReport([1])],
    [
      'a report that names no user lists it',
      () => sql`INSERT INTO "CsamReport" ("reportSentAt", images) VALUES (now(), '[{"id": 1}]')`,
    ],
    ['it is flagged for review', () => sql`UPDATE "Image" SET "needsReview" = 'csam' WHERE id = 1`],
  ])('stays denied after an unban when %s', async (_, arrange) => {
    await awaitingVerification(1);
    await awaitingVerification(2, { userId: OTHER_OWNER });
    await arrange();
    for (const banned of [true, false]) {
      await setBanned(banned);
      await setBanned(banned, OTHER_OWNER);
      await syncCdnAccess();
      await reconcileCdnAccess();
    }
    expect(callsFor(u(1))).toEqual(['deny']);
    // The same steps lift an image nothing keeps.
    expect(callsFor(u(2))).toEqual(['deny', 'allow']);
  });

  it('a failed report lookup keeps the deny after an unban, and starts none', async () => {
    await awaitingVerification(1);
    await setBanned(true);
    await syncCdnAccess();
    await awaitingVerification(2, { userId: OTHER_OWNER });
    await setBanned(false);
    await pg.db.exec(`ALTER VIEW "CsamReportListedImage" RENAME TO "ListedAway"`);
    try {
      await syncCdnAccess();
    } finally {
      await pg.db.exec(`ALTER VIEW "ListedAway" RENAME TO "CsamReportListedImage"`);
    }
    expect(callsFor(u(1))).toEqual(['deny']);
    expect(callsFor(u(2))).toEqual([]);
    expect(errorLogs('cdn-access-deny-kept-lookup')).toHaveLength(1);

    await reconcileCdnAccess();
    expect(callsFor(u(1))).toEqual(['deny', 'allow']);
  });

  it('a report alone does not start a deny', async () => {
    await awaitingVerification(1);
    await unsentReport(OWNER);
    await syncCdnAccess();
    expect(callsFor(u(1))).toEqual([]);
  });

  it('is denied when the block lands after the ban', async () => {
    await setBanned(true);
    await awaitingVerification(1);
    await syncCdnAccess();
    expect(callsFor(u(1))).toEqual(['deny']);
  });

  it('leaves the image rows and other owners alone', async () => {
    await awaitingVerification(1);
    await awaitingVerification(2, { userId: OTHER_OWNER });
    await image(3);
    await syncCdnAccess();
    await setBanned(true);
    await syncCdnAccess();
    expect(callsFor(u(2))).toEqual([]);
    expect(callsFor(u(3))).toEqual([]);
    expect(
      (await sql`SELECT ingestion::text, "blockedFor" FROM "Image" WHERE id = 1`).rows
    ).toEqual([{ ingestion: 'Blocked', blockedFor: 'AiNotVerified' }]);
    expect(
      (await sql`SELECT 1 FROM "JobQueue" WHERE type = 'BlockedImageDelete' AND "entityId" = 1`)
        .rows
    ).toEqual([]);
  });

  it('counts the blocked images with no access row, and the daily job changes nothing for them', async () => {
    await image(1);
    await scannerBlock(1);
    await awaitingVerification(2);
    await awaitingVerification(3, { userId: OTHER_OWNER });
    await image(4);
    await scannerBlock(4);
    await sql`INSERT INTO "User" (id, "bannedAt") VALUES (${OWNER}, now())`;
    // Still queued: the sync will get to them.
    expect(await countMissingAccessRows()).toEqual({
      blocked: 0,
      ownerBanned: 0,
      noReason: 0,
      owners: 0,
    });

    await sql`DELETE FROM "JobQueue" WHERE type = 'CdnAccessSync'`;
    await sql`INSERT INTO "ImageCdnAccess" (url, state, "deniedAt") VALUES (${u(
      4
    )}, 'Denied', now())`;
    expect(await countMissingAccessRows()).toEqual({
      blocked: 1,
      ownerBanned: 1,
      noReason: 0,
      owners: 1,
    });

    expect(await cdnAccessReconcile.run({}).result).toMatchObject({
      missing: { blocked: 1, ownerBanned: 1, noReason: 0, owners: 1 },
    });
    expect(calls).toEqual([]);
    expect(await countMissingAccessRows()).toEqual({
      blocked: 1,
      ownerBanned: 1,
      noReason: 0,
      owners: 1,
    });
    expect(logsOf('info', 'cdn-access-missing-rows')).toHaveLength(1);
  });

  it('counts past the first batch of banned owners, and each owner once across the parts', async () => {
    const FAR_OWNER = 900_000;
    await awaitingVerification(1);
    await image(2);
    await scannerBlock(2);
    await awaitingVerification(3, { userId: FAR_OWNER });
    await image(4, { userId: OTHER_OWNER });
    await sql`UPDATE "Image" SET ingestion = 'Blocked', "blockedFor" = NULL WHERE id = 4`;
    await sql`INSERT INTO "User" (id, "bannedAt") VALUES (${OWNER}, now()), (${FAR_OWNER}, now())`;
    await sql`INSERT INTO "User" (id, "bannedAt")
              SELECT 800000 + n, now() FROM generate_series(1, 2500) n`;
    await sql`DELETE FROM "JobQueue" WHERE type = 'CdnAccessSync'`;

    expect(await countMissingAccessRows()).toEqual({
      blocked: 1,
      ownerBanned: 2,
      noReason: 1,
      owners: 3,
    });
  });

  it('a part that fails reads as unknown, not zero', async () => {
    const query = dbMock.dbRead.$queryRaw.getMockImplementation()!;
    dbMock.dbRead.$queryRaw.mockImplementation(((
      strings: TemplateStringsArray,
      ...values: unknown[]
    ) => {
      const text = [...strings, ...values.map((v) => (v as { sql?: string })?.sql ?? '')].join(' ');
      return text.includes('"blockedFor" IS NULL')
        ? Promise.reject(new Error('statement timeout'))
        : query(strings as never, ...(values as never[]));
    }) as never);
    await image(1);
    await scannerBlock(1);
    await sql`DELETE FROM "JobQueue" WHERE type = 'CdnAccessSync'`;

    expect(await countMissingAccessRows()).toMatchObject({ blocked: 1, noReason: null });
  });

  it('a failed count does not fail the daily job', async () => {
    dbMock.dbRead.$queryRaw.mockRejectedValue(new Error('replica down') as never);
    expect(await cdnAccessReconcile.run({}).result).toMatchObject({
      missing: 'failed',
      checked: 0,
    });
    expect(errorLogs('cdn-access-missing-rows-failed')).toHaveLength(1);
  });
});
