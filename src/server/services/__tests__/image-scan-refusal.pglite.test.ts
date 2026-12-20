import { createCivitaiClient, submitWorkflow } from '@civitai/orchestration-client';
import { Prisma } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';

/**
 * A scan the url check refuses never counts as a pass: the row is left unscanned and stays out of
 * what the site shows, while an accepted row on the same path is submitted. A row that already has
 * a verdict is not touched by a refusal. Real `ingestImage` and real SQL; only the orchestrator package
 * (mocked for every unit test) answers the submit. Ids are invented.
 */

import { imageMayLeaveSiteSql, imageReviewedSql } from '~/server/common/image-visibility';
import { ingestImage } from '~/server/services/image.service';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const REFUSED = 1;
const ACCEPTED = 2;
const DECIDED = 3;
const REFUSED_URL = 'https://other.civitai.com/v2/consumer/blobs/A.jpeg';
const ACCEPTED_URL = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

let h: Awaited<ReturnType<typeof startPglitePrisma>>;

beforeAll(async () => {
  h = await startPglitePrisma(`
    CREATE TYPE "ImageIngestionStatus" AS ENUM ('Pending', 'Scanned', 'Error', 'Blocked', 'NotFound', 'PendingManualAssignment', 'Rescan');
    CREATE TABLE "Image" (
      id int PRIMARY KEY, url text NOT NULL, type text NOT NULL DEFAULT 'image',
      ingestion "ImageIngestionStatus" NOT NULL, "nsfwLevel" int NOT NULL DEFAULT 0,
      "nsfwLevelLocked" boolean NOT NULL DEFAULT false, "blockedFor" text, "needsReview" text,
      "tosViolation" boolean NOT NULL DEFAULT false, metadata jsonb, "scanJobs" jsonb,
      "scanRequestedAt" timestamp(3), "userId" int NOT NULL DEFAULT 7, "scannedAt" timestamp(3)
    );
  `);
}, 60_000);
afterAll(() => h.stop());

beforeEach(async () => {
  vi.mocked(createCivitaiClient).mockReturnValue({
    interceptors: { request: { use: vi.fn() }, response: { use: vi.fn() } },
  } as never);
  vi.mocked(submitWorkflow)
    .mockReset()
    .mockResolvedValue({
      data: { id: 'wf-1' },
      response: new Response(null, { status: 200 }),
    } as never);
  await h.pg.exec(`TRUNCATE "Image"`);
});

const ingest = (id: number, url: string) =>
  ingestImage({
    image: { id, url, type: 'image', width: 100, height: 100 },
    tx: h.prisma as never,
  });

const row = async (id: number) =>
  (
    await h.prisma.$queryRaw<
      {
        ingestion: string;
        scanJobs: unknown;
        scanRequestedAt: Date | null;
        reviewed: boolean;
        leaves: boolean;
      }[]
    >(Prisma.sql`
      SELECT i.ingestion::text AS ingestion, i."scanJobs", i."scanRequestedAt",
        ${imageReviewedSql()} AS reviewed, ${imageMayLeaveSiteSql()} AS leaves
      FROM "Image" i WHERE i.id = ${id}
    `)
  )[0];

describe('a refused scan url', () => {
  it('leaves the row unscanned and unseen, while an accepted row is submitted', async () => {
    await h.pg.exec(`
      INSERT INTO "Image" (id, url, ingestion) VALUES
        (${REFUSED}, '${REFUSED_URL}', 'Pending'),
        (${ACCEPTED}, '${ACCEPTED_URL}', 'Pending');
    `);

    expect(await ingest(REFUSED, REFUSED_URL)).toBe(false);
    expect(await ingest(ACCEPTED, ACCEPTED_URL)).toBe(true);

    // Only the accepted row reached the scanner.
    expect(submitWorkflow).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(vi.mocked(submitWorkflow).mock.calls[0])).toContain(ACCEPTED_URL);

    const refused = await row(REFUSED);
    expect(refused.ingestion).toBe('Error');
    expect(refused.reviewed).toBe(false);
    expect(refused.leaves).toBe(false);

    // Control: once a scan passes, the same predicates do let a row through.
    await h.pg.exec(
      `UPDATE "Image" SET ingestion = 'Scanned', "nsfwLevel" = 1 WHERE id = ${ACCEPTED}`
    );
    const accepted = await row(ACCEPTED);
    expect(accepted.reviewed).toBe(true);
    expect(accepted.leaves).toBe(true);
  });

  it('cannot be passed by a moderator rating lock', async () => {
    await h.pg.exec(
      `INSERT INTO "Image" (id, url, ingestion, "nsfwLevel", "nsfwLevelLocked")
       VALUES (${REFUSED}, '${REFUSED_URL}', 'Pending', 1, true)`
    );

    expect(await ingest(REFUSED, REFUSED_URL)).toBe(false);

    expect((await row(REFUSED)).reviewed).toBe(false);
  });

  it('turns a row queued for a rescan into an unscanned, unseen row', async () => {
    await h.pg.exec(
      `INSERT INTO "Image" (id, url, ingestion, "nsfwLevel")
       VALUES (${REFUSED}, '${REFUSED_URL}', 'Rescan', 1)`
    );

    expect(await ingest(REFUSED, REFUSED_URL)).toBe(false);

    expect(submitWorkflow).not.toHaveBeenCalled();
    const refused = await row(REFUSED);
    expect(refused.ingestion).toBe('Error');
    expect(refused.reviewed).toBe(false);
    expect(refused.leaves).toBe(false);
  });

  it('does not change a row that already has a verdict', async () => {
    const scanJobs = { workflowId: 'wf-old' };
    await h.pg.exec(
      `INSERT INTO "Image" (id, url, ingestion, "nsfwLevel", "scanJobs", "scanRequestedAt")
       VALUES (${DECIDED}, '${REFUSED_URL}', 'Scanned', 1, '${JSON.stringify(
        scanJobs
      )}', '2026-12-02T00:00:00Z')`
    );
    const before = await row(DECIDED);

    expect(await ingest(DECIDED, REFUSED_URL)).toBe(false);

    expect(submitWorkflow).not.toHaveBeenCalled();
    expect(await row(DECIDED)).toEqual(before);
    expect(before.ingestion).toBe('Scanned');
  });
});
