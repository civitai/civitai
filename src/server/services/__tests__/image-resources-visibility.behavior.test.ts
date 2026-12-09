import { NEUTRAL_MODEL_NAME } from '~/shared/utils/model-sfw-face';
import { postModelTablesSql, serverCopyTablesSql } from '@civitai/db-queries/test/image-uses';
import { WITHHELD_RULE_TABLES_SQL } from '../../../../packages/civitai-shared/src/__tests__/csam-restriction-cases';
import { PGlite } from '@electric-sql/pglite';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';
import type * as UserService from '~/server/services/user.service';

/**
 * `image.getResources` against an in-process Postgres: an image's resources follow the same
 * by-id visibility as `image.get`, and a body only the owner or a moderator may read never
 * reaches the shared edge cache.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

vi.mock('../../../../event-engine-common/services/metrics', () => ({
  MetricService: class {
    fetch = vi.fn();
  },
}));
vi.mock('../../../../event-engine-common/feeds', () => ({ ImagesFeed: class {} }));
vi.mock('../../../../event-engine-common/services/cache', () => ({ CacheService: class {} }));
vi.mock('~/server/clickhouse/client', () => ({ clickhouse: {} }));
vi.mock('~/server/services/user.service', async (importOriginal) => ({
  ...(await importOriginal<typeof UserService>()),
  // Only BLOCKED has been blocked by the image owner.
  amIBlockedByUser: vi.fn(async ({ userId }: { userId: number }) => userId === BLOCKED),
}));

import { getImageResourcesHandler } from '~/server/controllers/image.controller';
import { buildTrpcCacheHeaders } from '~/server/trpc/edge-cache-headers';

// assertImageVisibleToViewer reads through Kysely, not Prisma's `$queryRaw`. Its statements get the
// answers this file's `$queryRaw` fakes give, without counting as `$queryRaw` calls (answerLike).
vi.mock('~/server/db/kyselyDb.lazy', async () => {
  const { fakeKyselyDbLazy, answerLike } = await import('~/test-utils/kysely-raw-fake');
  const { dbMock } = await import('~/__tests__/mocks/db.mock');
  return fakeKyselyDbLazy(
    answerLike(dbMock.dbRead.$queryRaw),
    answerLike(dbMock.dbWrite.$queryRaw)
  );
});

const OWNER = 10;
const BLOCKED = 40;
const viewers = {
  anonymous: undefined,
  stranger: { id: 20 },
  owner: { id: OWNER },
  moderator: { id: 30, isModerator: true },
};
type Who = keyof typeof viewers;

let db: PGlite;

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE TYPE "ImageIngestionStatus" AS ENUM ('Pending', 'Scanned', 'Error', 'Blocked', 'NotFound', 'PendingManualAssignment', 'Rescan');
    CREATE TYPE "Availability" AS ENUM ('Public', 'Unsearchable', 'Private', 'EarlyAccess');
    CREATE TYPE "CollectionContributorPermission" AS ENUM ('VIEW', 'ADD', 'ADD_REVIEW', 'MANAGE');
    CREATE TABLE "ServiceDealReviewImage" ("reviewId" int NOT NULL, "imageId" int NOT NULL);
    CREATE TABLE "Image" (
      type text NOT NULL DEFAULT 'image',
      id int PRIMARY KEY, minor boolean NOT NULL DEFAULT false, "userId" int NOT NULL DEFAULT ${OWNER}, "postId" int, "nsfwLevel" int DEFAULT 1,
      "needsReview" text, "blockedFor" text, ingestion "ImageIngestionStatus" DEFAULT 'Scanned',
      "nsfwLevelLocked" boolean DEFAULT false, metadata jsonb NOT NULL DEFAULT '{}',
      "scanJobs" jsonb, "acceptableMinor" boolean NOT NULL DEFAULT false,
      "modelRestricted" boolean NOT NULL DEFAULT false
    );
    CREATE TABLE "Post" (
      id int PRIMARY KEY, "userId" int NOT NULL DEFAULT ${OWNER}, "publishedAt" timestamp,
      availability "Availability" DEFAULT 'Public', "collectionId" int
    );
    CREATE TABLE "Article" (
      id int PRIMARY KEY, "coverId" int, status text, "publishedAt" timestamp, ingestion text,
      "bannerId" int, availability "Availability" DEFAULT 'Public', "userId" int
    );
    CREATE TABLE "CollectionContributor" (
      "collectionId" int, "userId" int, permissions "CollectionContributorPermission"[]
    );
    CREATE TABLE "Bounty" (
      id int PRIMARY KEY, "userId" int, availability "Availability" DEFAULT 'Public'
    );
    CREATE TABLE "BountyEntry" (id int PRIMARY KEY, "bountyId" int NOT NULL, "userId" int);
    CREATE TABLE "ImageConnection" ("imageId" int, "entityId" int, "entityType" text);
    CREATE TABLE "Model" (
      id int PRIMARY KEY, status text, "sfwName" text, nsfw boolean NOT NULL DEFAULT false
    );
    CREATE TABLE "ImageResourceHelper" (
      "imageId" int, "reviewId" int, "reviewRating" int, "reviewDetails" text,
      "reviewCreatedAt" timestamp, name text, "modelVersionId" int, "modelVersionName" text,
      "modelVersionCreatedAt" timestamp, "modelId" int, "modelName" text,
      "modelThumbsUpCount" int, "modelThumbsDownCount" int, "modelDownloadCount" int,
      "modelCommentCount" int, "modelType" text, "modelVersionBaseModel" text, detected boolean
    );

    INSERT INTO "Post" (id, "publishedAt", availability) VALUES
      (1, now() - interval '1 day', 'Public'), (2, now() - interval '1 day', 'Private');
    -- 101 clean; 102 flagged; 103 blocked; 104 on a Private post.
    INSERT INTO "Image" (id, "postId", "acceptableMinor", "blockedFor") VALUES
      (101, 1, false, null), (102, 1, true, null), (103, 1, false, 'tos'), (104, 2, false, null);
    INSERT INTO "Model" (id, status) VALUES (1, 'Published');
    -- 105 is clean, on a model with a .com face name.
    INSERT INTO "Image" (id, "postId") VALUES (105, 1);
    -- 106 is rated R on a restricted base model.
    INSERT INTO "Image" (id, "postId", "nsfwLevel", "modelRestricted") VALUES (106, 1, 4, true);
    -- 107 and 108 are held for review.
    INSERT INTO "Image" (id, "postId", "needsReview") VALUES (107, 1, 'csam'), (108, 1, 'minor');
    INSERT INTO "Model" (id, status, "sfwName") VALUES (2, 'Published', 'Safe name');
    INSERT INTO "ImageResourceHelper" ("imageId", "modelVersionId", "modelId", "modelName") VALUES
      (105, 12, 2, 'm');
    -- 109 is clean, on a mature model with no .com face.
    INSERT INTO "Image" (id, "postId") VALUES (109, 1);
    INSERT INTO "Model" (id, status, nsfw) VALUES (3, 'Published', true);
    INSERT INTO "ImageResourceHelper"
      ("imageId", "modelVersionId", "modelVersionName", "modelId", "modelName", name) VALUES
      (109, 32, 'Red version', 3, 'Red title', 'Red title - Red version');
    INSERT INTO "ImageResourceHelper" ("imageId", "modelVersionId", "modelId", "modelName") VALUES
      (101, 11, 1, 'm'), (102, 11, 1, 'm'), (103, 11, 1, 'm'), (104, 11, 1, 'm'), (106, 11, 1, 'm'),
      (107, 11, 1, 'm'), (108, 11, 1, 'm');
    ${serverCopyTablesSql};
    ${postModelTablesSql};
    ALTER TABLE "Image" ADD COLUMN IF NOT EXISTS url text;
  `);
  await db.exec(WITHHELD_RULE_TABLES_SQL);
  const raw = pgliteRaw(db);
  (dbMock.dbRead.$queryRaw as unknown as ReturnType<typeof vi.fn>).mockImplementation(raw.queryRaw);
});

// `scoped`: a personal key limited to reading media; without it the call is a browser session.
const call = async (
  id: number,
  who: Who,
  { scoped = false, gated = false }: { scoped?: boolean; gated?: boolean } = {}
) => {
  const cache = { canCache: true, skip: false };
  const key = scoped
    ? {
        apiKeyId: 9,
        apiKeyType: 'User',
        subject: { type: 'apiKey', id: 9 },
        tokenScope: TokenScope.MediaRead,
      }
    : {};
  const features = gated
    ? { canViewNsfw: true, generationDataRequiresLogin: true }
    : { canViewNsfw: true };
  const ctx = { ...key, user: viewers[who], features, cache };
  const resources = await getImageResourcesHandler({ input: { id }, ctx: ctx as never });
  return { versionIds: resources.map((r) => r.modelVersionId), skip: cache.skip };
};

const hidden: [string, number][] = [
  ['a flagged image', 102],
  ['a blocked image', 103],
  ['an image on a Private post', 104],
  ['an R image on a restricted base model', 106],
  ['an image held for csam review', 107],
  ['an image held for minor review', 108],
];

// `generationDataRequiresLogin`: the resources used are generation data. On, a signed-out caller is
// refused before anything is read, and no answer is edge-cached (the edge replays one body per URL
// to every caller, and the answer now depends on whether the caller is signed in). Off, the cases
// above hold unchanged.
// Access policy: civitai/civitai#11617 (generationDataRequiresLogin)
describe('image.getResources with generationDataRequiresLogin on', () => {
  it('refuses a signed-out caller with UNAUTHORIZED, before the resources are read', async () => {
    const reads = vi.mocked(dbMock.dbRead.$queryRaw).mock.calls.length;
    await expect(call(101, 'anonymous', { gated: true })).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
    expect(vi.mocked(dbMock.dbRead.$queryRaw).mock.calls.length).toBe(reads);
  });

  it.each(['stranger', 'owner', 'moderator'] as const)(
    'returns a clean image’s resources to a signed-in %s, kept out of the edge cache',
    async (who) => {
      expect(await call(101, who, { gated: true })).toEqual({ versionIds: [11], skip: true });
    }
  );

  it('control: the same signed-in read with the flag off stays edge-cacheable', async () => {
    expect(await call(101, 'stranger')).toEqual({ versionIds: [11], skip: false });
  });
});

describe('image.getResources follows by-id image visibility', () => {
  describe.each(hidden)('%s', (_, id) => {
    it.each(['anonymous', 'stranger'] as const)('is not found for a %s viewer', async (who) => {
      await expect(call(id, who)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });
    // A csam hold is the CSAM review's, withheld from moderators too (`moderatorWithheldSql`).
    it.each(id === 107 ? (['owner'] as const) : (['owner', 'moderator'] as const))(
      'returns its resources to the %s, kept out of the edge cache',
      async (who) => {
        expect(await call(id, who)).toEqual({ versionIds: [11], skip: true });
      }
    );
  });

  it('withholds an image held for csam review from a moderator', async () => {
    await expect(call(107, 'moderator')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it.each([
    ['csam', 107],
    ['minor', 108],
  ])(
    'returns an image held for %s review to its owner on a session, not on a scoped key',
    async (_l, id) => {
      expect(await call(id, 'owner')).toEqual({ versionIds: [11], skip: true });
      await expect(call(id, 'owner', { scoped: true })).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
    }
  );

  it.each(Object.keys(viewers) as Who[])(
    'returns a clean image’s resources to a %s viewer, edge-cacheable',
    async (who) => {
      expect(await call(101, who)).toEqual({ versionIds: [11], skip: false });
    }
  );

  it('keeps a clean image out of the edge cache when a resource name depends on the viewer', async () => {
    expect(await call(105, 'anonymous')).toEqual({ versionIds: [12], skip: true });
    // Control: the same clean read without a .com face name stays cacheable.
    expect(await call(101, 'anonymous')).toEqual({ versionIds: [11], skip: false });
  });

  it('refuses a clean image to a viewer its owner blocked, and never edge-caches the refusal', async () => {
    const cache = { canCache: true, skip: false, edgeTTL: 180, browserTTL: 60 };
    const ctx = { user: { id: BLOCKED }, features: { canViewNsfw: true }, cache };
    const refusal = getImageResourcesHandler({ input: { id: 101 }, ctx: ctx as never });
    await expect(refusal).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const { edgeCached } = buildTrpcCacheHeaders({
      cache,
      type: 'query',
      errorCount: 1,
      paths: ['image.getResources'],
    });
    expect(edgeCached).toBe(false);
    // Control: a viewer the owner did not block reads it.
    expect(await call(101, 'stranger')).toEqual({ versionIds: [11], skip: false });
  });
});

describe('image.getResources: the names the model page serves', () => {
  const mature = {
    id: 3,
    name: 'Red title',
    type: 'LORA',
    nsfw: true,
    nsfwLevel: 28,
    sfwName: null,
    sfwCoverImageId: null,
    meta: { systemNsfwLock: { source: 'com-face-intent', at: '2026-01-01T00:00:00Z' } },
  };
  beforeEach(() => {
    dbMock.dbRead.model.findMany.mockResolvedValue([mature] as never);
    // Display order, newest first: version 32 is the second of two listed.
    dbMock.dbRead.modelVersion.findMany.mockResolvedValue([
      { id: 33, modelId: 3 },
      { id: 32, modelId: 3 },
    ] as never);
  });
  const read = async (canViewNsfw: boolean) => {
    const cache = { canCache: true, skip: false };
    const ctx = { user: viewers.anonymous, features: { canViewNsfw }, cache };
    const resources = await getImageResourcesHandler({ input: { id: 109 }, ctx: ctx as never });
    return { resources, skip: cache.skip };
  };

  it('civitai.com names a mature model not listed there, and its version, neutrally', async () => {
    const { resources, skip } = await read(false);
    expect(resources).toEqual([
      expect.objectContaining({
        modelName: NEUTRAL_MODEL_NAME,
        modelVersionName: 'V1',
        name: `${NEUTRAL_MODEL_NAME} - V1`,
      }),
    ]);
    expect(JSON.stringify(resources)).not.toContain('Red');
    // The name depends on the viewer, so the edge does not replay it.
    expect(skip).toBe(true);
  });

  it('control: a model that is not mature and has no .com face keeps its stored names', async () => {
    dbMock.dbRead.model.findMany.mockResolvedValue([{ ...mature, nsfw: false }] as never);
    const { resources } = await read(false);
    expect(resources).toEqual([
      expect.objectContaining({
        modelName: 'Red title',
        modelVersionName: 'Red version',
        name: 'Red title - Red version',
      }),
    ]);
  });
});
