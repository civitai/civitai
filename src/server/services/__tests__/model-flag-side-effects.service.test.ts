import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { Prisma } from '@prisma/client';
import {
  CSAM_LINK_TABLES_SQL,
  WITHHELD_TABLES_SQL,
} from '../../../../packages/civitai-shared/src/__tests__/csam-restriction-cases';

// Unit tests for applyModelFlagSideEffects — the post-update flag fan-out
// extracted from upsertModel (model tag/search-index refresh, gallery cache
// bust, and minor/poi propagation onto the model's images).
// model.service.ts has a very large import graph, so most of its transitive
// service/db/search dependencies are stubbed out below to keep this a real
// unit test rather than an integration test.

const {
  mockModelTagRefresh,
  mockModelVotableBust,
  mockModelsQueueUpdate,
  mockCollectionsReindex,
  mockArticlesReindex,
  mockQueueImageSearchIndexUpdate,
  mockBustMvCache,
  mockPurgeShowcaseEdge,
  mockQueueImageDocuments,
} = vi.hoisted(() => ({
  mockQueueImageDocuments: vi.fn(async () => undefined),
  mockPurgeShowcaseEdge: vi.fn(),
  mockModelTagRefresh: vi.fn(),
  mockModelVotableBust: vi.fn(),
  mockModelsQueueUpdate: vi.fn(),
  mockCollectionsReindex: vi.fn(),
  mockArticlesReindex: vi.fn(),
  mockQueueImageSearchIndexUpdate: vi.fn(),
  mockBustMvCache: vi.fn(),
}));

vi.mock('~/server/db/db-lag-helpers', () => ({
  preventReplicationLag: vi.fn(),
  getDbWithoutLag: vi.fn(async () => mockDbRead),
  preventModelVersionLagBatch: vi.fn(),
}));
vi.mock('~/server/db/pgDb', () => ({ pgDbRead: {}, pgDbWrite: {}, pgDbReadLong: {} }));
// Showcase busts query on their own; they are covered by version-showcase tests.
vi.mock('~/server/clickhouse/client', () => ({ clickhouse: null, Tracker: class {} }));
vi.mock('~/server/flipt/client', () => ({ isFlipt: vi.fn(() => false), FLIPT_FEATURE_FLAGS: {} }));
vi.mock('~/server/metrics', () => ({ modelMetrics: {} }));
vi.mock('~/server/redis/caches', () => ({
  dataForModelsCache: { refresh: vi.fn() },
  modelTagCache: { refresh: mockModelTagRefresh },
  modelVotableTagsCache: { bust: mockModelVotableBust },
  userBasicCache: {},
  userModelCountCache: { refresh: vi.fn() },
}));

vi.mock('~/server/services/collection-index-sync', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  queueModelCollectionsReindex: mockCollectionsReindex,
}));
vi.mock('~/server/services/article-cover-reindex', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  queueModelArticlesReindex: mockArticlesReindex,
}));
vi.mock('~/server/search-index', () => ({
  collectionsSearchIndex: { queueUpdate: vi.fn() },
  imagesMetricsSearchIndex: { queueUpdate: vi.fn() },
  modelsSearchIndex: { queueUpdate: mockModelsQueueUpdate },
}));
vi.mock('~/server/services/auction.service', () => ({
  deleteBidsForModel: vi.fn(),
  getLastAuctionReset: vi.fn(),
}));
vi.mock('~/server/services/buzz.service', () => ({
  getMultiAccountTransactionsByPrefix: vi.fn(),
  getUserBuzzAccountByAccountTypes: vi.fn(),
  refundMultiAccountTransaction: vi.fn(),
}));
vi.mock('~/server/services/blocked-browsing-tags.service', () => ({
  enforceBlockedBrowsingTagsForModels: vi.fn(),
}));
vi.mock('~/server/services/blocklist.service', () => ({
  throwOnBlockedLinkDomain: vi.fn(),
  throwOnBlockedUserContent: vi.fn(),
}));
vi.mock('~/server/services/collection.service', () => ({
  getAvailableCollectionItemsFilterForUser: vi.fn(),
  getUserCollectionPermissionsById: vi.fn(),
  saveItemInCollections: vi.fn(),
}));
vi.mock('~/server/services/cosmetic.service', () => ({ getCosmeticsForEntity: vi.fn() }));
vi.mock('~/server/services/creator-program.service', () => ({
  getValidCreatorMembershipMap: vi.fn(),
}));
vi.mock('~/server/services/generation/generation.service', () => ({
  getUnavailableResources: vi.fn(),
}));
vi.mock('~/server/services/image.service', () => ({
  getImagesForModelVersion: vi.fn(),
  getImagesForModelVersionCache: {},
  queueImageSearchIndexUpdate: mockQueueImageSearchIndexUpdate,
}));
vi.mock('~/server/services/image-models-reindex.service', () => ({
  queueDocumentsForImageMinorChanges: mockQueueImageDocuments,
}));
vi.mock('~/server/services/model-file.service', () => ({ getFilesForModelVersionCache: {} }));
vi.mock('~/server/services/model-version.service', () => ({
  bustMvCache: mockBustMvCache,
  createModelVersionPostFromTraining: vi.fn(),
  publishModelVersionsWithEarlyAccess: vi.fn(),
  purgePublicModelShowcaseEdgeCache: mockPurgeShowcaseEdge,
}));
vi.mock('~/server/services/subscriptions.service', () => ({ getHighestTierSubscription: vi.fn() }));
vi.mock('~/server/services/system-cache', () => ({ getCategoryTags: vi.fn() }));
vi.mock('~/server/services/user.service', () => ({
  deleteBasicDataForUser: vi.fn(),
  getCosmeticsForUsers: vi.fn(),
  getProfilePicturesForUsers: vi.fn(),
}));
vi.mock('~/server/utils/cache-helpers', () => ({
  bustFetchThroughCache: vi.fn(),
  fetchThroughCache: vi.fn(),
}));
vi.mock('~/utils/s3-utils', () => ({ deleteModelFileObjects: vi.fn() }));
vi.mock('~/utils/storage-resolver', () => ({ deregisterFileLocationsBatch: vi.fn() }));

import {
  applyModelFlagSideEffects,
  privateModelFromTraining,
} from '~/server/services/model.service';
import { getHighestTierSubscription } from '~/server/services/subscriptions.service';
import { SearchIndexUpdateQueueAction } from '~/server/common/enums';
import { withoutShowcaseQueries } from '~/__tests__/mocks/showcase-queries';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { logToAxiom } from '~/server/logging/client';
import { redisMock } from '~/__tests__/mocks/redis.mock';
const mockDbRead = dbMock.dbRead;
const mockDbWrite = dbMock.dbWrite;
const mockRedisDel = redisMock.redis.del;

const baseBefore = {
  poi: false,
  minor: false,
  sfwOnly: false,
  nsfw: false,
  gallerySettings: { level: 1 },
};

const baseAfter = {
  id: 42,
  name: 'Test Model',
  description: 'A description',
  poi: false,
  nsfw: false,
  minor: false,
  sfwOnly: false,
  status: 'Published' as const,
  gallerySettings: { level: 1 },
};

// The showcase refresh after a flag change reads too; these tests are about the image sync.
const imageSyncCalls = () => withoutShowcaseQueries(mockDbWrite.$queryRaw);

// $queryRaw is called as a template tag: [strings, ...values].
function imageUpdateCall() {
  const [strings, ...values] = imageSyncCalls()[0];
  const query = Prisma.sql(strings as TemplateStringsArray, ...values);
  return { sql: query.sql, text: query.text, values: query.values };
}

/** Runs the image UPDATE the call made against real tables holding one image on version 100. */
async function imageAfterUpdate(image: { minor: boolean; poi: boolean }) {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE TABLE "Post" (id int PRIMARY KEY, "modelVersionId" int);
      CREATE TABLE "Image" (id int PRIMARY KEY, "postId" int, minor boolean, poi boolean);
      INSERT INTO "Post" VALUES (1, 100);
    `);
    await db.query('INSERT INTO "Image" VALUES (900, 1, $1, $2)', [image.minor, image.poi]);
    const { text, values } = imageUpdateCall();
    const INT4_OID = 23;
    await db.query(text, values, {
      paramTypes: values.map((v) => (Number.isInteger(v) ? INT4_OID : 0)),
    });
    const { rows } = await db.query<{ minor: boolean; poi: boolean }>(
      'SELECT minor, poi FROM "Image" WHERE id = 900'
    );
    return rows[0];
  } finally {
    await db.close();
  }
}

const QUEUED = 900; // in the CSAM queue: withheld
const ON_BLOCKED_FILE = 901; // shares its file with a row blocked for a list naming CSAM: withheld
const CLEAN = 902; // R-rated, flagged by the model sync alone
const OWNER_FLAGGED = 903; // R-rated, its owner's own minor:true, no ruling since
const OWNER_RULED = 904; // R-rated, its owner's own minor:true, then the minor queue's clear
// Any user who can see a version may post to it, so the sync reaches other users' images too.
const OTHER_USERS = 905; // on another user's post on the version, flagged by the sync alone
const OTHER_USERS_OWNER_FLAGGED = 906; // on another user's post, its owner's own minor:true
const OWNER_FLAGGED_PG = 907; // PG, its owner's own minor:true, no ruling since
const OWNER_AFFIRMED = 908; // its owner's own minor:true, then a moderator's minor:true
const OWNER_CLEARED = 909; // its owner's own minor:true, then a moderator's minor:false
const OWNER_KEPT = 910; // PG, its owner's own minor:true, then the minor queue's accept that kept it
const OWNER_RESTORED = 911; // its owner's own minor:true, then an unblock out of the minor queue
// No owner flag: a scan or the model sync set these, and a moderator then ruled on the image.
const MOD_KEPT = 912; // the minor queue's accept that kept it
const MOD_SET = 913; // a moderator's own minor:true
const MOD_RESTORED = 914; // the main app's unblock out of the minor queue that kept it
const MOD_KEPT_THEN_RESTORE_CLEARED = 917; // a kept accept, then an unblock that cleared the flag
const MOD_ACCEPT_CLEARED = 918; // a minor-queue accept that left the flag off
const REVIEW_ONLY = 919; // a minor-queue `review` row alone: the cooldown's, not a kept ruling
const MOD_KEPT_THEN_CLEARED = 915; // a kept accept, then a moderator's minor:false
const MOD_CLEARED_THEN_KEPT = 916; // the minor queue's clear, then a kept accept

/**
 * Runs the image UPDATE the call made against a gallery on version 100, with the withheld rule's
 * tables, and returns each gallery image's `read` flag.
 */
async function galleryAfterUpdate(
  minor: boolean,
  { poi = false, read = 'minor' }: { poi?: boolean; read?: 'minor' | 'poi' } = {}
) {
  const db = new PGlite();
  try {
    await db.exec(CSAM_LINK_TABLES_SQL);
    await db.exec(`
      CREATE TYPE "MediaType" AS ENUM ('image', 'video', 'audio');
      CREATE TABLE "Image" (
        id int PRIMARY KEY, url text NOT NULL, type "MediaType" NOT NULL DEFAULT 'image',
        ingestion text NOT NULL DEFAULT 'Scanned', "needsReview" text, "blockedFor" text,
        minor boolean NOT NULL, poi boolean NOT NULL DEFAULT false, "userId" int NOT NULL DEFAULT 7,
        "pHash" bigint, "postId" int, "nsfwLevel" int NOT NULL DEFAULT 4
      );
      CREATE TABLE "ModActivity" (
        "entityType" text, "entityId" int, activity text, details jsonb, "createdAt" timestamp
      );
      ${WITHHELD_TABLES_SQL}
      INSERT INTO "Post" (id, "modelVersionId", "userId") VALUES (1, 100, 7), (2, 200, 7), (3, 100, 8);
    `);
    await db.query(
      `INSERT INTO "Image" (id, url, "needsReview", minor, "postId") VALUES
        (${QUEUED}, 'key-a', 'csam', $1, 1), (${ON_BLOCKED_FILE}, 'key-b', NULL, $1, 1),
        (${CLEAN}, 'key-c', NULL, $1, 1), (${OWNER_FLAGGED}, 'key-d', NULL, $1, 1),
        (${OWNER_RULED}, 'key-e', NULL, $1, 1), (${OTHER_USERS}, 'key-f', NULL, $1, 3),
        (${OTHER_USERS_OWNER_FLAGGED}, 'key-g', NULL, $1, 3), (${OWNER_AFFIRMED}, 'key-i', NULL, $1, 1),
        (${OWNER_CLEARED}, 'key-j', NULL, $1, 1), (${OWNER_RESTORED}, 'key-l', NULL, $1, 1),
        (${MOD_KEPT}, 'key-m', NULL, $1, 1), (${MOD_SET}, 'key-n', NULL, $1, 1),
        (${MOD_RESTORED}, 'key-o', NULL, $1, 3), (${MOD_KEPT_THEN_CLEARED}, 'key-p', NULL, $1, 1),
        (${MOD_CLEARED_THEN_KEPT}, 'key-q', NULL, $1, 1), (${MOD_KEPT_THEN_RESTORE_CLEARED}, 'key-r', NULL, $1, 1),
        (${MOD_ACCEPT_CLEARED}, 'key-s', NULL, $1, 1), (${REVIEW_ONLY}, 'key-t', NULL, $1, 1)`,
      [minor]
    );
    await db.exec(`UPDATE "Image" SET "userId" = 8 WHERE "postId" = 3`);
    await db.query(
      `INSERT INTO "Image" (id, url, minor, "postId", "nsfwLevel") VALUES
        (${OWNER_FLAGGED_PG}, 'key-h', $1, 1, 1), (${OWNER_KEPT}, 'key-k', $1, 1, 1)`,
      [minor]
    );
    await db.exec(`
      INSERT INTO "ModActivity" VALUES
        ('image', ${OWNER_FLAGGED}, 'minor:true', '{"by":"owner"}', '2026-01-01'),
        ('image', ${OWNER_RULED}, 'minor:true', '{"by":"owner"}', '2026-01-01'),
        ('image', ${OWNER_RULED}, 'clearMinor', NULL, '2026-01-02'),
        ('image', ${OTHER_USERS_OWNER_FLAGGED}, 'minor:true', '{"by":"owner"}', '2026-01-01'),
        ('image', ${OWNER_FLAGGED_PG}, 'minor:true', '{"by":"owner"}', '2026-01-01'),
        ('image', ${OWNER_AFFIRMED}, 'minor:true', '{"by":"owner"}', '2026-01-01'),
        ('image', ${OWNER_AFFIRMED}, 'minor:true', NULL, '2026-01-02'),
        ('image', ${OWNER_CLEARED}, 'minor:true', '{"by":"owner"}', '2026-01-01'),
        ('image', ${OWNER_CLEARED}, 'minor:false', NULL, '2026-01-02'),
        ('image', ${OWNER_KEPT}, 'minor:true', '{"by":"owner"}', '2026-01-01'),
        ('image', ${OWNER_KEPT}, 'minorQueueAccept', NULL, '2026-01-02'),
        ('image', ${OWNER_RESTORED}, 'minor:true', '{"by":"owner"}', '2026-01-01'),
        ('image', ${OWNER_RESTORED}, 'review', '{"queue":"minor"}', '2026-01-02'),
        ('image', ${MOD_KEPT}, 'minorQueueAccept', NULL, '2026-01-02'),
        ('image', ${MOD_SET}, 'minor:true', NULL, '2026-01-02'),
        ('image', ${MOD_RESTORED}, 'review', '{"queue":"minor"}', '2026-01-02'),
        ('image', ${MOD_RESTORED}, 'minorQueueAccept', '{"minor":true}', '2026-01-02'),
        ('image', ${MOD_KEPT_THEN_CLEARED}, 'minorQueueAccept', NULL, '2026-01-01'),
        ('image', ${MOD_KEPT_THEN_CLEARED}, 'minor:false', NULL, '2026-01-02'),
        ('image', ${MOD_CLEARED_THEN_KEPT}, 'clearMinor', NULL, '2026-01-01'),
        ('image', ${MOD_CLEARED_THEN_KEPT}, 'minorQueueAccept', NULL, '2026-01-02'),
        ('image', ${MOD_KEPT_THEN_RESTORE_CLEARED}, 'minorQueueAccept', '{"minor":true}', '2026-01-01'),
        ('image', ${MOD_KEPT_THEN_RESTORE_CLEARED}, 'review', '{"queue":"minor"}', '2026-01-02'),
        ('image', ${MOD_KEPT_THEN_RESTORE_CLEARED}, 'clearMinor', '{"minor":false}', '2026-01-02'),
        ('image', ${MOD_ACCEPT_CLEARED}, 'minorQueueAccept', '{"minor":false}', '2026-01-02'),
        ('image', ${REVIEW_ONLY}, 'review', '{"queue":"minor"}', '2026-01-02');
    `);
    // Off the gallery, on another post.
    await db.exec(
      `INSERT INTO "Image" (id, url, "blockedFor", ingestion, minor, "postId") VALUES (950, 'key-b', 'tos,CSAM', 'Blocked', false, 2)`
    );
    await db.query(`UPDATE "Image" SET poi = $1`, [poi]);
    const { text, values } = imageUpdateCall();
    const INT4_OID = 23;
    await db.query(text, values, {
      paramTypes: values.map((v) => (Number.isInteger(v) ? INT4_OID : 0)),
    });
    const { rows } = await db.query<{ id: number; flag: boolean }>(
      `SELECT id, ${read} AS flag FROM "Image" WHERE "postId" IN (1, 3) ORDER BY id`
    );
    return Object.fromEntries(rows.map((row) => [row.id, row.flag]));
  } finally {
    await db.close();
  }
}

afterEach(() => {
  vi.useRealTimers();
});

beforeEach(() => {
  // A gallery-settings bust schedules a second delete; a real timer could land in a later test.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.clearAllMocks();
  mockDbWrite.modelVersion.findMany.mockResolvedValue([{ id: 100 }]);
  mockDbWrite.$queryRaw.mockResolvedValue([{ id: 900 }]);
});

describe('applyModelFlagSideEffects — image propagation', () => {
  it('propagates minor/poi onto the model images and queues a search-index update when minor changes', async () => {
    await applyModelFlagSideEffects({
      before: baseBefore,
      after: { ...baseAfter, minor: true },
    });

    expect(mockDbWrite.modelVersion.findMany).toHaveBeenCalledWith({
      where: { modelId: 42 },
      select: { id: true },
    });
    expect(imageSyncCalls()).toHaveLength(1);
    expect(mockQueueImageSearchIndexUpdate).toHaveBeenCalledWith({
      ids: [900],
      action: SearchIndexUpdateQueueAction.Update,
    });
  });

  it('writes the new minor/poi values and never binds one parameter per image id', async () => {
    await applyModelFlagSideEffects({
      before: baseBefore,
      after: { ...baseAfter, minor: true, poi: true },
    });

    const { sql, values } = imageUpdateCall();
    expect(sql).toContain('UPDATE "Image"');
    expect(sql).toContain('RETURNING i.id');
    // minor and poi twice each (compared, then written), the version-id list, then minor/poi again
    // for the value guard — the image ids are never parameters.
    expect([values[1], values[3]]).toEqual([true, true]);
    expect(values).toHaveLength(7);
  });

  it('skips rows whose flags already match so a re-toggle does not rewrite the gallery', async () => {
    await applyModelFlagSideEffects({
      before: baseBefore,
      after: { ...baseAfter, minor: true },
    });

    const { sql, values } = imageUpdateCall();
    expect(sql).toContain('i.minor IS DISTINCT FROM');
    expect(sql).toContain('i.poi IS DISTINCT FROM');
    expect(values.slice(5)).toEqual([true, false]);
  });

  it('writes minor: false when a model is unflagged', async () => {
    await applyModelFlagSideEffects({
      before: { ...baseBefore, minor: true, poi: true },
      after: { ...baseAfter, minor: false, poi: false },
    });

    expect(imageUpdateCall().values.slice(1, 3)).toEqual([false, false]);
  });

  it('binds minor and poi to their own values, not each other, when they differ', async () => {
    await applyModelFlagSideEffects({
      before: baseBefore,
      after: { ...baseAfter, minor: true, poi: false },
    });

    const { sql, values } = imageUpdateCall();
    expect(values.slice(1, 3)).toEqual([true, false]);
    expect(sql).toContain('FROM "Post"');
    expect(sql).toContain('modelVersionId');
  });

  it('busts the model-version cache so generation stops reporting the old flags', async () => {
    await applyModelFlagSideEffects({
      before: baseBefore,
      after: { ...baseAfter, minor: true },
    });

    expect(mockBustMvCache).toHaveBeenCalledWith([100], 42);
  });

  it('rebuilds the articles its images cover when minor changes, and not otherwise', async () => {
    await applyModelFlagSideEffects({ before: baseBefore, after: { ...baseAfter, minor: true } });
    expect(mockArticlesReindex).toHaveBeenCalledTimes(1);
    expect(mockArticlesReindex).toHaveBeenCalledWith(42);

    mockArticlesReindex.mockClear();
    await applyModelFlagSideEffects({ before: baseBefore, after: { ...baseAfter } });
    expect(mockArticlesReindex).not.toHaveBeenCalled();
  });

  it('🔴 requeues the documents showing the images it flagged minor', async () => {
    await applyModelFlagSideEffects({ before: baseBefore, after: { ...baseAfter, minor: true } });
    expect(mockQueueImageDocuments).toHaveBeenCalledWith({ minorImageIds: [900] });
  });

  it("🔴 a poi change on a non-minor model keeps an image's own minor flag", async () => {
    await applyModelFlagSideEffects({ before: baseBefore, after: { ...baseAfter, poi: true } });
    expect(await imageAfterUpdate({ minor: true, poi: false })).toEqual({ minor: true, poi: true });
  });

  it('a minor model still writes minor onto its images on a poi change (control)', async () => {
    await applyModelFlagSideEffects({
      before: { ...baseBefore, minor: true },
      after: { ...baseAfter, minor: true, poi: true },
    });
    expect(await imageAfterUpdate({ minor: false, poi: false })).toEqual({
      minor: true,
      poi: true,
    });
  });

  it('does not requeue them for a poi-only change (control)', async () => {
    await applyModelFlagSideEffects({ before: baseBefore, after: { ...baseAfter, poi: true } });
    expect(mockQueueImageDocuments).not.toHaveBeenCalled();
  });

  it('skips image propagation entirely when neither minor nor poi changed', async () => {
    await applyModelFlagSideEffects({
      before: baseBefore,
      after: { ...baseAfter },
    });

    expect(mockDbWrite.modelVersion.findMany).not.toHaveBeenCalled();
    expect(imageSyncCalls()).toHaveLength(0);
    expect(mockQueueImageSearchIndexUpdate).not.toHaveBeenCalled();
    expect(mockBustMvCache).not.toHaveBeenCalled();
  });

  it('does not touch images (no query, no update) when the model has no versions', async () => {
    mockDbWrite.modelVersion.findMany.mockResolvedValue([]);

    await applyModelFlagSideEffects({
      before: baseBefore,
      after: { ...baseAfter, poi: true },
    });

    expect(imageSyncCalls()).toHaveLength(0);
    expect(mockQueueImageSearchIndexUpdate).not.toHaveBeenCalled();
    expect(mockBustMvCache).not.toHaveBeenCalled();
  });

  it('still busts the version cache when the update matched no images', async () => {
    mockDbWrite.$queryRaw.mockResolvedValue([]);

    await applyModelFlagSideEffects({
      before: baseBefore,
      after: { ...baseAfter, minor: true },
    });

    expect(mockQueueImageSearchIndexUpdate).not.toHaveBeenCalled();
    expect(mockBustMvCache).toHaveBeenCalledWith([100], 42);
  });
});

describe('applyModelFlagSideEffects — a gallery image withheld from moderators', () => {
  // Mutants this catches: the lift writing minor: false on every row (no guard), the guard also
  // stopping the set, an owner's self-flag lost to the lift (at PG, or after a ruling that kept it: a
  // moderator's minor:true, a kept accept, an unblock), a scan or sync flag a moderator kept lost to the
  // lift, and the guard keeping one a moderator cleared (by a later release, or by the ruling itself:
  // a restore or accept that left the flag off, whose flag a model sync then set again).
  // Moderation Lead ruling s183: a moderator's image-level kept ruling outranks any model lift, by
  // the model's owner or a moderator. Only a moderator's ruling on the image clears it; a lift still
  // clears a flag no moderator ruled on (CLEAN, OTHER_USERS). Do not narrow this to owner flags.
  it('🔴 keeps minor on a withheld, owner-held or moderator-kept image when the model is lifted, and clears it on a clean one', async () => {
    await applyModelFlagSideEffects({
      before: { ...baseBefore, minor: true },
      after: { ...baseAfter, minor: false },
    });
    expect(await galleryAfterUpdate(true)).toEqual({
      [QUEUED]: true,
      [ON_BLOCKED_FILE]: true,
      [CLEAN]: false,
      [OWNER_FLAGGED]: true,
      [OWNER_RULED]: false,
      [OTHER_USERS]: false,
      [OTHER_USERS_OWNER_FLAGGED]: true,
      [OWNER_FLAGGED_PG]: true,
      [OWNER_AFFIRMED]: true,
      [OWNER_CLEARED]: false,
      [OWNER_KEPT]: true,
      [OWNER_RESTORED]: true,
      [MOD_KEPT]: true,
      [MOD_SET]: true,
      [MOD_RESTORED]: true,
      [MOD_KEPT_THEN_CLEARED]: false,
      [MOD_CLEARED_THEN_KEPT]: true,
      [MOD_KEPT_THEN_RESTORE_CLEARED]: false,
      [MOD_ACCEPT_CLEARED]: false,
      [REVIEW_ONLY]: false,
    });
  });

  it('marks every image minor, withheld or not, when the model is flagged (control)', async () => {
    await applyModelFlagSideEffects({ before: baseBefore, after: { ...baseAfter, minor: true } });
    expect(await galleryAfterUpdate(false)).toEqual({
      [QUEUED]: true,
      [ON_BLOCKED_FILE]: true,
      [CLEAN]: true,
      [OWNER_FLAGGED]: true,
      [OWNER_RULED]: true,
      [OTHER_USERS]: true,
      [OTHER_USERS_OWNER_FLAGGED]: true,
      [OWNER_FLAGGED_PG]: true,
      [OWNER_AFFIRMED]: true,
      [OWNER_CLEARED]: true,
      [OWNER_KEPT]: true,
      [OWNER_RESTORED]: true,
      [MOD_KEPT]: true,
      [MOD_SET]: true,
      [MOD_RESTORED]: true,
      [MOD_KEPT_THEN_CLEARED]: true,
      [MOD_CLEARED_THEN_KEPT]: true,
      [MOD_KEPT_THEN_RESTORE_CLEARED]: true,
      [MOD_ACCEPT_CLEARED]: true,
      [REVIEW_ONLY]: true,
    });
  });
});

describe('applyModelFlagSideEffects — poi on a gallery image withheld from moderators', () => {
  const galleryIds = [
    QUEUED,
    ON_BLOCKED_FILE,
    CLEAN,
    OWNER_FLAGGED,
    OWNER_RULED,
    OTHER_USERS,
    OTHER_USERS_OWNER_FLAGGED,
    OWNER_FLAGGED_PG,
    OWNER_AFFIRMED,
    OWNER_CLEARED,
    OWNER_KEPT,
    OWNER_RESTORED,
    MOD_KEPT,
    MOD_SET,
    MOD_RESTORED,
    MOD_KEPT_THEN_CLEARED,
    MOD_CLEARED_THEN_KEPT,
    MOD_KEPT_THEN_RESTORE_CLEARED,
    MOD_ACCEPT_CLEARED,
    REVIEW_ONLY,
  ];
  const every = (poi: boolean) => Object.fromEntries(galleryIds.map((id) => [id, poi]));

  it("🔴 keeps poi on a withheld image when the model's poi is cleared, and clears it on the rest", async () => {
    await applyModelFlagSideEffects({
      before: { ...baseBefore, poi: true },
      after: { ...baseAfter, poi: false },
    });
    expect(await galleryAfterUpdate(false, { poi: true, read: 'poi' })).toEqual({
      ...every(false),
      [QUEUED]: true,
      [ON_BLOCKED_FILE]: true,
    });
  });

  it('marks every image poi, withheld or not, when the model is flagged (control)', async () => {
    await applyModelFlagSideEffects({ before: baseBefore, after: { ...baseAfter, poi: true } });
    expect(await galleryAfterUpdate(false, { read: 'poi' })).toEqual(every(true));
  });
});

describe('applyModelFlagSideEffects — model search-index / tag cache', () => {
  it('refreshes the tag cache and queues the model search-index update when poi changes', async () => {
    await applyModelFlagSideEffects({
      before: baseBefore,
      after: { ...baseAfter, poi: true },
    });

    expect(mockModelTagRefresh).toHaveBeenCalledWith(42);
    expect(mockModelsQueueUpdate).toHaveBeenCalledWith([
      { id: 42, action: SearchIndexUpdateQueueAction.Update },
    ]);
  });

  it('refreshes the tag cache and queues the model search-index update when minor changes', async () => {
    await applyModelFlagSideEffects({
      before: baseBefore,
      after: { ...baseAfter, minor: true },
    });

    expect(mockModelTagRefresh).toHaveBeenCalledWith(42);
    expect(mockModelsQueueUpdate).toHaveBeenCalledWith([
      { id: 42, action: SearchIndexUpdateQueueAction.Update },
    ]);
  });

  it('does not bust the votable-tags cache unless tagsChanged is set, even when poi changes', async () => {
    await applyModelFlagSideEffects({
      before: baseBefore,
      after: { ...baseAfter, poi: true },
      tagsChanged: false,
    });

    expect(mockModelTagRefresh).toHaveBeenCalledWith(42);
    expect(mockModelVotableBust).not.toHaveBeenCalled();
  });

  it('refreshes the tag cache and busts the votable-tags cache when only tagsChanged is set', async () => {
    await applyModelFlagSideEffects({
      before: baseBefore,
      after: { ...baseAfter },
      tagsChanged: true,
    });

    expect(mockModelTagRefresh).toHaveBeenCalledWith(42);
    expect(mockModelVotableBust).toHaveBeenCalledWith(42);
    expect(mockModelsQueueUpdate).toHaveBeenCalledWith([
      { id: 42, action: SearchIndexUpdateQueueAction.Update },
    ]);
  });

  it('does nothing to the search index when nothing relevant changed', async () => {
    await applyModelFlagSideEffects({ before: baseBefore, after: { ...baseAfter } });

    expect(mockModelTagRefresh).not.toHaveBeenCalled();
    expect(mockModelVotableBust).not.toHaveBeenCalled();
    expect(mockModelsQueueUpdate).not.toHaveBeenCalled();
  });
});

describe('applyModelFlagSideEffects — gallery browsing-level cache bust', () => {
  it('deletes the gallery settings cache key when the browsing level changed', async () => {
    await applyModelFlagSideEffects({
      before: baseBefore,
      after: { ...baseAfter, gallerySettings: { level: 4 } },
    });

    expect(mockRedisDel).toHaveBeenCalledWith(['model:gallery-settings:42']);
  });

  it('does not touch the gallery cache when the browsing level is unchanged', async () => {
    await applyModelFlagSideEffects({ before: baseBefore, after: { ...baseAfter } });

    expect(mockRedisDel).not.toHaveBeenCalled();
  });

  // The served level is held while a model is minor or SFW-only, so lifting either flag must
  // drop the cached held level even when the stored one did not move.
  it.each([
    ['minor', { minor: true }],
    ['SFW-only', { sfwOnly: true }],
  ])('deletes the gallery settings cache key when %s is lifted', async (_flag, flag) => {
    await applyModelFlagSideEffects({
      before: { ...baseBefore, ...flag },
      after: { ...baseAfter },
    });

    expect(mockRedisDel).toHaveBeenCalledWith(['model:gallery-settings:42']);
  });

  it.each([
    ['tag refresh', mockModelTagRefresh],
    ['search enqueue', mockModelsQueueUpdate],
  ])('drops a new hold from the cache even when the %s throws', async (_step, step) => {
    step.mockRejectedValueOnce(new Error('down'));
    await expect(
      applyModelFlagSideEffects({ before: baseBefore, after: { ...baseAfter, minor: true } })
    ).rejects.toThrow('down');

    expect(mockRedisDel).toHaveBeenCalledWith(['model:gallery-settings:42']);
  });
});

describe('applyModelFlagSideEffects — public API edge cache', () => {
  it.each([
    ['minor', { minor: true }],
    ['SFW-only', { sfwOnly: true }],
  ])('purges the edge copies of every version when %s is set', async (_name, flags) => {
    await applyModelFlagSideEffects({ before: baseBefore, after: { ...baseAfter, ...flags } });
    expect(mockPurgeShowcaseEdge).toHaveBeenCalledWith(42, [100]);
    expect(mockPurgeShowcaseEdge).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['minor', { minor: true }],
    ['SFW-only', { sfwOnly: true }],
  ])('purges when the gallery level of a %s model changes', async (_name, flags) => {
    await applyModelFlagSideEffects({
      before: { ...baseBefore, ...flags },
      after: { ...baseAfter, ...flags, gallerySettings: { level: 4 } },
    });
    expect(mockPurgeShowcaseEdge).toHaveBeenCalledWith(42, [100]);
    expect(mockPurgeShowcaseEdge).toHaveBeenCalledTimes(1);
    expect(imageSyncCalls()).toHaveLength(0);
    // The search document carries the showcase, so it is rebuilt at the new level.
    expect(mockModelsQueueUpdate).toHaveBeenCalledTimes(1);
    expect(mockModelsQueueUpdate).toHaveBeenCalledWith([{ id: 42, action: 'Update' }]);
    // Collection documents carry covers judged at the gallery level too.
    expect(mockCollectionsReindex).toHaveBeenCalledTimes(1);
    expect(mockCollectionsReindex).toHaveBeenCalledWith([42]);
    // So do the documents of articles whose cover or banner is on the model.
    expect(mockArticlesReindex).toHaveBeenCalledTimes(1);
    expect(mockArticlesReindex).toHaveBeenCalledWith(42);
  });

  it('does not purge when the gallery level of an unheld model changes', async () => {
    await applyModelFlagSideEffects({
      before: baseBefore,
      after: { ...baseAfter, gallerySettings: { level: 4 } },
    });
    expect(mockPurgeShowcaseEdge).not.toHaveBeenCalled();
    expect(mockCollectionsReindex).not.toHaveBeenCalled();
    expect(mockArticlesReindex).not.toHaveBeenCalled();
  });

  it('does not purge when only poi changes', async () => {
    await applyModelFlagSideEffects({ before: baseBefore, after: { ...baseAfter, poi: true } });
    expect(mockPurgeShowcaseEdge).not.toHaveBeenCalled();
  });

  it('keeps the flag change when the purge fails', async () => {
    mockPurgeShowcaseEdge.mockRejectedValueOnce(new Error('cloudflare down'));
    await expect(
      applyModelFlagSideEffects({ before: baseBefore, after: { ...baseAfter, minor: true } })
    ).resolves.toBeUndefined();
    expect(mockBustMvCache).toHaveBeenCalled();
  });
});

describe('privateModelFromTraining — the sfwOnly it forces on', () => {
  const MODEL_ID = 42;
  const row = (sfwOnly: boolean) => ({
    userId: 5,
    status: 'Draft',
    availability: 'Public',
    mode: null,
    meta: {},
    lockedProperties: [],
    nsfw: false,
    minor: false,
    poi: false,
    sfwOnly,
    gallerySettings: { level: 1 },
    name: 'Test Model',
    description: null,
  });

  async function makePrivate(sfwOnlyBefore: boolean) {
    vi.mocked(getHighestTierSubscription).mockResolvedValue({ tier: 'founder' } as never);
    mockDbRead.model.count.mockResolvedValue(0 as never);
    mockDbWrite.model.findUnique.mockResolvedValue(row(sfwOnlyBefore) as never);
    mockDbWrite.model.update.mockResolvedValue({
      ...baseAfter,
      id: MODEL_ID,
      sfwOnly: true,
      meta: {},
      modelVersions: [],
    } as never);
    await privateModelFromTraining({ id: MODEL_ID, user: { id: 5, isModerator: false } } as never);
  }

  it('queues the model and collection reindexes when it turns sfwOnly on', async () => {
    await makePrivate(false);
    expect(mockModelsQueueUpdate).toHaveBeenCalledTimes(1);
    expect(mockModelsQueueUpdate).toHaveBeenCalledWith([
      { id: MODEL_ID, action: SearchIndexUpdateQueueAction.Update },
    ]);
    expect(mockCollectionsReindex).toHaveBeenCalledTimes(1);
    expect(mockCollectionsReindex).toHaveBeenCalledWith([MODEL_ID]);
  });

  it('queues neither when the model was already sfwOnly', async () => {
    await makePrivate(true);
    expect(mockModelsQueueUpdate).not.toHaveBeenCalled();
    expect(mockCollectionsReindex).not.toHaveBeenCalled();
  });

  it('logs a side-effect failure and still returns the Private model', async () => {
    mockModelsQueueUpdate.mockRejectedValueOnce(new Error('queue down'));
    await makePrivate(false);
    expect(logToAxiom).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'flag side effects failed', modelId: MODEL_ID })
    );
    expect(mockDbWrite.model.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'Draft' }) })
    );
  });
});

describe('applyModelFlagSideEffects — sfwOnly alone', () => {
  it('still re-syncs the images of a held model', async () => {
    await applyModelFlagSideEffects({
      before: { ...baseBefore, minor: true },
      after: { ...baseAfter, minor: true, sfwOnly: true },
    });
    expect(imageSyncCalls()).toHaveLength(1);
  });

  it("leaves each image's own minor and poi flags as they are", async () => {
    await applyModelFlagSideEffects({
      before: baseBefore,
      after: { ...baseAfter, sfwOnly: true },
    });
    expect(imageSyncCalls()).toHaveLength(0);
    expect(mockCollectionsReindex).toHaveBeenCalledWith([42]);
  });
});
