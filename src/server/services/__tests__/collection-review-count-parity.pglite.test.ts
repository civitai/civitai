import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { Prisma } from '@prisma/client';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as DbHelpers from '~/server/db/db-helpers';
import type * as PromClient from '~/server/prom/client';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { setEnv } from '~/__tests__/mocks/env.mock';
import { REDIS_SYS_KEYS } from '~/server/redis/client';
import { isMinorContentRestricted } from '@civitai/shared/minor-content-gate';
import { NsfwLevel } from '~/server/common/enums';
import {
  allBrowsingLevelsFlag,
  sfwBrowsingLevelsFlag,
} from '~/shared/constants/browsingLevel.constants';
import {
  ArticleIngestionStatus,
  ArticleStatus,
  Availability,
  CollectionContributorPermission,
  CollectionInviteStatus,
  CollectionItemStatus,
  CollectionMode,
  CollectionReadConfiguration,
  CollectionType,
  CollectionWriteConfiguration,
  ImageIngestionStatus,
  ModelModifier,
  ModelStatus,
} from '~/shared/utils/prisma/enums';

/**
 * The pending-review counts against the review listing itself: the queue's SQL and the real
 * `getAllImages` hydration, run over the same rows in PGlite. Each fixture image is one the listing
 * drops for one reason; the counts must drop exactly what the listing drops, for every viewer.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const holder = { db: null as unknown as PGlite };
// Hydration also reads enrichment (cosmetics, resources, profile pictures) from tables this test
// does not create; those reads come back empty. Every table the counts and the listing's filter
// read is created below, and the owner listing must still show its one visible image, so a filter
// query that read an uncreated table would fail the tests rather than pass them.
const run = (sql: { text: string; values: unknown[] }) =>
  holder.db.query(sql.text, sql.values).then(
    (r) => r.rows,
    (e: { code?: string }) => {
      if (e.code === '42P01') return [];
      throw e;
    }
  );
// `$queryRaw` is called both as a tag and with a prebuilt `Prisma.Sql`.
const toPglite = (strings: TemplateStringsArray | Prisma.Sql, ...values: unknown[]) =>
  run(
    Array.isArray(strings) ? Prisma.sql(strings, ...(values as never[])) : (strings as Prisma.Sql)
  );

const EXCLUDED_TAG = 77;
const ALL = allBrowsingLevelsFlag;
const SFW = sfwBrowsingLevelsFlag;

vi.mock('~/server/prom/client', async (importOriginal) => ({
  ...(await importOriginal<typeof PromClient>()),
  registerCounter: () => ({ inc: vi.fn() }),
}));
vi.mock('~/server/db/db-helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof DbHelpers>()),
  queryWithTimeout: (_db: unknown, _timeout: number, sql: { text: string; values: unknown[] }) =>
    run(sql).then((rows) => ({ rows })),
}));
vi.mock('~/server/clickhouse/client', () => ({ clickhouse: {} }));

const levels = [NsfwLevel.PG, NsfwLevel.PG13, NsfwLevel.R, NsfwLevel.X, NsfwLevel.XXX];

// Synthetic browsing-settings addons, so each drop the listing derives from them has a fixture:
// poi and tag exclusions at every level, the minor exclusion only for a request that includes a
// level outside SFW, so a count resolved at the wrong level disagrees with the listing. Read once
// per file: the getter memoizes it.
redisMock.sysRedis.get.mockImplementation((async (key: string) =>
  key === REDIS_SYS_KEYS.SYSTEM.BROWSING_SETTING_ADDONS
    ? JSON.stringify([
        { type: 'some', nsfwLevels: levels, disablePoi: true, excludedTagIds: [EXCLUDED_TAG] },
        { type: 'some', nsfwLevels: levels.filter((l) => !(l & SFW)), disableMinor: true },
      ])
    : null) as never);
dbMock.dbWrite.tag.findMany.mockResolvedValue([]);

dbMock.dbRead.$queryRaw.mockImplementation(toPglite as never);
dbMock.dbWrite.$queryRaw.mockImplementation(toPglite as never);

const {
  getPendingCollectionReviewCounts,
  getPendingReviewCount,
  getCollectionItemsByCollectionId,
} = await import('~/server/services/collection.service');
const { getAllImages } = await import('~/server/services/image.service');

const OWNER = 100;
const UPLOADER = 200;
const MODERATOR = 300;
const REVIEWED = 9001; // owned by OWNER; every item submitted by UPLOADER
const OWN_UPLOADS = 9002; // owned by UPLOADER, holding the same images
const MODERATED = 9003; // owned by MODERATOR, holding the same images
const CURATOR = 400;
const STRANGER = 500;
const PUBLIC_SHOWCASE = 9004; // owned by CURATOR, readable by anyone; every item ACCEPTED
const SHOWCASE = { clean: 60, blocked: 61, blockMarkerOnly: 62 } as const;

const restrictedLevel = levels.find((l) =>
  isMinorContentRestricted({ minor: true, nsfwLevel: l })
)!;
const unrestrictedLevel = levels.find(
  (l) => !isMinorContentRestricted({ minor: true, nsfwLevel: l })
)!;

const IMAGES = {
  shown: { id: 1, nsfwLevel: NsfwLevel.PG },
  'restricted by the minor content rule': { id: 2, nsfwLevel: restrictedLevel, minor: true },
  'minor-flagged, dropped by the addon': { id: 3, nsfwLevel: unrestrictedLevel, minor: true },
  'poi-flagged, dropped by the addon': { id: 4, nsfwLevel: NsfwLevel.PG, poi: true },
  'carrying an excluded tag': { id: 5, nsfwLevel: NsfwLevel.PG, tag: EXCLUDED_TAG },
} as const satisfies Record<
  string,
  { id: number; nsfwLevel: number; minor?: boolean; poi?: boolean; tag?: number }
>;
const ALL_IDS = Object.values(IMAGES).map((i) => i.id);

const enumType = (name: string, values: object) =>
  `CREATE TYPE "${name}" AS ENUM (${Object.values(values)
    .map((v) => `'${v}'`)
    .join(', ')});`;

beforeAll(async () => {
  holder.db = new PGlite();
  await holder.db.exec(`
    ${enumType('CollectionItemStatus', CollectionItemStatus)}
    ${enumType('CollectionContributorPermission', CollectionContributorPermission)}
    ${enumType('CollectionMode', CollectionMode)}
    ${enumType('CollectionReadConfiguration', CollectionReadConfiguration)}
    ${enumType('CollectionWriteConfiguration', CollectionWriteConfiguration)}
    ${enumType('CollectionType', CollectionType)}
    ${enumType('CollectionInviteStatus', CollectionInviteStatus)}
    ${enumType('ModelStatus', ModelStatus)}
    ${enumType('ModelModifier', ModelModifier)}
    ${enumType('ArticleStatus', ArticleStatus)}
    ${enumType('Availability', Availability)}
    ${enumType('ImageIngestionStatus', ImageIngestionStatus)}
    ${enumType('ArticleIngestionStatus', ArticleIngestionStatus)}

    CREATE TABLE "Collection" (
      "id" integer PRIMARY KEY, "userId" integer NOT NULL, "mode" "CollectionMode",
      "type" "CollectionType", "read" "CollectionReadConfiguration" NOT NULL DEFAULT 'Private',
      "write" "CollectionWriteConfiguration" NOT NULL DEFAULT 'Private',
      "collaborationDisabledAt" timestamp, "archivedAt" timestamp
    );
    CREATE TABLE "CollectionInvite" (
      "id" integer PRIMARY KEY, "collectionId" integer NOT NULL, "userId" integer NOT NULL,
      "status" "CollectionInviteStatus" NOT NULL
    );
    CREATE TABLE "CollectionContributor" (
      "userId" integer NOT NULL, "collectionId" integer NOT NULL,
      "permissions" "CollectionContributorPermission"[] NOT NULL
    );
    CREATE TABLE "CollectionItem" (
      "id" integer PRIMARY KEY, "collectionId" integer NOT NULL,
      "status" "CollectionItemStatus" NOT NULL DEFAULT 'REVIEW',
      "modelId" integer, "imageId" integer, "postId" integer, "articleId" integer,
      "model3dId" integer, "tagId" integer, "reviewedById" integer,
      "rejectionReason" text, "rejectionDetail" text,
      "addedById" integer NOT NULL DEFAULT ${UPLOADER},
      "createdAt" timestamp NOT NULL DEFAULT now()
    );
    CREATE TABLE "ModelMetric" (
      "modelId" integer PRIMARY KEY, "status" "ModelStatus" NOT NULL, "mode" "ModelModifier",
      "nsfwLevel" integer NOT NULL, "availability" "Availability" NOT NULL DEFAULT 'Public'
    );
    CREATE TABLE "Article" (
      "id" integer PRIMARY KEY, "status" "ArticleStatus" NOT NULL, "publishedAt" timestamp,
      "nsfwLevel" integer NOT NULL,
      "ingestion" "ArticleIngestionStatus" NOT NULL DEFAULT 'Scanned',
      "availability" "Availability" NOT NULL DEFAULT 'Public'
    );
    CREATE TABLE "Post" (
      "id" integer PRIMARY KEY, "userId" integer NOT NULL DEFAULT ${UPLOADER}, "title" text,
      "publishedAt" timestamp DEFAULT now() - interval '1 day', "nsfwLevel" integer NOT NULL DEFAULT 1,
      "availability" "Availability" NOT NULL DEFAULT 'Public',
      "metadata" jsonb NOT NULL DEFAULT '{}', "modelVersionId" integer, "model3dId" integer,
      "collectionId" integer, "tosViolation" boolean NOT NULL DEFAULT false
    );
    CREATE TABLE "Image" (
      "id" integer PRIMARY KEY, "postId" integer, "userId" integer NOT NULL DEFAULT ${UPLOADER},
      "name" text, "url" text NOT NULL DEFAULT 'u', "nsfwLevel" integer NOT NULL,
      "width" integer, "height" integer, "hash" text, "meta" jsonb,
      "hideMeta" boolean NOT NULL DEFAULT false, "createdAt" timestamp NOT NULL DEFAULT now(),
      "scannedAt" timestamp DEFAULT now(), "firstVisibleAt" timestamp, "mimeType" text,
      "type" text NOT NULL DEFAULT 'image', "metadata" jsonb NOT NULL DEFAULT '{}',
      "ingestion" "ImageIngestionStatus" NOT NULL DEFAULT 'Scanned', "blockedFor" text,
      "needsReview" text, "index" integer, "minor" boolean NOT NULL DEFAULT false,
      "poi" boolean NOT NULL DEFAULT false, "acceptableMinor" boolean NOT NULL DEFAULT false,
      "modelRestricted" boolean NOT NULL DEFAULT false,
      "nsfwLevelLocked" boolean NOT NULL DEFAULT false, "scanJobs" jsonb NOT NULL DEFAULT '{}',
      "tosViolation" boolean NOT NULL DEFAULT false
    );
    CREATE TABLE "TagsOnImageDetails" (
      "imageId" integer NOT NULL, "tagId" integer NOT NULL,
      "disabled" boolean NOT NULL DEFAULT false, "source" text
    );

    INSERT INTO "Collection" ("id","userId","mode","type") VALUES
      (${REVIEWED}, ${OWNER}, 'Contest', 'Image'), (${OWN_UPLOADS}, ${UPLOADER}, 'Contest', 'Image'),
      (${MODERATED}, ${MODERATOR}, 'Contest', 'Image');
  `);
  const triggers = readFileSync(
    join(
      process.cwd(),
      'packages/civitai-db-schema/prisma/programmability/image_post_triggers.sql'
    ),
    'utf8'
  );
  await holder.db.exec(
    triggers.match(/CREATE OR REPLACE FUNCTION image_sort_at\([\s\S]*?\$\$;/)![0]
  );

  for (const image of Object.values(IMAGES) as {
    id: number;
    nsfwLevel: number;
    minor?: boolean;
    poi?: boolean;
    tag?: number;
  }[]) {
    await holder.db.query(`INSERT INTO "Post" ("id") VALUES ($1)`, [image.id]);
    await holder.db.query(
      `INSERT INTO "Image" ("id","postId","nsfwLevel","minor","poi") VALUES ($1,$1,$2,$3,$4)`,
      [image.id, image.nsfwLevel, !!image.minor, !!image.poi]
    );
    if (image.tag)
      await holder.db.query(`INSERT INTO "TagsOnImageDetails" ("imageId","tagId") VALUES ($1,$2)`, [
        image.id,
        image.tag,
      ]);
    for (const [offset, collectionId] of [REVIEWED, OWN_UPLOADS, MODERATED].entries())
      await holder.db.query(
        `INSERT INTO "CollectionItem" ("id","collectionId","imageId") VALUES ($1,$2,$3)`,
        [offset * 100 + image.id, collectionId, image.id]
      );
  }
});

beforeEach(() => {
  // No metrics store here: the listing's image-metrics read would wait out its whole budget.
  setEnv({ CLICKHOUSE_IMAGE_METRICS_TIMEOUT_MS: 1 });
  dbMock.dbWrite.collection.findUniqueOrThrow.mockImplementation((async ({
    where,
  }: {
    where: { id: number };
  }) => ({ id: where.id, type: 'Image', mode: CollectionMode.Contest })) as never);
});

type Viewer = { id: number; isModerator: boolean };
const VIEWERS: [string, Viewer, number][] = [
  ['the owner', { id: OWNER, isModerator: false }, REVIEWED],
  ['a moderator, on a collection they own', { id: MODERATOR, isModerator: true }, MODERATED],
  ['the uploader, reviewing their own images', { id: UPLOADER, isModerator: false }, OWN_UPLOADS],
];

const listedImageIds = async (viewer: Viewer, collectionId: number, browsingLevel = ALL) => {
  const { items } = await getCollectionItemsByCollectionId({
    input: {
      collectionId,
      statuses: [CollectionItemStatus.REVIEW],
      forReview: true,
      limit: 50,
      browsingLevel,
    } as never,
    user: viewer as never,
    asOwner: true,
    asModerator: viewer.isModerator,
  });
  return items
    .map((item) => (item as { data?: { id?: number } }).data?.id)
    .filter((id): id is number => typeof id === 'number')
    .sort((a, b) => a - b);
};

const views = (viewer: Viewer) => ({ asOwner: true, asModerator: viewer.isModerator });

describe('the review counts match the review listing', () => {
  it('the listing drops every fixture but the shown one for the owner', async () => {
    expect(await listedImageIds({ id: OWNER, isModerator: false }, REVIEWED)).toEqual([
      IMAGES.shown.id,
    ]);
  });

  it.each(
    VIEWERS.flatMap(([name, viewer, collectionId]) => [
      [`${name}, at every level`, viewer, collectionId, ALL] as const,
      [`${name}, at SFW levels`, viewer, collectionId, SFW] as const,
    ])
  )('counts what the listing shows to %s', async (_, viewer, collectionId, levels) => {
    const listed = await listedImageIds(viewer, collectionId, levels);
    const { byCollection } = await getPendingCollectionReviewCounts({
      userId: viewer.id,
      levels,
      views: views(viewer),
    });
    const single = await getPendingReviewCount(collectionId, levels, {
      id: viewer.id,
      ...views(viewer),
    });

    expect(single).toBe(listed.length);
    expect(byCollection[collectionId] ?? 0).toBe(listed.length);
  });

  it('at SFW levels, the owner is listed the image only a mature-level addon drops', async () => {
    expect(await listedImageIds({ id: OWNER, isModerator: false }, REVIEWED, SFW)).toContain(
      IMAGES['minor-flagged, dropped by the addon'].id
    );
  });

  it('a moderator and the uploader are listed every fixture', async () => {
    expect(await listedImageIds({ id: MODERATOR, isModerator: true }, MODERATED)).toEqual(ALL_IDS);
    expect(await listedImageIds({ id: UPLOADER, isModerator: false }, OWN_UPLOADS)).toEqual(
      ALL_IDS
    );
  });
});

// Another user's blocked image in a public collection, read by a stranger: neither the collection
// listing nor the image read it hydrates through may serve it. The blocked row is a block as a
// moderator writes it; the marker-only row is otherwise servable, so only the block-marker clause
// refuses it.
describe('a stranger reading a public collection', () => {
  beforeAll(async () => {
    await holder.db.exec(`
      ALTER TABLE "CollectionItem" ADD COLUMN "note" text;
      INSERT INTO "Collection" ("id","userId","type","read") VALUES
        (${PUBLIC_SHOWCASE}, ${CURATOR}, 'Image', 'Public');
      INSERT INTO "Post" ("id") VALUES
        (${SHOWCASE.clean}), (${SHOWCASE.blocked}), (${SHOWCASE.blockMarkerOnly});
      INSERT INTO "Image" ("id","postId","nsfwLevel","ingestion","blockedFor") VALUES
        (${SHOWCASE.clean}, ${SHOWCASE.clean}, ${NsfwLevel.PG}, 'Scanned', NULL),
        (${SHOWCASE.blocked}, ${SHOWCASE.blocked}, ${NsfwLevel.Blocked}, 'Blocked', 'CSAM'),
        (${SHOWCASE.blockMarkerOnly}, ${SHOWCASE.blockMarkerOnly}, ${NsfwLevel.PG}, 'Scanned', 'CSAM');
      INSERT INTO "CollectionItem" ("id","collectionId","imageId","status","addedById") VALUES
        (1000 + ${SHOWCASE.clean}, ${PUBLIC_SHOWCASE}, ${SHOWCASE.clean}, 'ACCEPTED', ${UPLOADER}),
        (1000 + ${SHOWCASE.blocked}, ${PUBLIC_SHOWCASE}, ${SHOWCASE.blocked}, 'ACCEPTED', ${UPLOADER}),
        (1000 + ${SHOWCASE.blockMarkerOnly}, ${PUBLIC_SHOWCASE}, ${SHOWCASE.blockMarkerOnly}, 'ACCEPTED', ${UPLOADER});
    `);
  });

  const stranger = { id: STRANGER, isModerator: false };

  beforeEach(() => {
    // A non-review listing reads its collection from the replica.
    dbMock.dbRead.collection.findUniqueOrThrow.mockImplementation((async ({
      where,
    }: {
      where: { id: number };
    }) => ({ id: where.id, type: 'Image', mode: null })) as never);
  });

  it('the collection listing serves only the clean image', async () => {
    const { items } = await getCollectionItemsByCollectionId({
      input: {
        collectionId: PUBLIC_SHOWCASE,
        statuses: [CollectionItemStatus.ACCEPTED],
        limit: 50,
        browsingLevel: ALL,
      } as never,
      user: stranger as never,
    });
    // An item whose image does not hydrate is dropped, not served empty.
    expect(items.map((item) => (item as { data?: { id?: number } }).data?.id)).toEqual([
      SHOWCASE.clean,
    ]);
  });

  it('the image read with that collectionId serves only the clean image', async () => {
    const { items } = await getAllImages({
      collectionId: PUBLIC_SHOWCASE,
      limit: 50,
      period: 'AllTime',
      periodMode: 'stats',
      sort: 'Newest',
      browsingLevel: ALL,
      include: [],
      user: stranger,
    } as unknown as Parameters<typeof getAllImages>[0]);
    expect(items.map((i) => i.id)).toEqual([SHOWCASE.clean]);
  });
});
