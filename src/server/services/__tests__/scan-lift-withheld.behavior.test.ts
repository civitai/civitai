import { PGlite } from '@electric-sql/pglite';
import { Prisma } from '@prisma/client';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CSAM_LINK_TABLES_SQL,
  CSAM_RESTRICTION_CASES,
  WITHHELD_TABLES_SQL,
  csamCaseCleanupSql,
} from '../../../../packages/civitai-shared/src/__tests__/csam-restriction-cases';

/**
 * A scan verdict never lifts or lowers an image withheld from moderators without the CSAM grant
 * (`moderatorWithheldSql`): the row is left as stored, and one line names the leg that refused it
 * and the webhook. Run for each leg under both scan webhooks, which share this write.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

import {
  LEGACY_SCAN_LOG,
  resolveScanOutcome,
  type ScanImage,
  type ScanLog,
} from '../image-scan-pipeline';
import { IMAGE_SCANNING_LOG } from '../image-scanning-result.service';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { loggingMock } from '~/__tests__/mocks/logging.mock';

const holder = vi.hoisted(() => ({ db: null as unknown as PGlite }));

const IMAGE = 501;
const OWNER = 7;
const URL = 'withheld-scan-target';

beforeAll(async () => {
  holder.db = new PGlite();
  await holder.db.exec(`
    ${CSAM_LINK_TABLES_SQL}
    ${WITHHELD_TABLES_SQL}
    ALTER TABLE "User" ADD COLUMN "bannedAt" timestamp(3);
    CREATE TYPE "ImageIngestionStatus" AS ENUM ('Pending', 'Scanned', 'Error', 'Blocked', 'NotFound', 'Rescan');
    CREATE TABLE "ModActivity" (id serial PRIMARY KEY, "entityType" text, "entityId" int, activity text, "createdAt" timestamp(3) DEFAULT now());
    CREATE TABLE "Image" (
      id int PRIMARY KEY,
      url text NOT NULL,
      "postId" int,
      "nsfwLevelLocked" boolean NOT NULL DEFAULT false,
      "userId" int NOT NULL,
      "updatedAt" timestamp(3),
      "pHash" bigint,
      ingestion "ImageIngestionStatus" NOT NULL DEFAULT 'Scanned',
      "blockedFor" text,
      "nsfwLevel" int NOT NULL DEFAULT 0,
      "needsReview" text,
      minor boolean NOT NULL DEFAULT false,
      poi boolean NOT NULL DEFAULT false,
      "scannedAt" timestamp(3),
      metadata jsonb,
      "scanJobs" jsonb
    );
    CREATE TYPE "EntityType" AS ENUM ('Image');
    CREATE TYPE "AppealStatus" AS ENUM ('Pending', 'Approved', 'Rejected');
    CREATE TABLE "Appeal" ("entityType" "EntityType", "entityId" int, status "AppealStatus");
  `);
});

const runOnPglite = async (strings: TemplateStringsArray, values: unknown[]) => {
  const flat = Prisma.sql(strings, ...(values as never[]));
  return holder.db.query(flat.text, flat.values as unknown[]);
};

beforeEach(async () => {
  vi.clearAllMocks();
  dbMock.dbWrite.$executeRaw.mockImplementation(
    (async (strings: TemplateStringsArray, ...values: unknown[]) =>
      (await runOnPglite(strings, values)).affectedRows ?? 0) as never
  );
  dbMock.dbWrite.appeal.findMany.mockResolvedValue([] as never);
  // No moderation rules: read through the cache, whose lock this takes.
  redisMock.redis.setNxKeepTtlWithEx.mockResolvedValue(true as never);
  dbMock.dbRead.moderationRule.findMany.mockResolvedValue([] as never);
  vi.mocked(dbMock.dbWrite.$queryRaw).mockImplementation((async (
    strings: TemplateStringsArray,
    ...values: unknown[]
  ) => {
    const text = strings.join('');
    if (text.includes('TagsOnImageDetails'))
      return [{ id: 10, name: 'tag', type: 'Label', nsfwLevel: 1, confidence: 90 }];
    if (text.includes('is_new_user')) return [{ isNewUser: false }];
    if (
      text.includes(' AS kept ') ||
      text.includes(' AS leg') ||
      text.includes('FROM "Image" i WHERE i.id') ||
      text.includes('SELECT ingestion, "blockedFor", "nsfwLevel" FROM "Image"') ||
      text.includes('SELECT "blockedFor" FROM "Image"') ||
      text.includes('AS "judgeFloor" FROM "Image"')
    )
      return (await runOnPglite(strings, values)).rows;
    return [{ poi: false, minor: false, hasResource: false }];
  }) as never);
  await holder.db.exec(`
    ${csamCaseCleanupSql({ id: IMAGE, url: URL })}
    TRUNCATE "Image", "CsamReport", "ImageCdnModeratorDelete", "BlockedImage";
  `);
});

const stored = async () =>
  (
    await holder.db.query<{
      ingestion: string;
      nsfwLevel: number;
      needsReview: string | null;
      scanJobs: unknown;
      updatedAt: Date | null;
    }>(
      `SELECT ingestion, "nsfwLevel", "needsReview", "scanJobs", "updatedAt" FROM "Image" WHERE id = $1`,
      [IMAGE]
    )
  ).rows[0];

const scan = (
  log: ScanLog,
  {
    ingestion,
    nsfwLevel,
    needsReview,
    pHash,
  }: { ingestion: string; nsfwLevel: number; needsReview: string | null; pHash?: bigint }
) =>
  resolveScanOutcome({
    image: {
      id: IMAGE,
      userId: OWNER,
      createdAt: new Date('2025-12-01T00:00:00.000Z'),
      scannedAt: null,
      type: 'image',
      meta: { prompt: 'a landscape' },
      metadata: {},
      postId: null,
      nsfwLevelLocked: false,
      nsfwLevel,
      ingestion,
      blockedFor: null,
      needsReview,
    } as unknown as ScanImage,
    workflowId: 'wf',
    prompt: 'a landscape',
    pHash,
    log,
  });

const shared = (label: string) => {
  const found = CSAM_RESTRICTION_CASES.find((c) => c.label === label);
  if (!found) throw new Error(`No case: ${label}`);
  return found.mark({ id: IMAGE, url: URL });
};

const LEGS = [
  // In the CSAM review queue itself, as the Scanned rows the count found are.
  { leg: 'on-row', needsReview: 'csam', mark: '' },
  { leg: 'url-sibling', needsReview: null, mark: shared('a row on its url blocked as CSAM') },
  { leg: 'CsamReport', needsReview: null, mark: shared('its listing on a CSAM report') },
  {
    leg: 'held-url',
    needsReview: null,
    mark: shared('a moderator delete on its url flagged for CSAM review'),
  },
] as const;

const WEBHOOKS = [LEGACY_SCAN_LOG, IMAGE_SCANNING_LOG];

describe.each(WEBHOOKS)('a scan verdict from $name', (log) => {
  describe.each(LEGS)('on an image withheld by its $leg leg', ({ leg, needsReview, mark }) => {
    it('leaves a Pending image unlifted, and logs the refusing leg', async () => {
      await holder.db.query(
        `INSERT INTO "Image" (id, url, "userId", ingestion, "nsfwLevel", "needsReview") VALUES ($1, $2, $3, 'Pending', 0, $4)`,
        [IMAGE, URL, OWNER, needsReview]
      );
      await holder.db.exec(mark);

      const outcome = await scan(log, { ingestion: 'Pending', nsfwLevel: 0, needsReview });

      expect(outcome).toMatchObject({ ingestion: 'Pending', nsfwLevel: 0, refused: leg });
      expect(await stored()).toEqual({
        ingestion: 'Pending',
        nsfwLevel: 0,
        needsReview,
        scanJobs: null,
        updatedAt: null,
      });
      const lines = loggingMock.logToAxiom.mock.calls.filter(
        ([line]) => (line as { name?: string }).name === 'scan-lift-withheld'
      );
      expect(lines).toEqual([
        [
          { type: 'warning', name: 'scan-lift-withheld', imageId: IMAGE, leg, webhook: log.name },
          'webhooks',
        ],
      ]);
    });

    it('leaves a Scanned image at its level rather than lowering it', async () => {
      await holder.db.query(
        `INSERT INTO "Image" (id, url, "userId", ingestion, "nsfwLevel", "needsReview") VALUES ($1, $2, $3, 'Scanned', 16, $4)`,
        [IMAGE, URL, OWNER, needsReview]
      );
      await holder.db.exec(mark);

      const outcome = await scan(log, { ingestion: 'Scanned', nsfwLevel: 16, needsReview });

      expect(outcome).toMatchObject({ ingestion: 'Scanned', nsfwLevel: 16, refused: leg });
      expect(await stored()).toMatchObject({ nsfwLevel: 16, scanJobs: null });
    });
  });

  it('leaves a block the row keeps from any scan to that skip, not counted as a refusal', async () => {
    await holder.db.exec(`
      INSERT INTO "Image" (id, url, "userId", ingestion, "blockedFor", "nsfwLevel")
        VALUES (${IMAGE}, '${URL}', ${OWNER}, 'Blocked', 'moderated', 32);
      ${shared('a row on its url blocked as CSAM')}
    `);

    const outcome = await scan(log, { ingestion: 'Blocked', nsfwLevel: 32, needsReview: null });

    expect(outcome).toMatchObject({ ingestion: 'Blocked' });
    expect(outcome.refused).toBeUndefined();
    expect(
      loggingMock.logToAxiom.mock.calls.some(
        ([line]) => (line as { name?: string }).name === 'scan-lift-withheld'
      )
    ).toBe(false);
  });

  it("fills a refused image's missing hash, and changes no other column", async () => {
    await holder.db.exec(`
      INSERT INTO "Image" (id, url, "userId", ingestion, "nsfwLevel", "needsReview")
        VALUES (${IMAGE}, '${URL}', ${OWNER}, 'Scanned', 16, 'csam');
    `);
    const columns = async () =>
      (
        await holder.db.query<Record<string, unknown>>(`SELECT * FROM "Image" WHERE id = $1`, [
          IMAGE,
        ])
      ).rows[0];
    const before = await columns();

    const outcome = await scan(log, {
      ingestion: 'Scanned',
      nsfwLevel: 16,
      needsReview: 'csam',
      pHash: BigInt(42),
    });

    expect(outcome.refused).toBe('on-row');
    expect(await columns()).toEqual({ ...before, pHash: 42 });
  });

  it("keeps a refused image's stored hash, and changes no other column", async () => {
    await holder.db.exec(`
      INSERT INTO "Image" (id, url, "userId", ingestion, "nsfwLevel", "needsReview", "pHash")
        VALUES (${IMAGE}, '${URL}', ${OWNER}, 'Scanned', 16, 'csam', 5);
    `);
    const columns = async () =>
      (
        await holder.db.query<Record<string, unknown>>(`SELECT * FROM "Image" WHERE id = $1`, [
          IMAGE,
        ])
      ).rows[0];
    const before = await columns();

    const outcome = await scan(log, {
      ingestion: 'Scanned',
      nsfwLevel: 16,
      needsReview: 'csam',
      pHash: BigInt(42),
    });

    expect(outcome.refused).toBe('on-row');
    expect(await columns()).toEqual(before);
  });

  it('refuses a lift the hash this scan found would withhold', async () => {
    await holder.db.exec(`
      INSERT INTO "Image" (id, url, "userId", ingestion, "nsfwLevel")
        VALUES (${IMAGE}, '${URL}', ${OWNER}, 'Pending', 0);
      INSERT INTO "BlockedImage" (hash, reason) VALUES (77, 'CSAM');
    `);

    const outcome = await scan(log, {
      ingestion: 'Pending',
      nsfwLevel: 0,
      needsReview: null,
      pHash: BigInt(77),
    });

    expect(outcome.refused).toBe('on-row');
    expect(await stored()).toMatchObject({ ingestion: 'Pending', nsfwLevel: 0, scanJobs: null });
  });

  it('still writes a withheld image whose stored CSAM block the write keeps', async () => {
    await holder.db.exec(`
      INSERT INTO "Image" (id, url, "userId", ingestion, "blockedFor", "nsfwLevel")
        VALUES (${IMAGE}, '${URL}', ${OWNER}, 'Rescan', 'CSAM', 32);
    `);

    const outcome = await scan(log, { ingestion: 'Rescan', nsfwLevel: 32, needsReview: null });

    expect(outcome.refused).toBeUndefined();
    expect(await stored()).toMatchObject({
      ingestion: 'Blocked',
      nsfwLevel: 32,
      scanJobs: { workflowId: 'wf' },
    });
  });

  it('lifts and lowers an image nothing withholds (control)', async () => {
    await holder.db.query(
      `INSERT INTO "Image" (id, url, "userId", ingestion, "nsfwLevel") VALUES ($1, $2, $3, 'Scanned', 16)`,
      [IMAGE, URL, OWNER]
    );

    const outcome = await scan(log, { ingestion: 'Scanned', nsfwLevel: 16, needsReview: null });

    expect(outcome.refused).toBeUndefined();
    expect(await stored()).toMatchObject({
      ingestion: 'Scanned',
      nsfwLevel: 1,
      scanJobs: { workflowId: 'wf' },
    });
    expect(
      loggingMock.logToAxiom.mock.calls.some(
        ([line]) => (line as { name?: string }).name === 'scan-lift-withheld'
      )
    ).toBe(false);
  });
});
