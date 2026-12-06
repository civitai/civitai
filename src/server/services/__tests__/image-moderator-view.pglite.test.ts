import { postModelTablesSql, serverCopyTablesSql } from '@civitai/db-queries/test/image-uses';
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'fs';
import path from 'path';
import type { Prisma } from '@prisma/client';
import type * as FliptClient from '~/server/flipt/client';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';
import {
  CSAM_LINK_TABLES_SQL,
  CSAM_RESTRICTION_CASES,
  WITHHELD_TABLES_SQL,
  csamCaseCleanupSql,
} from '../../../../packages/civitai-shared/src/__tests__/csam-restriction-cases';
import { applyCsamReportListing } from '@civitai/shared/csam-report-listing-harness';

/**
 * A moderator opens an image by id under the moderator-view rule: every review hold but csam, and
 * nothing `moderatorWithheldSql` withholds from a moderator without the CSAM grant (the cleared
 * reviewers' surface is the moderator app's held media). Only a moderator on a session or a
 * full-access key gets that view; on an app token they are any other viewer. Run against an
 * in-process Postgres, so each state is decided by the real predicates.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

// assertImageVisibleToViewer reads through Kysely; its statements get this file's `$queryRaw` answers.
vi.mock('~/server/db/kyselyDb.lazy', async () => {
  const { fakeKyselyDbLazy, answerLike } = await import('~/test-utils/kysely-raw-fake');
  const { dbMock } = await import('~/__tests__/mocks/db.mock');
  return fakeKyselyDbLazy(
    answerLike(dbMock.dbRead.$queryRaw),
    answerLike(dbMock.dbWrite.$queryRaw)
  );
});

// `image.getStats` reads nothing while `image-metrics-ssr-guard` is off, so it is on here; every
// other flag answers as unset.
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  isFliptSync: (flag: string) => (flag === 'image-metrics-ssr-guard' ? true : null),
  getFliptClientSync: () => ({}),
}));

import { withModeratorRightsFor } from '~/server/auth/full-user-credential';
import { imageRouter } from '~/server/routers/image.router';
import { tagRouter } from '~/server/routers/tag.router';
import { challengeRouter } from '~/server/routers/challenge.router';
import { generationRouter } from '~/server/routers/generation.router';
import { childSafetyCaseTablesSql } from '~/server/services/__tests__/child-safety-case-tables';
import { toggleReactionHandler } from '~/server/controllers/reaction.controller';
import { commentSurfaces } from '~/server/services/commentv3/surfaces';
import { assertImageVisibleToViewer } from '~/server/services/image-visibility.service';
import { constants } from '~/server/common/constants';
import { TokenScope, TokenScopePresets } from '~/shared/constants/token-scope.constants';

const OWNER = 990800001;
const MODERATOR = 990800002;
const IMAGE = 990800010;
const POST = 990800020;
/** Another row on IMAGE's url. */
const URL_SIBLING = 990800011;
const URL = 'moderator-view-key';

let db: PGlite;

beforeAll(async () => {
  db = new PGlite();
  await db.exec(CSAM_LINK_TABLES_SQL);
  await db.exec(`
    CREATE TYPE "ImageIngestionStatus" AS ENUM ('Pending', 'Scanned', 'Error', 'Blocked', 'NotFound', 'PendingManualAssignment', 'Rescan');
    CREATE TYPE "Availability" AS ENUM ('Public', 'Unsearchable', 'Private', 'EarlyAccess');
    CREATE TYPE "ServiceOfferingStatus" AS ENUM ('Draft', 'Active', 'Paused', 'Removed');
    CREATE TYPE "CollectionContributorPermission" AS ENUM ('VIEW', 'ADD', 'ADD_REVIEW', 'MANAGE');
    CREATE TABLE "Image" (
      id int PRIMARY KEY, url text, "userId" int NOT NULL, "postId" int, "nsfwLevel" int DEFAULT 1,
      "needsReview" text, "blockedFor" text, ingestion "ImageIngestionStatus" DEFAULT 'Scanned',
      "nsfwLevelLocked" boolean DEFAULT false, metadata jsonb NOT NULL DEFAULT '{}', "scanJobs" jsonb,
      "acceptableMinor" boolean NOT NULL DEFAULT false, "modelRestricted" boolean NOT NULL DEFAULT false,
      minor boolean NOT NULL DEFAULT false, poi boolean NOT NULL DEFAULT false,
      "tosViolation" boolean NOT NULL DEFAULT false, "pHash" bigint,
      name text, height int, width int, index int, hash text, "hideMeta" boolean DEFAULT false,
      "createdAt" timestamp DEFAULT now(), "mimeType" text, "scannedAt" timestamp, type text DEFAULT 'image',
      meta jsonb, "firstVisibleAt" timestamp
    );
    ${WITHHELD_TABLES_SQL}
    ALTER TABLE "User" ADD COLUMN "bannedAt" timestamp, ADD COLUMN "deletedAt" timestamp,
      ADD COLUMN username text, ADD COLUMN image text, ADD COLUMN "profilePictureId" int,
      ADD COLUMN muted boolean NOT NULL DEFAULT false, ADD COLUMN settings jsonb DEFAULT '{}';
    ALTER TABLE "Post" ADD COLUMN availability "Availability" DEFAULT 'Public',
      ADD COLUMN "collectionId" int, ADD COLUMN "model3dId" int;
    ALTER TABLE "Model" ADD COLUMN mode text, ADD COLUMN minor boolean, ADD COLUMN "sfwOnly" boolean,
      ADD COLUMN "gallerySettings" jsonb;
    ALTER TABLE "Article" ADD COLUMN status text, ADD COLUMN "publishedAt" timestamp,
      ADD COLUMN ingestion text, ADD COLUMN availability "Availability" DEFAULT 'Public', ADD COLUMN "userId" int;
    ALTER TABLE "ServiceOffering" ADD COLUMN "sellerId" int, ADD COLUMN status "ServiceOfferingStatus" DEFAULT 'Active',
      ADD COLUMN "allowReviewWork" boolean NOT NULL DEFAULT true;
    CREATE TABLE "ImageReaction" ("imageId" int, "userId" int, reaction text);
    CREATE TABLE "Model3D" (id int PRIMARY KEY, "userId" int, status text, "deletedAt" timestamp);
    CREATE TABLE "CollectionContributor" (
      "collectionId" int, "userId" int, permissions "CollectionContributorPermission"[]
    );
    CREATE TABLE "Bounty" (id int PRIMARY KEY, "userId" int, availability "Availability" DEFAULT 'Public');
    CREATE TABLE "BountyEntry" (id int PRIMARY KEY, "bountyId" int NOT NULL, "userId" int);
    CREATE TABLE "CrucibleEntry" (id int PRIMARY KEY, "crucibleId" int, "userId" int, "imageId" int);
    CREATE TABLE "ServiceDealFileEntry" (id serial PRIMARY KEY, "fileId" int, "imageId" int);
    CREATE TABLE "ServiceDealFile" (id serial PRIMARY KEY, "imageId" int);
    CREATE TABLE "ServiceDealReviewImage" ("reviewId" int NOT NULL, "imageId" int NOT NULL UNIQUE, "sourceFileId" int);
    CREATE TABLE "ServiceDealReview" (id int PRIMARY KEY, "dealId" int, "buyerId" int, "sellerId" int,
      "publishedAt" timestamp, "hiddenAt" timestamp);
    CREATE TABLE "ServiceDeal" (id int PRIMARY KEY, "offeringId" int, "sellerId" int, "buyerId" int,
      "maxNsfwLevel" int NOT NULL DEFAULT 1);
    ${serverCopyTablesSql};
    ${postModelTablesSql};
    CREATE TABLE "Report" (id serial PRIMARY KEY, status text NOT NULL DEFAULT 'Pending');
    -- The owner's pending-delete notice.
    CREATE TYPE "EntityType" AS ENUM ('Image', 'Post');
    CREATE TYPE "JobQueueType" AS ENUM ('PendingDelete');
    CREATE TABLE "JobQueue" ("entityId" int NOT NULL, "entityType" "EntityType" NOT NULL,
      type "JobQueueType" NOT NULL, data jsonb, "createdAt" timestamp NOT NULL DEFAULT now());
  `);
  await applyCsamReportListing((sql) => db.exec(sql));
  await db.exec(childSafetyCaseTablesSql);
  const triggers = readFileSync(
    path.resolve(
      __dirname,
      '../../../../packages/civitai-db-schema/prisma/programmability/image_post_triggers.sql'
    ),
    'utf8'
  );
  await db.exec(triggers.match(/CREATE OR REPLACE FUNCTION image_sort_at\([\s\S]*?\$\$;/)![0]);
  const raw = pgliteRaw(db);
  const answer = async (first: TemplateStringsArray | Prisma.Sql, ...values: unknown[]) =>
    Array.isArray(first)
      ? raw.queryRaw(first as TemplateStringsArray, ...values)
      : (await db.query((first as Prisma.Sql).text, (first as Prisma.Sql).values)).rows;
  (dbMock.dbRead.$queryRaw as unknown as ReturnType<typeof vi.fn>).mockImplementation(answer);
  (dbMock.dbWrite.$queryRaw as unknown as ReturnType<typeof vi.fn>).mockImplementation(answer);
});

beforeEach(async () => {
  await db.exec(`
    ${csamCaseCleanupSql({ id: IMAGE, url: URL })}
    DELETE FROM "Image" WHERE id IN (${IMAGE}, ${URL_SIBLING});
    DELETE FROM "Post" WHERE id = ${POST};
    DELETE FROM "User" WHERE id IN (${OWNER}, ${MODERATOR});
    INSERT INTO "User" (id) VALUES (${OWNER}), (${MODERATOR});
    INSERT INTO "Post" (id, "userId", "publishedAt") VALUES (${POST}, ${OWNER}, now() - interval '1 day');
    INSERT INTO "Image" (id, url, "userId", "postId") VALUES (${IMAGE}, '${URL}', ${OWNER}, ${POST});
  `);
  const caches = await import('~/server/redis/caches');
  for (const cache of [
    caches.userCosmeticCache,
    caches.cosmeticCache,
    caches.profilePictureCache,
    caches.cosmeticEntityCaches.Image,
  ])
    vi.spyOn(cache, 'fetch').mockResolvedValue({});
});

type Credential = {
  tokenScope: bigint;
  apiKeyId: number | null;
  apiKeyType?: 'User' | 'Access';
  subject?: { type: 'apiKey'; id: number } | { type: 'oauth'; id: string };
};
const SESSION: Credential = { tokenScope: TokenScope.Full, apiKeyId: null };
const APP_TOKEN: Credential = {
  tokenScope: TokenScope.Full,
  apiKeyId: 7,
  apiKeyType: 'Access',
  subject: { type: 'oauth', id: 'client-abc' },
};
const MOD = { id: MODERATOR, isModerator: true };
const SELF = { id: OWNER };

/** What `image.get` answers this viewer: the media url, `'no media'`, or the error code. */
async function imageGet(user: { id: number; isModerator?: boolean }, credential: Credential) {
  const caller = imageRouter.createCaller({
    user: withModeratorRightsFor(user, credential),
    acceptableOrigin: true,
    ...credential,
    req: { headers: {} },
    res: { setHeader: () => undefined },
    cache: { edgeTTL: 0 },
    features: { canViewNsfw: true },
    track: { action: vi.fn(() => Promise.resolve(true)) },
  } as never);
  return caller.get({ id: IMAGE }).then(
    (image) => (image.url ? image.url : 'no media'),
    (e: { code?: string; cause?: { message?: string } }) =>
      (e.code === 'INTERNAL_SERVER_ERROR' ? e.cause?.message : e.code) ?? e
  );
}

/** Whether `assertImageVisibleToViewer` lets a moderator act on the image. */
const modMayAct = (isModerator: boolean) =>
  assertImageVisibleToViewer({ id: IMAGE, userId: MODERATOR, isModerator }).then(
    () => true,
    () => false
  );

describe('image.get for a moderator', () => {
  it.each(['minor', 'poi', 'appeal'])(
    'shows a %s hold on a session, and not on an app token',
    async (hold) => {
      await db.exec(`UPDATE "Image" SET "needsReview" = '${hold}' WHERE id = ${IMAGE}`);
      expect(await imageGet(MOD, SESSION)).toBe(URL);
      expect(await imageGet(MOD, APP_TOKEN)).toBe('NOT_FOUND');
    }
  );

  it('never shows a csam hold, on any credential', async () => {
    await db.exec(`UPDATE "Image" SET "needsReview" = 'csam' WHERE id = ${IMAGE}`);
    expect(await imageGet(MOD, SESSION)).toBe('NOT_FOUND');
    expect(await imageGet(MOD, APP_TOKEN)).toBe('NOT_FOUND');
  });

  it("shows an unpublished post's image on a session, and not on an app token", async () => {
    await db.exec(`UPDATE "Post" SET "publishedAt" = NULL WHERE id = ${POST}`);
    expect(await imageGet(MOD, SESSION)).toBe(URL);
    expect(await imageGet(MOD, APP_TOKEN)).toBe('NOT_FOUND');
  });

  it('still shows an ordinary blocked image, media included, on a session', async () => {
    await db.exec(
      `UPDATE "Image" SET ingestion = 'Blocked', "blockedFor" = 'Moderated', "nsfwLevel" = 32 WHERE id = ${IMAGE}`
    );
    expect(await imageGet(MOD, SESSION)).toBe(URL);
  });

  it('withholds a blocked image listed on a CSAM report, which its owner still sees', async () => {
    await db.exec(`
      UPDATE "Image" SET ingestion = 'Blocked', "blockedFor" = 'Moderated', "nsfwLevel" = 32 WHERE id = ${IMAGE};
      INSERT INTO "CsamReport" ("userId", details, images)
        VALUES (${OWNER}, '{"case": "csam-restriction"}', '[{"id": ${IMAGE}}]');
    `);
    expect(await imageGet(MOD, SESSION)).toBe('NOT_FOUND');
    expect(await imageGet(SELF, SESSION)).not.toBe('NOT_FOUND');
  });

  it('shows the owner on a session their own minor-held image', async () => {
    await db.exec(`UPDATE "Image" SET "needsReview" = 'minor' WHERE id = ${IMAGE}`);
    expect(await imageGet(SELF, SESSION)).toBe(URL);
  });

  describe.each(CSAM_RESTRICTION_CASES.filter((c) => !c.held))('$label', (c) => {
    it(c.restricts ? 'is withheld from a moderator' : 'still shows to a moderator', async () => {
      await db.exec(`
        UPDATE "Image" SET ingestion = 'Blocked', "blockedFor" = 'Moderated', "nsfwLevel" = 32 WHERE id = ${IMAGE};
        ${c.mark({ id: IMAGE, url: URL })}
      `);
      expect(await imageGet(MOD, SESSION)).toBe(c.restricts ? 'NOT_FOUND' : URL);
    });
  });
});

describe('assertImageVisibleToViewer for a moderator', () => {
  it('lets them act on a minor hold and never on a csam hold', async () => {
    await db.exec(`UPDATE "Image" SET "needsReview" = 'minor' WHERE id = ${IMAGE}`);
    expect(await modMayAct(true)).toBe(true);
    await db.exec(`UPDATE "Image" SET "needsReview" = 'csam' WHERE id = ${IMAGE}`);
    expect(await modMayAct(true)).toBe(false);
  });

  it('refuses an image on a CSAM-marked url', async () => {
    await db.exec(`
      INSERT INTO "Image" (id, url, "userId", ingestion, "blockedFor")
        VALUES (${URL_SIBLING}, '${URL}', ${OWNER}, 'Blocked', 'CSAM');
    `);
    expect(await modMayAct(true)).toBe(false);
    await db.exec(`DELETE FROM "Image" WHERE id = ${URL_SIBLING}`);
    expect(await modMayAct(true)).toBe(true);
  });
});

/**
 * `not found` when the image gate refuses; otherwise what the read answered, or the first read past
 * the gate this test database lacks. Pinning the session outcome shows the read got past the gate.
 */
const imageGate = (p: Promise<unknown>) =>
  p.then(
    (v) => `answered ${JSON.stringify(v)}`,
    (e: { code?: string; message?: string; cause?: { message?: string } }) =>
      e?.code === 'NOT_FOUND' ? 'not found' : `threw ${e?.cause?.message ?? e?.message}`
  );

/**
 * The one scoped key on which `withModeratorRightsFor` (createContext) leaves a moderator their
 * role: the system account's. It does not act as moderator.
 */
const SYSTEM_MOD = { id: constants.system.user.id, isModerator: true };
const SCOPED_KEY: Credential = {
  tokenScope: TokenScopePresets.ReadOnly,
  apiKeyId: 7,
  apiKeyType: 'User',
  subject: { type: 'apiKey', id: 7 },
};

const modCtx = (credential: Credential) =>
  ({ user: withModeratorRightsFor(SYSTEM_MOD, credential), features: {}, ...credential } as never);

const modCallerCtx = (credential: Credential) =>
  ({
    ...(modCtx(credential) as object),
    acceptableOrigin: true,
    req: { headers: {} },
    res: { setHeader: () => undefined },
    cache: { edgeTTL: 0 },
    track: { action: vi.fn(() => Promise.resolve(true)) },
  } as never);
const modImageCaller = (credential: Credential) =>
  imageRouter.createCaller(modCallerCtx(credential));

/**
 * A session answer of `threw relation "X" does not exist` is the first read behind the image gate,
 * on a table this DB does not create: it proves the session got past the gate. Creating X here moves
 * that row's answer to whatever the site reads next; update the row, the gate is not at fault.
 */
const PAST_RESOURCES = 'threw relation "ImageResourceHelper" does not exist';
const PAST_COLLECTIONS = 'threw relation "CollectionItem" does not exist';

// A scoped key does not act as moderator: `actsAsModerator` (src/server/utils/image-media-visibility.ts).
describe.each<[string, (credential: Credential) => Promise<unknown>, unknown, string]>([
  [
    'the image comment thread',
    async (credential) => commentSurfaces.image.assertVisible?.(IMAGE, modCtx(credential)),
    'answered undefined',
    'not found',
  ],
  [
    'image.get',
    (credential) => modImageCaller(credential).get({ id: IMAGE }),
    expect.stringContaining(`"url":"${URL}"`),
    'not found',
  ],
  [
    'image.getDetail',
    (credential) => modImageCaller(credential).getDetail({ id: IMAGE }),
    'threw relation "ImageResourceNew" does not exist',
    'not found',
  ],
  [
    'image.getStats',
    (credential) => modImageCaller(credential).getStats({ id: IMAGE }),
    expect.stringMatching(/^answered \{"likeCountAllTime":0,/),
    'not found',
  ],
  [
    'image.getResources',
    (credential) => modImageCaller(credential).getResources({ id: IMAGE }),
    PAST_RESOURCES,
    'not found',
  ],
  // An image it may not open answers as one with no contest entries.
  [
    'image.getContestCollectionDetails',
    (credential) => modImageCaller(credential).getContestCollectionDetails({ id: IMAGE }),
    PAST_COLLECTIONS,
    'answered {"collectionItems":[],"post":null}',
  ],
  [
    'generation.getGenerationData',
    (credential) => {
      // The row read behind the gate; Prisma reads are not on the in-process Postgres.
      dbMock.dbRead.image.findUnique.mockResolvedValue({
        id: IMAGE,
        type: 'image',
        url: URL,
        meta: {},
        hideMeta: true,
        userId: OWNER,
      } as never);
      return generationRouter
        .createCaller(modCallerCtx(credential))
        .getGenerationData({ type: 'image', id: IMAGE });
    },
    expect.stringContaining(`"remixOfId":${IMAGE}`),
    'not found',
  ],
  [
    'tag.getVotableTags on an image',
    (credential) =>
      tagRouter.createCaller(modCallerCtx(credential)).getVotableTags({ type: 'image', id: IMAGE }),
    'threw relation "ImageTag" does not exist',
    'not found',
  ],
  // An image it may not open answers as one with no judge comment.
  [
    'challenge.getJudgeComment',
    (credential) =>
      challengeRouter
        .createCaller({
          ...(modCallerCtx(credential) as object),
          features: { challengePlatform: true },
        } as never)
        .getJudgeComment({ imageId: IMAGE, judgeUserId: OWNER }),
    'threw relation "CommentV3" does not exist',
    'answered null',
  ],
  [
    'an image reaction',
    (credential) =>
      toggleReactionHandler({
        input: { entityType: 'image', entityId: IMAGE, reaction: 'Like' } as never,
        ctx: modCtx(credential),
      }),
    PAST_COLLECTIONS,
    'not found',
  ],
])('%s on a held image, for a moderator', (_, act, onSession, onScopedKey) => {
  it('reads past the image gate on a session, and not on a scoped key', async () => {
    expect(withModeratorRightsFor(SYSTEM_MOD, SCOPED_KEY)?.isModerator).toBe(true);
    await db.exec(`UPDATE "Image" SET "needsReview" = 'minor' WHERE id = ${IMAGE}`);
    expect(await imageGate(act(SESSION))).toEqual(onSession);
    expect(await imageGate(act(SCOPED_KEY))).toBe(onScopedKey);
  });
});
