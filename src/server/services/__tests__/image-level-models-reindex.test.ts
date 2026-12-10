import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ImageService from '~/server/services/image.service';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { IMAGE_WRITE_TABLES_SQL } from '~/__tests__/pglite-image-writes';
import { pgliteKysely } from '~/__tests__/pglite-kysely';
import {
  CSAM_LINK_TABLES_SQL,
  WITHHELD_TABLES_SQL,
} from '../../../../packages/civitai-shared/src/__tests__/csam-restriction-cases';

vi.setConfig({ hookTimeout: 60_000 });

// The Knights level (`writeKnightsLevel`) and the resolving UPDATE run on PGlite, one per block.
const holder = vi.hoisted(() => ({ pg: null as unknown as PGlite }));
vi.mock('~/server/db/kyselyDb', () => {
  const db = pgliteKysely(() => holder.pg);
  return { kyselyRead: db, kyselyWrite: db };
});

vi.mock('~/server/services/image.service', async (importOriginal) => ({
  ...(await importOriginal<typeof ImageService>()),
  queueImageSearchIndexUpdate: vi.fn(() => Promise.resolve()),
}));
vi.mock('~/server/services/image-models-reindex.service', () => ({
  queueDocumentsForImageMinorChanges: vi.fn(async () => undefined),
  queueArticlesAndComicsForImages: vi.fn(async () => undefined),
}));
vi.mock('../../../../event-engine-common/services/metrics', () => ({
  MetricService: class {
    fetch = vi.fn();
  },
}));
vi.mock('../../../../event-engine-common/feeds', () => ({ ImagesFeed: class {} }));
vi.mock('../../../../event-engine-common/services/cache', () => ({ CacheService: class {} }));

import { applyIngestionSideEffects, type ScanImage } from '../image-scan-pipeline';
import {
  raiseOwnImageNsfwLevel,
  resolveIngestionError,
  setImageNsfwLevelFromKnights,
  updateNsfwLevel,
} from '~/server/services/image.service';
import { queueDocumentsForImageMinorChanges } from '~/server/services/image-models-reindex.service';
import { ImageIngestionStatus } from '~/shared/utils/prisma/enums';
import { scanMinorCounts } from '~/server/metrics/__tests__/scan-minor-counts';

const IMAGE_ID = 88;

beforeEach(() => {
  vi.clearAllMocks();
});

describe('applyIngestionSideEffects: models index', () => {
  const image = (postId: number | null) =>
    ({
      id: IMAGE_ID,
      userId: 2,
      type: 'image',
      metadata: {},
      postId,
      nsfwLevel: 4,
      ingestion: ImageIngestionStatus.Scanned,
    } as unknown as ScanImage);
  const scanned = { ingestion: ImageIngestionStatus.Scanned } as Parameters<
    typeof applyIngestionSideEffects
  >[0]['outcome'];

  it('hands a scanned post image over as re-rated', async () => {
    await applyIngestionSideEffects({ image: image(10), outcome: scanned });

    expect(queueDocumentsForImageMinorChanges).toHaveBeenCalledWith({ levelImageIds: [IMAGE_ID] });
  });

  it('hands over an image on no post too: it may be an article cover', async () => {
    await applyIngestionSideEffects({ image: image(null), outcome: scanned });

    expect(queueDocumentsForImageMinorChanges).toHaveBeenCalledWith({ levelImageIds: [IMAGE_ID] });
  });

  // The rollout compares this counter across the scan-age-verdict flip: keep its name and meaning.
  it('counts a scan sent to minor review, and only that', async () => {
    const before = await scanMinorCounts();
    await applyIngestionSideEffects({
      image: image(10),
      outcome: { ...scanned, reviewKey: 'minor' },
    });
    await applyIngestionSideEffects({
      image: image(10),
      outcome: { ...scanned, reviewKey: 'tag' },
    });
    await applyIngestionSideEffects({ image: image(10), outcome: scanned });
    expect(await scanMinorCounts()).toEqual({ ...before, reviews: before.reviews + 1 });
  });
});

describe('resolveIngestionError: models index', () => {
  beforeAll(async () => {
    holder.pg = new PGlite();
    await holder.pg.exec(IMAGE_WRITE_TABLES_SQL);
    await holder.pg.exec(`INSERT INTO "User" (id) VALUES (99)`);
  });
  afterAll(() => holder.pg.close());

  const arm = async (postId: number | null) => {
    await holder.pg.exec(`DELETE FROM "Image"`);
    await holder.pg.query(
      `INSERT INTO "Image" (id, url, ingestion, "userId", "postId") VALUES ($1, $2, 'Error', 99, $3)`,
      [IMAGE_ID, 'https://example.com/legacy.jpeg', postId]
    );
    dbMock.dbRead.image.findUnique.mockResolvedValue({
      ingestion: 'Error',
      postId,
      userId: 99,
      metadata: {},
      url: 'https://example.com/legacy.jpeg',
      blockedFor: null,
      needsReview: null,
      user: { bannedAt: null, deletedAt: null },
    } as never);
  };

  it('hands the re-rated post image over', async () => {
    await arm(10);

    await resolveIngestionError({ csamReview: true, id: IMAGE_ID, nsfwLevel: 8, userId: 7 });

    expect(queueDocumentsForImageMinorChanges).toHaveBeenCalledWith({ levelImageIds: [IMAGE_ID] });
  });

  it('hands over an image on no post too', async () => {
    await arm(null);

    await resolveIngestionError({ csamReview: true, id: IMAGE_ID, nsfwLevel: 8, userId: 7 });

    expect(queueDocumentsForImageMinorChanges).toHaveBeenCalledWith({ levelImageIds: [IMAGE_ID] });
  });
});

describe('level setters: models index', () => {
  const updatedPost = (postId: number | null) =>
    dbMock.dbWrite.$queryRaw.mockResolvedValueOnce([{ postId }] as never);

  beforeAll(async () => {
    holder.pg = new PGlite();
    await holder.pg.exec(CSAM_LINK_TABLES_SQL);
    await holder.pg.exec(`
      CREATE TYPE "ImageIngestionStatus" AS ENUM ('Pending', 'Scanned', 'Error', 'Blocked', 'NotFound', 'Rescan');
      CREATE TABLE "Image" (
        id int PRIMARY KEY, url text NOT NULL DEFAULT 'key', type text NOT NULL DEFAULT 'image',
        ingestion "ImageIngestionStatus" NOT NULL DEFAULT 'Scanned', "needsReview" text, "blockedFor" text,
        minor boolean NOT NULL DEFAULT false, poi boolean NOT NULL DEFAULT false,
        "acceptableMinor" boolean NOT NULL DEFAULT false, "tosViolation" boolean NOT NULL DEFAULT false,
        "modelRestricted" boolean NOT NULL DEFAULT false, "nsfwLevel" int NOT NULL DEFAULT 4,
        "nsfwLevelLocked" boolean NOT NULL DEFAULT false, "userId" int NOT NULL DEFAULT 2, "pHash" bigint,
        "postId" int, metadata jsonb, "updatedAt" timestamp
      );
      ${WITHHELD_TABLES_SQL}
      ALTER TABLE "User" ADD COLUMN "deletedAt" timestamp;
      ALTER TABLE "Model" ADD COLUMN status text, ADD COLUMN "deletedAt" timestamp;
      ALTER TABLE "ModelVersion" ADD COLUMN status text;
      CREATE TABLE "KnightsQueueItem" (id int PRIMARY KEY, "imageId" int, status text, "minRank" text,
        "resolvedValue" text, reason text,
        "questionKey" text NOT NULL DEFAULT 'knights.image.nsfwLevel');
      CREATE TABLE "KnightsVote" ("itemId" int, stage text, answer text, weight float, "blockReason" text);
      CREATE TABLE "ModActivity" (id serial PRIMARY KEY, "userId" int, "entityType" text, activity text,
        "entityId" int, details jsonb);
    `);
  });
  afterAll(() => holder.pg.close());
  /** The image a Knights level is written to, on post `postId`. */
  const knightsImage = async (postId: number | null) => {
    await holder.pg.exec(`TRUNCATE "Image"`);
    await holder.pg.query(`INSERT INTO "Image" (id, "postId") VALUES ($1, $2)`, [IMAGE_ID, postId]);
  };

  it('a Knights level hands the re-rated post image over', async () => {
    await knightsImage(10);

    await setImageNsfwLevelFromKnights({ id: IMAGE_ID, nsfwLevel: 8, userId: 7 });

    expect(queueDocumentsForImageMinorChanges).toHaveBeenCalledWith({ levelImageIds: [IMAGE_ID] });
  });

  it("an owner's raise hands the re-rated post image over", async () => {
    updatedPost(10);

    await raiseOwnImageNsfwLevel({ id: IMAGE_ID, nsfwLevel: 4, userId: 7 });

    expect(queueDocumentsForImageMinorChanges).toHaveBeenCalledWith({ levelImageIds: [IMAGE_ID] });
  });

  it('a Knights level hands over an image on no post too', async () => {
    await knightsImage(null);

    await setImageNsfwLevelFromKnights({ id: IMAGE_ID, nsfwLevel: 8, userId: 7 });

    expect(queueDocumentsForImageMinorChanges).toHaveBeenCalledWith({ levelImageIds: [IMAGE_ID] });
  });

  it("an owner's raise hands over an image on no post too", async () => {
    updatedPost(null);

    await raiseOwnImageNsfwLevel({ id: IMAGE_ID, nsfwLevel: 4, userId: 7 });

    expect(queueDocumentsForImageMinorChanges).toHaveBeenCalledWith({ levelImageIds: [IMAGE_ID] });
  });

  it('a recompute hands its images over', async () => {
    await updateNsfwLevel([IMAGE_ID, 89]);

    expect(queueDocumentsForImageMinorChanges).toHaveBeenCalledWith({
      levelImageIds: [IMAGE_ID, 89],
    });
  });
});
