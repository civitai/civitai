import { PGlite } from '@electric-sql/pglite';
import { Prisma } from '@prisma/client';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as OrchestrationClient from '@civitai/orchestration-client';
import type * as FliptClient from '~/server/flipt/client';
import type * as PromClient from '~/server/prom/client';

/**
 * A deleted image's ingestion scan workflow is deleted after the row, through the real
 * `deleteImages` with its SQL on PGlite. The orchestrator call and the flag read are faked, as
 * are the metrics and caches the delete only invalidates.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const mocks = vi.hoisted(() => ({
  deleteWorkflow: vi.fn(),
  flagOn: { value: true },
}));

vi.mock('@civitai/orchestration-client', async (importOriginal) => ({
  ...(await importOriginal<typeof OrchestrationClient>()),
  deleteWorkflow: mocks.deleteWorkflow,
}));
vi.mock('~/server/flipt/client', async (importOriginal) => {
  const actual = await importOriginal<typeof FliptClient>();
  return {
    ...actual,
    isFlipt: async (flag: string, ...rest: unknown[]) =>
      flag === actual.FLIPT_FEATURE_FLAGS.IMAGE_DELETE_SCAN_WORKFLOW
        ? mocks.flagOn.value
        : (actual.isFlipt as (...args: unknown[]) => Promise<boolean>)(flag, ...rest),
  };
});
vi.mock('~/server/prom/client', async (importOriginal) => {
  const actual = await importOriginal<typeof PromClient>();
  return { ...actual, registerCounter: () => ({ inc: vi.fn() }) };
});
vi.mock('~/server/clickhouse/client', () => ({ clickhouse: {} }));

import { deleteImages, deleteImagesWithOutcome } from '~/server/services/image.service';
import { thumbnailCache, userImageVideoCountCaches } from '~/server/redis/caches';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { imageUseTablesSql } from '@civitai/db-queries/test/image-uses';

const OWNER = 5;
const STRANGER = 6;
const SCANNED = 1;
const UNSCANNED = 2;
const WORKFLOW = 'wf-scan-1';
const owner = { id: OWNER, isModerator: false };

let pg: PGlite;

beforeAll(async () => {
  pg = new PGlite();
  await pg.exec(`
    CREATE TABLE "User" (id int PRIMARY KEY, "deletedAt" timestamp(3));
    CREATE TYPE "ImageIngestionStatus" AS ENUM ('Pending', 'Scanned', 'Error', 'Blocked', 'NotFound', 'Rescan');
    CREATE TABLE "Post" (id int PRIMARY KEY, "userId" int NOT NULL, "nsfwLevel" int NOT NULL DEFAULT 0,
      "publishedAt" timestamp(3), metadata jsonb);
    CREATE TABLE "Image" (
      id int PRIMARY KEY, "userId" int NOT NULL, url text NOT NULL, "postId" int,
      "nsfwLevel" int NOT NULL DEFAULT 1, ingestion "ImageIngestionStatus" NOT NULL DEFAULT 'Scanned',
      "needsReview" text, "blockedFor" text, metadata jsonb, "updatedAt" timestamp(3),
      "scannedAt" timestamp(3), "scanJobs" jsonb
    );
    CREATE TABLE "Track" ("imageId" int PRIMARY KEY, "coverImageId" int);
    CREATE TABLE "EvidenceHoldImage" ("imageId" int, "userId" int, "postId" int);
    CREATE TYPE "EntityType" AS ENUM ('Image', 'Post');
    CREATE TYPE "JobQueueType" AS ENUM (
      'ImageStorageDelete', 'CdnAccessSync', 'UpdateNsfwLevel', 'PendingDelete', 'BlockedImageDelete'
    );
    CREATE TABLE "JobQueue" (
      "entityId" int NOT NULL, "entityType" "EntityType" NOT NULL, type "JobQueueType" NOT NULL,
      data jsonb, "createdAt" timestamp NOT NULL DEFAULT now(),
      UNIQUE ("entityType", "entityId", type)
    );
    CREATE TABLE "ImageCdnHardDelete" ("imageId" int PRIMARY KEY, url text);
  `);
  await pg.exec(imageUseTablesSql);
});

beforeEach(async () => {
  vi.clearAllMocks();
  mocks.flagOn.value = true;
  mocks.deleteWorkflow.mockReset().mockResolvedValue({ data: undefined });
  vi.spyOn(userImageVideoCountCaches, 'bust').mockResolvedValue(undefined);
  vi.spyOn(thumbnailCache, 'refresh').mockResolvedValue(undefined as never);
  // Only the statements on the rows under test reach Postgres; the rest find nothing.
  const run = async (strings: TemplateStringsArray | Prisma.Sql, ...values: unknown[]) => {
    const sql = Array.isArray(strings)
      ? Prisma.sql(strings as TemplateStringsArray, ...(values as never[]))
      : (strings as Prisma.Sql);
    if (!/DELETE FROM "Image"|AS deletable|"Track"|"EvidenceHoldImage"|"scanJobs"/.test(sql.text)) {
      if (/(FROM|UPDATE|INTO) "Image"\b/.test(sql.text))
        throw new Error(`unrouted Image statement: ${sql.text.slice(0, 80)}`);
      return [];
    }
    return (await pg.query(sql.text, sql.values as unknown[])).rows;
  };
  vi.mocked(dbMock.dbWrite.$queryRaw).mockImplementation(run as never);
  vi.mocked(dbMock.dbWrite.$executeRaw).mockImplementation(run as never);
  vi.mocked(dbMock.dbWrite.$transaction).mockImplementation((async (fn: unknown) =>
    (fn as (tx: unknown) => unknown)(dbMock.dbWrite)) as never);

  await pg.exec(`
    TRUNCATE "Image", "JobQueue", "EvidenceHoldImage", "CsamQueueSetAside", "ImageCdnHardDelete";
    INSERT INTO "Image" (id, "userId", url, "scanJobs") VALUES
      (${SCANNED}, ${OWNER}, 'scanned', '{"workflowId": "${WORKFLOW}"}'),
      (${UNSCANNED}, ${OWNER}, 'unscanned', NULL);
  `);
});

const remaining = async () =>
  (await pg.query<{ id: number }>(`SELECT id FROM "Image" ORDER BY id`)).rows.map((r) => r.id);
const deletedWorkflowIds = () =>
  mocks.deleteWorkflow.mock.calls.map(([options]) => options.path.workflowId);
/** The workflow delete runs after the image delete returns, so a test waits for it. */
const workflowCalls = () => vi.waitFor(() => expect(deletedWorkflowIds()).toEqual([WORKFLOW]));
/** Long enough for an unawaited call to have started. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 200));

describe('deleting an image with the flag on', () => {
  it('deletes its scan workflow, once the row is gone', async () => {
    // Read inside the call, asserted outside it: a throw in here is swallowed as a failed delete.
    let rowsAtCall: number[] | undefined;
    mocks.deleteWorkflow.mockImplementation(async () => {
      rowsAtCall = await remaining();
      return { data: undefined };
    });
    await deleteImages([SCANNED, UNSCANNED], { actor: owner });

    await workflowCalls();
    await vi.waitFor(() => expect(rowsAtCall).toEqual([]));
    expect(mocks.deleteWorkflow.mock.calls[0][0].signal).toBeInstanceOf(AbortSignal);
  });

  it('deletes no workflow for a row the delete did not take', async () => {
    await deleteImages([SCANNED], { actor: { id: STRANGER, isModerator: false } });
    await settle();

    expect(await remaining()).toEqual([SCANNED, UNSCANNED]);
    expect(deletedWorkflowIds()).toEqual([]);
  });

  it('deletes no workflow when the delete transaction fails', async () => {
    // PGlite autocommits, so a throw after the callback stands in for a rollback.
    vi.mocked(dbMock.dbWrite.$transaction).mockImplementation((async (fn: unknown) => {
      await (fn as (tx: unknown) => unknown)(dbMock.dbWrite);
      throw new Error('rolled back');
    }) as never);

    await expect(
      deleteImagesWithOutcome([SCANNED], { actor: owner, onDeleted: async () => undefined })
    ).rejects.toThrow('rolled back');
    await settle();
    expect(deletedWorkflowIds()).toEqual([]);
  });

  it('still deletes the image when the workflow delete throws', async () => {
    mocks.deleteWorkflow.mockRejectedValue(new Error('orchestrator down'));

    await expect(deleteImages([SCANNED], { actor: owner })).resolves.toHaveLength(1);
    await workflowCalls();
    expect(await remaining()).toEqual([UNSCANNED]);
  });

  it('returns without waiting on the workflow delete, which gives up on its own', async () => {
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => realTimeout(2_000));
    let abandoned = false;
    mocks.deleteWorkflow.mockImplementation(
      ({ signal }: { signal?: AbortSignal }) =>
        new Promise((_, reject) =>
          signal?.addEventListener('abort', () => {
            abandoned = true;
            reject(signal.reason);
          })
        )
    );

    const stuck = new Promise((_, reject) =>
      setTimeout(() => reject(new Error('the delete waited on the workflow delete')), 1_000)
    );
    await expect(
      Promise.race([deleteImages([SCANNED], { actor: owner }), stuck])
    ).resolves.toHaveLength(1);
    expect(await remaining()).toEqual([UNSCANNED]);
    await workflowCalls();
    await vi.waitFor(() => expect(abandoned, 'the workflow delete was never aborted').toBe(true), {
      timeout: 5_000,
    });
  });
});

it('queues a burst over the concurrency cap, across batches, instead of dropping it', async () => {
  // More than one `Limiter` batch, which run at once, so the cap must hold across batches.
  const burst = Array.from({ length: 160 }, (_, i) => 100 + i);
  await pg.exec(`
    INSERT INTO "Image" (id, "userId", url, "scanJobs")
    SELECT id, ${OWNER}, 'u' || id, jsonb_build_object('workflowId', 'wf-' || id)
    FROM unnest(ARRAY[${burst.join(',')}]) AS id;
  `);
  let inFlight = 0;
  let maxInFlight = 0;
  mocks.deleteWorkflow.mockImplementation(async () => {
    maxInFlight = Math.max(maxInFlight, ++inFlight);
    await new Promise((resolve) => setTimeout(resolve, 20));
    inFlight--;
    return { data: undefined };
  });

  await deleteImages(burst, { actor: owner });

  await vi.waitFor(() =>
    expect(deletedWorkflowIds().sort()).toEqual(burst.map((id) => `wf-${id}`).sort())
  );
  expect(maxInFlight).toBeLessThanOrEqual(5);
});

it('deletes no workflow with the flag off', async () => {
  mocks.flagOn.value = false;
  await deleteImages([SCANNED], { actor: owner });
  await settle();

  expect(await remaining()).toEqual([UNSCANNED]);
  expect(deletedWorkflowIds()).toEqual([]);
});
