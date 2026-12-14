import { PGlite } from '@electric-sql/pglite';
import { applyCsamReportListing } from '@civitai/shared/csam-report-listing-harness';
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
 * (`moderatorWithheldSql`): the row only tightens (a higher level, the minor or poi flag), and one
 * line names the leg that refused it and the webhook. Run for each leg under both scan webhooks, which share this write.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

import {
  LEGACY_SCAN_LOG,
  applyIngestionSideEffects,
  resolveScanOutcome,
  type ScanImage,
  type ScanLog,
} from '../image-scan-pipeline';
import { IMAGE_SCANNING_LOG } from '../image-scanning-result.service';
import { settleImageScanJobQueue, unparkReleasedImageScans } from '../job-queue.service';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { loggingMock } from '~/__tests__/mocks/logging.mock';

const holder = vi.hoisted(() => ({
  db: null as unknown as PGlite,
  /** The level of the one tag the scan reads, and whether a minor resource is associated. */
  tagLevel: 1,
  minor: false,
  poi: false,
  failLegRead: false,
  failHashFill: false,
}));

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
    CREATE TYPE "JobQueueType" AS ENUM ('ImageScan');
    CREATE TABLE "JobQueue" (
      type "JobQueueType" NOT NULL,
      "entityType" "EntityType" NOT NULL,
      "entityId" int NOT NULL,
      "createdAt" timestamp(3) NOT NULL DEFAULT now(),
      data jsonb,
      PRIMARY KEY ("entityType", "entityId", type)
    );
    CREATE TYPE "AppealStatus" AS ENUM ('Pending', 'Approved', 'Rejected');
    CREATE TABLE "Appeal" ("entityType" "EntityType", "entityId" int, status "AppealStatus");
  `);
  await applyCsamReportListing((sql) => holder.db.exec(sql));
});

const runOnPglite = async (strings: TemplateStringsArray, values: unknown[]) => {
  const flat = Prisma.sql(strings, ...(values as never[]));
  return holder.db.query(flat.text, flat.values as unknown[]);
};

beforeEach(async () => {
  vi.clearAllMocks();
  Object.assign(holder, {
    tagLevel: 1,
    minor: false,
    poi: false,
    failLegRead: false,
    failHashFill: false,
  });
  dbMock.dbWrite.$executeRaw.mockImplementation((async (
    strings: TemplateStringsArray,
    ...values: unknown[]
  ) => {
    if (holder.failHashFill && strings.join('').includes('COALESCE("pHash", '))
      throw new Error('fill failed');
    return (await runOnPglite(strings, values)).affectedRows ?? 0;
  }) as never);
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
      return [{ id: 10, name: 'tag', type: 'Label', nsfwLevel: holder.tagLevel, confidence: 90 }];
    if (holder.failLegRead && text.includes(' AS leg')) throw new Error('read failed');
    if (text.includes('is_new_user')) return [{ isNewUser: false }];
    if (
      text.includes(' AS kept ') ||
      text.includes(' AS leg') ||
      text.includes('FROM "Image" i WHERE i.id') ||
      text.includes('SELECT ingestion, "blockedFor", "nsfwLevel" FROM "Image"') ||
      text.includes('SELECT "blockedFor" FROM "Image"') ||
      text.includes('AS "judgeFloor" FROM "Image"') ||
      text.includes('RETURNING ingestion') ||
      text.includes('"JobQueue"')
    )
      return (await runOnPglite(strings, values)).rows;
    return [{ poi: holder.poi, minor: holder.minor, hasResource: false }];
  }) as never);
  await holder.db.exec(`
    ${csamCaseCleanupSql({ id: IMAGE, url: URL })}
    TRUNCATE "Image", "CsamReport", "CsamReportListedImage", "ImageCdnModeratorDelete", "BlockedImage", "JobQueue";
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

const row = async () =>
  (await holder.db.query<Record<string, unknown>>(`SELECT * FROM "Image" WHERE id = $1`, [IMAGE]))
    .rows[0];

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

  describe.each(LEGS.filter(({ leg }) => leg === 'url-sibling' || leg === 'held-url'))(
    'on an image withheld by its $leg leg',
    ({ leg, mark }) => {
      it('takes a higher level and the minor flag from a refused verdict, and nothing else', async () => {
        await holder.db.query(
          `INSERT INTO "Image" (id, url, "userId", ingestion, "nsfwLevel") VALUES ($1, $2, $3, 'Scanned', 2)`,
          [IMAGE, URL, OWNER]
        );
        await holder.db.exec(mark);
        const before = await row();
        Object.assign(holder, { tagLevel: 8, minor: true });

        const outcome = await scan(log, { ingestion: 'Scanned', nsfwLevel: 2, needsReview: null });

        expect(outcome).toMatchObject({
          ingestion: 'Scanned',
          nsfwLevel: 8,
          refused: leg,
          tightened: { minor: true },
        });
        expect(await row()).toEqual({ ...before, nsfwLevel: 8, minor: true });
      });

      it('takes the poi flag from a refused verdict', async () => {
        await holder.db.query(
          `INSERT INTO "Image" (id, url, "userId", ingestion, "nsfwLevel") VALUES ($1, $2, $3, 'Scanned', 2)`,
          [IMAGE, URL, OWNER]
        );
        await holder.db.exec(mark);
        const before = await row();
        Object.assign(holder, { tagLevel: 2, poi: true });

        const outcome = await scan(log, { ingestion: 'Scanned', nsfwLevel: 2, needsReview: null });

        expect(outcome).toMatchObject({ refused: leg, tightened: { minor: false } });
        expect(await row()).toEqual({ ...before, poi: true });
      });

      it('keeps a locked level against a refused verdict that rates it higher', async () => {
        await holder.db.query(
          `INSERT INTO "Image" (id, url, "userId", ingestion, "nsfwLevel", "nsfwLevelLocked") VALUES ($1, $2, $3, 'Scanned', 2, true)`,
          [IMAGE, URL, OWNER]
        );
        await holder.db.exec(mark);
        const before = await row();
        holder.tagLevel = 8;

        const outcome = await scan(log, { ingestion: 'Scanned', nsfwLevel: 2, needsReview: null });

        expect(outcome).toMatchObject({ nsfwLevel: 2, refused: leg });
        expect(await row()).toEqual(before);
      });

      it('changes nothing on a refused verdict that rates it lower', async () => {
        await holder.db.query(
          `INSERT INTO "Image" (id, url, "userId", ingestion, "nsfwLevel") VALUES ($1, $2, $3, 'Scanned', 16)`,
          [IMAGE, URL, OWNER]
        );
        await holder.db.exec(mark);
        const before = await row();

        const outcome = await scan(log, { ingestion: 'Scanned', nsfwLevel: 16, needsReview: null });

        expect(outcome).toMatchObject({ nsfwLevel: 16, refused: leg });
        expect(outcome.tightened).toBeUndefined();
        expect(await row()).toEqual(before);
      });
    }
  );

  it('takes the skip path, keeping the stored hash, when the withheld read fails', async () => {
    await holder.db.exec(`
      INSERT INTO "Image" (id, url, "userId", ingestion, "nsfwLevel", "needsReview", "pHash")
        VALUES (${IMAGE}, '${URL}', ${OWNER}, 'Pending', 0, 'csam', 5);
    `);
    const before = await row();
    holder.failLegRead = true;

    const outcome = await scan(log, {
      ingestion: 'Pending',
      nsfwLevel: 0,
      needsReview: 'csam',
      pHash: BigInt(42),
    });

    expect(outcome).toMatchObject({ ingestion: 'Pending', nsfwLevel: 0, refused: 'unknown' });
    expect(await row()).toEqual(before);
    expect(
      loggingMock.logToAxiom.mock.calls.filter(
        ([line]) => (line as { name?: string }).name === 'scan-lift-withheld'
      )
    ).toEqual([
      [
        {
          type: 'warning',
          name: 'scan-lift-withheld',
          imageId: IMAGE,
          leg: 'unknown',
          webhook: log.name,
        },
        'webhooks',
      ],
    ]);
  });

  it('reports a Scanned image whose withheld read fails as unknown, and none of its lift side effects run', async () => {
    await holder.db.query(
      `INSERT INTO "Image" (id, url, "userId", ingestion, "nsfwLevel") VALUES ($1, $2, $3, 'Scanned', 16)`,
      [IMAGE, URL, OWNER]
    );
    await holder.db.exec(shared('a row on its url blocked as CSAM'));
    const before = await row();
    holder.failLegRead = true;
    const image = { id: IMAGE, userId: OWNER, type: 'image', postId: null } as unknown as ScanImage;

    const outcome = await scan(log, { ingestion: 'Scanned', nsfwLevel: 16, needsReview: null });
    vi.clearAllMocks();
    await applyIngestionSideEffects({ image, outcome });

    expect(outcome).toMatchObject({ ingestion: 'Scanned', nsfwLevel: 16, refused: 'unknown' });
    expect(await row()).toEqual(before);
    // Knights, the New Order queue, review tags and search all go through the database.
    expect(dbCalls()).toBe(0);
  });

  it('runs the lift side effects for the same image when its verdict lands (control)', async () => {
    await holder.db.query(
      `INSERT INTO "Image" (id, url, "userId", ingestion, "nsfwLevel") VALUES ($1, $2, $3, 'Scanned', 16)`,
      [IMAGE, URL, OWNER]
    );
    const image = { id: IMAGE, userId: OWNER, type: 'image', postId: null } as unknown as ScanImage;

    const outcome = await scan(log, { ingestion: 'Scanned', nsfwLevel: 16, needsReview: null });
    vi.clearAllMocks();
    await applyIngestionSideEffects({ image, outcome });

    expect(outcome.refused).toBeUndefined();
    expect(dbCalls()).toBeGreaterThan(0);
  });

  it('still refuses the lift when filling the missing hash fails', async () => {
    await holder.db.exec(`
      INSERT INTO "Image" (id, url, "userId", ingestion, "nsfwLevel", "needsReview")
        VALUES (${IMAGE}, '${URL}', ${OWNER}, 'Pending', 0, 'csam');
    `);
    const before = await row();
    holder.failHashFill = true;

    const outcome = await scan(log, {
      ingestion: 'Pending',
      nsfwLevel: 0,
      needsReview: 'csam',
      pHash: BigInt(42),
    });

    expect(outcome.refused).toBe('on-row');
    expect(await row()).toEqual(before);
    expect(
      loggingMock.logToAxiom.mock.calls.some(
        ([line]) => (line as { name?: string }).name === 'scan-fill-phash'
      )
    ).toBe(true);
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

// Decision (civitai/civitai#12225, scan-age-verdict rollout): a scan only ever sets "minor"; only a moderator clears it.
// Each write below is `"minor" = "minor" OR <scan>`. If one becomes a plain assignment, a clean
// rescan quietly unmarks a minor.
describe('a clean scan never clears a stored minor flag', () => {
  const seedMinor = (ingestion: string, nsfwLevel: number, blockedFor: string | null = null) =>
    holder.db.query(
      `INSERT INTO "Image" (id, url, "userId", ingestion, "nsfwLevel", "blockedFor", minor) VALUES ($1, $2, $3, $4, $5, $6, true)`,
      [IMAGE, URL, OWNER, ingestion, nsfwLevel, blockedFor]
    );

  it('on the verdict write', async () => {
    await seedMinor('Scanned', 16);

    const outcome = await scan(IMAGE_SCANNING_LOG, {
      ingestion: 'Scanned',
      nsfwLevel: 16,
      needsReview: null,
    });

    expect(outcome.refused).toBeUndefined();
    expect(await row()).toMatchObject({
      nsfwLevel: 1,
      scanJobs: { workflowId: 'wf' },
      minor: true,
    });
  });

  it('on the tightening write of a refused verdict', async () => {
    await seedMinor('Scanned', 2);
    await holder.db.exec(shared('a row on its url blocked as CSAM'));

    const outcome = await scan(IMAGE_SCANNING_LOG, {
      ingestion: 'Scanned',
      nsfwLevel: 2,
      needsReview: null,
    });

    expect(outcome.refused).toBe('url-sibling');
    expect(await row()).toMatchObject({ scanJobs: null, minor: true });
  });

  it('on the flag write of a row kept from the scan', async () => {
    await seedMinor('Blocked', 32, 'moderated');

    const outcome = await scan(IMAGE_SCANNING_LOG, {
      ingestion: 'Blocked',
      nsfwLevel: 32,
      needsReview: null,
    });

    expect(outcome.refused).toBeUndefined();
    expect(await row()).toMatchObject({ ingestion: 'Blocked', scanJobs: null, minor: true });
  });
});

const dbCalls = () =>
  dbMock.dbWrite.$queryRaw.mock.calls.length +
  dbMock.dbWrite.$executeRaw.mock.calls.length +
  dbMock.dbWrite.$executeRawUnsafe.mock.calls.length +
  dbMock.dbRead.$queryRaw.mock.calls.length;

describe('the side effects of a refused scan verdict', () => {
  const image = { id: IMAGE, userId: OWNER, type: 'image', postId: 9 } as unknown as ScanImage;
  const refused = {
    ingestion: 'Scanned',
    blockedFor: null,
    reviewKey: null,
    refused: 'url-sibling',
  };

  it('runs none for a refused verdict that changed nothing', async () => {
    await applyIngestionSideEffects({ image, outcome: refused } as never);
    expect(dbCalls()).toBe(0);
  });

  // No song, model, article or comic shows the image.
  beforeEach(() => {
    vi.mocked(dbMock.dbWrite.$queryRaw).mockResolvedValue([] as never);
  });

  const queried = (fragment: string) =>
    dbMock.dbWrite.$queryRaw.mock.calls.some(([strings]) =>
      (strings as unknown as string[]).join('').includes(fragment)
    );
  const tighten = (minor: boolean, postId: number | null = 9) =>
    applyIngestionSideEffects({
      image: { ...image, postId },
      outcome: { ...refused, tightened: { minor } },
    } as never);
  // The images index is retired; the search Update reaches the database through the songs queue.
  const SEARCH_UPDATE = 'SELECT id, type::text FROM "Image"';
  // A written minor flag requeues the models showing the image without first reading the flag.
  const MINOR_REQUEUE = 'FROM "ModelVersionShowcaseItem"';
  const LEVEL_ONLY_READ = 'AND minor';

  it.each([true, false])(
    'queues the search update for a refused verdict that tightened the row (minor %s)',
    async (minor) => {
      await tighten(minor);
      expect(queried(SEARCH_UPDATE)).toBe(true);
    }
  );

  it('requeues the documents showing the image when the tightening set the minor flag', async () => {
    await tighten(true);
    expect(queried(MINOR_REQUEUE)).toBe(true);
    expect(queried(LEVEL_ONLY_READ)).toBe(false);
  });

  it('only checks the stored minor flag when the tightening raised the level alone', async () => {
    await tighten(false);
    expect(queried(LEVEL_ONLY_READ)).toBe(true);
    expect(queried(MINOR_REQUEUE)).toBe(false);
    expect(queried('FROM "Article"')).toBe(true);
  });

  it.each([
    [9, true],
    [null, false],
  ])(
    'recomputes the level of the post (%s) of an image a refused verdict tightened: %s',
    async (postId, onPost) => {
      await tighten(false, postId);
      const recomputed = dbMock.dbWrite.$executeRawUnsafe.mock.calls.some(([sql]) =>
        String(sql).includes(`update_post_nsfw_levels(ARRAY[${postId}])`)
      );
      expect(recomputed).toBe(onPost);
      // bustCachesForPosts reads the post's model before busting its caches.
      expect(queried('m."userId" = p."userId"')).toBe(onPost);
    }
  );
});

describe('the scan queue row of a refused verdict', () => {
  // Nothing re-queues a refused image when its withhold is released, so its row is parked rather
  // than dropped, and the ingest cron's re-check un-parks it once nothing withholds the image.
  const REPORTED = shared('its listing on a CSAM report');
  const OTHER = IMAGE + 1;
  const queue = async () =>
    (
      await holder.db.query<{ entityId: number; data: Record<string, string> | null }>(
        `SELECT "entityId", data FROM "JobQueue" ORDER BY "entityId"`
      )
    ).rows;
  const insertPending = (id = IMAGE, url = URL) =>
    holder.db.query(
      `INSERT INTO "Image" (id, url, "userId", ingestion, "nsfwLevel") VALUES ($1, $2, $3, 'Pending', 0)`,
      [id, url, OWNER]
    );
  const enqueue = (id = IMAGE) =>
    holder.db.query(
      `INSERT INTO "JobQueue" (type, "entityType", "entityId") VALUES ('ImageScan', 'Image', $1)`,
      [id]
    );
  const scanAndSettle = async () => {
    const outcome = await scan(LEGACY_SCAN_LOG, {
      ingestion: 'Pending',
      nsfwLevel: 0,
      needsReview: null,
    });
    await settleImageScanJobQueue(IMAGE, outcome);
    return outcome;
  };
  const release = () => holder.db.exec(`TRUNCATE "CsamReport", "CsamReportListedImage";`);

  it('is parked, not dropped, when the withheld fence refuses the lift', async () => {
    await insertPending();
    await enqueue();
    await holder.db.exec(REPORTED);

    expect(await scanAndSettle()).toMatchObject({ refused: 'CsamReport' });
    expect(await queue()).toEqual([
      { entityId: IMAGE, data: { withheldRefusedAt: expect.any(String) } },
    ]);
  });

  it('is dropped when the verdict lands (control)', async () => {
    await insertPending();
    await enqueue();

    expect((await scanAndSettle()).refused).toBeUndefined();
    expect(await queue()).toEqual([]);
  });

  it('is un-parked once nothing withholds the image', async () => {
    await insertPending();
    await holder.db.exec(REPORTED);
    await scanAndSettle();
    await release();

    expect(await unparkReleasedImageScans()).toEqual({ checked: 1, unparked: 1 });
    expect(await queue()).toEqual([{ entityId: IMAGE, data: null }]);
  });

  it('stays parked while the image is withheld, stamped as checked', async () => {
    await insertPending();
    await holder.db.exec(REPORTED);
    await scanAndSettle();

    expect(await unparkReleasedImageScans()).toEqual({ checked: 1, unparked: 0 });
    expect(await queue()).toEqual([
      {
        entityId: IMAGE,
        data: { withheldRefusedAt: expect.any(String), withheldCheckedAt: expect.any(String) },
      },
    ]);
  });

  it('is parked again, and the image not lifted, when it is withheld again before the rescan lands', async () => {
    await insertPending();
    await holder.db.exec(REPORTED);
    await scanAndSettle();
    await release();
    await unparkReleasedImageScans();
    await holder.db.exec(REPORTED);

    expect(await scanAndSettle()).toMatchObject({ ingestion: 'Pending', refused: 'CsamReport' });
    expect(await stored()).toMatchObject({ ingestion: 'Pending', nsfwLevel: 0 });
    expect(await queue()).toEqual([
      { entityId: IMAGE, data: { withheldRefusedAt: expect.any(String) } },
    ]);
  });

  it('re-checks the least recently checked rows first, so a row still withheld does not hold the others back', async () => {
    await insertPending();
    await insertPending(OTHER, 'another-url');
    await holder.db.exec(REPORTED);
    await holder.db.query(
      `INSERT INTO "JobQueue" (type, "entityType", "entityId", data) VALUES
        ('ImageScan', 'Image', $1, '{"withheldRefusedAt": "2026-01-01T00:00:00"}'),
        ('ImageScan', 'Image', $2, '{"withheldRefusedAt": "2026-01-02T00:00:00"}')`,
      [IMAGE, OTHER]
    );

    expect(await unparkReleasedImageScans(1)).toEqual({ checked: 1, unparked: 0 });
    expect(await unparkReleasedImageScans(1)).toEqual({ checked: 1, unparked: 1 });
    expect((await queue()).map((r) => r.data === null)).toEqual([false, true]);
  });
});
