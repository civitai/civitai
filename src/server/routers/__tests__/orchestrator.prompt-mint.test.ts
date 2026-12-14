import { postModelTablesSql, serverCopyTablesSql } from '@civitai/db-queries/test/image-uses';
import { PGlite } from '@electric-sql/pglite';
import type { Prisma } from '@prisma/client';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';
import { WITHHELD_RULE_TABLES_SQL } from '../../../../packages/civitai-shared/src/__tests__/csam-restriction-cases';
import type * as ImageService from '~/server/services/image.service';
import type * as UserService from '~/server/services/user.service';
import { applyCsamReportListing } from '@civitai/shared/csam-report-listing-harness';

/**
 * `orchestrator.mintPromptProvenance` refuses every image `image.get` refuses for the viewer,
 * decided by the real visibility SQL on real rows. It no longer goes through `getImage`, so each
 * refusal here is pinned against the check that replaced it.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

vi.mock('~/server/orchestrator/get-orchestrator-token', () => ({
  getOrchestratorToken: vi.fn(async () => {
    throw new Error('the prompt mint must not fetch an orchestrator token');
  }),
}));
vi.mock('~/server/services/image.service', async (importOriginal) => ({
  ...(await importOriginal<typeof ImageService>()),
  getImage: vi.fn(async () => {
    throw new Error('the prompt mint must not load the full image');
  }),
}));
vi.mock('~/server/services/user.service', async (importOriginal) => ({
  ...(await importOriginal<typeof UserService>()),
  amIBlockedByUser: vi.fn(),
}));

import { orchestratorRouter } from '~/server/routers/orchestrator.router';
import { OnboardingSteps } from '~/server/common/enums';
import { verifyProvenance } from '~/server/services/orchestrator/remix-provenance';
import { amIBlockedByUser } from '~/server/services/user.service';
import { getOrchestratorToken } from '~/server/orchestrator/get-orchestrator-token';
import { getImage } from '~/server/services/image.service';
import { assertImageVisibleToViewer } from '~/server/services/image-visibility.service';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import { constants } from '~/server/common/constants';
import { withModeratorRightsFor } from '~/server/auth/full-user-credential';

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
const VIEWER = 20;

const caller = (userId = VIEWER, credential: object = {}, isModerator = false) =>
  orchestratorRouter.createCaller({
    user: {
      id: userId,
      isModerator,
      onboarding: OnboardingSteps.Buzz,
      emailVerified: new Date('2020-01-01'),
      muted: false,
      bannedAt: null,
      showNsfw: true,
    },
    domain: 'red',
    ip: '1.2.3.4',
    features: {},
    acceptableOrigin: true,
    tokenScope: TokenScope.Full,
    apiKeyId: null,
    ...credential,
  } as never);

const mint = (userId = VIEWER, imageId = 1, credential: object = {}, isModerator = false) =>
  caller(userId, credential, isModerator)
    .mintPromptProvenance({ imageId })
    .then(
      (result) => ({ ok: true as const, token: result.provenance }),
      (error: { code?: string }) => ({ ok: false as const, code: error.code })
    );

let db: PGlite;

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE TYPE "ImageIngestionStatus" AS ENUM ('Pending', 'Scanned', 'Error', 'Blocked', 'NotFound', 'PendingManualAssignment', 'Rescan');
    CREATE TYPE "Availability" AS ENUM ('Public', 'Unsearchable', 'Private', 'EarlyAccess');
    CREATE TYPE "CollectionContributorPermission" AS ENUM ('VIEW', 'ADD', 'ADD_REVIEW', 'MANAGE');
    CREATE TABLE "ServiceDealReviewImage" ("reviewId" int NOT NULL, "imageId" int NOT NULL);
    CREATE TABLE "Image" (
      minor boolean DEFAULT false,
      id int PRIMARY KEY, type text NOT NULL DEFAULT \'image\', "userId" int NOT NULL, "postId" int, "nsfwLevel" int DEFAULT 1,
      "needsReview" text, "blockedFor" text, ingestion "ImageIngestionStatus" DEFAULT 'Scanned',
      "nsfwLevelLocked" boolean DEFAULT false, metadata jsonb NOT NULL DEFAULT '{}',
      "scanJobs" jsonb, "acceptableMinor" boolean NOT NULL DEFAULT false,
      "modelRestricted" boolean NOT NULL DEFAULT false
    );
    CREATE TABLE "Post" (
      id int PRIMARY KEY, "userId" int NOT NULL, "publishedAt" timestamp,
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
    CREATE TABLE "Collection" (id int PRIMARY KEY, "userId" int NOT NULL);
    CREATE TABLE "CollectionItem" (
      id serial PRIMARY KEY, "collectionId" int NOT NULL, "imageId" int, "addedById" int,
      status text NOT NULL
    );
    ${serverCopyTablesSql};
    ${postModelTablesSql};
    ALTER TABLE "Image" ADD COLUMN IF NOT EXISTS url text;
  `);
  await applyCsamReportListing((sql) => db.exec(sql));
  await db.exec(WITHHELD_RULE_TABLES_SQL);
  const raw = pgliteRaw(db);
  (dbMock.dbRead.$queryRaw as unknown as ReturnType<typeof vi.fn>).mockImplementation(
    async (first: TemplateStringsArray | Prisma.Sql, ...values: unknown[]) =>
      Array.isArray(first)
        ? raw.queryRaw(first as TemplateStringsArray, ...values)
        : (await db.query((first as Prisma.Sql).text, (first as Prisma.Sql).values)).rows
  );
});

beforeEach(async () => {
  await db.exec(
    `TRUNCATE "Image", "Post", "CollectionContributor", "Article", "Bounty", "BountyEntry", "ImageConnection", "CsamReport", "CsamReportListedImage";`
  );
  vi.mocked(amIBlockedByUser).mockReset().mockResolvedValue(false);
});

/** Image 1, owned by OWNER, in OWNER's post 1 (published a day ago) unless `post` is null. */
async function seed({
  image = {},
  post = {},
}: {
  image?: Record<string, string>;
  post?: Record<string, string> | null;
} = {}) {
  const imageCols = {
    id: '1',
    '"userId"': String(OWNER),
    '"postId"': post ? '1' : 'NULL',
    ...image,
  };
  await db.exec(
    `INSERT INTO "Image" (${Object.keys(imageCols).join(', ')}) VALUES (${Object.values(
      imageCols
    ).join(', ')})`
  );
  if (!post) return;
  const postCols = {
    id: '1',
    '"userId"': String(OWNER),
    '"publishedAt"': `now() - interval '1 day'`,
    ...post,
  };
  await db.exec(
    `INSERT INTO "Post" (${Object.keys(postCols).join(', ')}) VALUES (${Object.values(
      postCols
    ).join(', ')})`
  );
}

describe('orchestrator.mintPromptProvenance', () => {
  it('mints a prompt token for a published image the viewer can open', async () => {
    await seed();

    const result = await mint();

    expect(result.ok).toBe(true);
    if (result.ok) expect(verifyProvenance(result.token, VIEWER, 'prompt')).toEqual([1]);
  });

  it('mints for the owner of an image that is not published yet', async () => {
    await seed({ post: { '"publishedAt"': 'NULL' } });

    expect((await mint(OWNER)).ok).toBe(true);
  });

  it("refuses the owner's image listed on a report, and mints for their unlisted one", async () => {
    await seed();
    expect((await mint(OWNER)).ok).toBe(true);
    await db.exec(`INSERT INTO "CsamReport" (images) VALUES ('[1]')`);
    expect(await mint(OWNER)).toEqual({ ok: false, code: 'NOT_FOUND' });
  });

  it("refuses the owner's unpublished image on a scoped AI-services key", async () => {
    await seed({ post: { '"publishedAt"': 'NULL' } });
    const key = { apiKeyId: 7, apiKeyType: 'User', subject: { type: 'apiKey', id: 7 } };

    expect(await mint(OWNER, 1, { ...key, tokenScope: TokenScope.AIServicesRead })).toEqual({
      ok: false,
      code: 'NOT_FOUND',
    });
    expect((await mint(OWNER, 1, { ...key, tokenScope: TokenScope.Full })).ok).toBe(true);
  });

  it("mints for a moderator on another's unpublished image on a session, and not on a scoped key", async () => {
    const systemMod = { id: constants.system.user.id, isModerator: true };
    const scoped = {
      apiKeyId: 7,
      apiKeyType: 'User',
      subject: { type: 'apiKey', id: 7 },
      tokenScope: TokenScope.AIServicesRead,
    } as const;
    expect(withModeratorRightsFor(systemMod, scoped)?.isModerator).toBe(true);
    await seed({ post: { '"publishedAt"': 'NULL' } });
    expect((await mint(systemMod.id, 1, {}, true)).ok).toBe(true);
    expect(await mint(systemMod.id, 1, scoped, true)).toEqual({ ok: false, code: 'NOT_FOUND' });
  });

  const refusals: [string, Parameters<typeof seed>[0]][] = [
    ['an image awaiting review', { image: { '"needsReview"': `'minor'` } }],
    ['an image not yet scanned', { image: { ingestion: `'Pending'` } }],
    ['an image in a post not yet published', { post: { '"publishedAt"': 'NULL' } }],
    [
      'an image in a post scheduled for later',
      { post: { '"publishedAt"': `now() + interval '1 day'` } },
    ],
    ['an image in a private post', { post: { availability: `'Private'` } }],
    ['someone else’s image that is in no post', { post: null }],
    ['an image rated Blocked', { image: { '"nsfwLevel"': '32' } }],
  ];
  for (const [what, rows] of refusals)
    it(`refuses ${what}`, async () => {
      await seed(rows);

      expect(await mint()).toEqual({ ok: false, code: 'NOT_FOUND' });
    });

  it('refuses an image whose owner has blocked the viewer', async () => {
    await seed();
    vi.mocked(amIBlockedByUser).mockResolvedValue(true);

    expect(await mint()).toEqual({ ok: false, code: 'NOT_FOUND' });
    // The mint is a write, so the block check confirms a cache "not blocked" on the primary.
    expect(amIBlockedByUser).toHaveBeenCalledWith({
      userId: VIEWER,
      targetUserId: OWNER,
      confirmOnPrimary: true,
    });
  });

  it('refuses an image that does not exist', async () => {
    expect(await mint(VIEWER, 999)).toEqual({ ok: false, code: 'NOT_FOUND' });
  });
});

describe("orchestrator.mintRemixProvenance on the owner's unpublished image", () => {
  // The full image read stands in as its visibility check, run for real against this database,
  // so the viewer the procedure passes decides the answer.
  const mintRemix = (
    credential: object,
    viewer: { id: number; isModerator?: boolean } = { id: OWNER }
  ) => {
    vi.mocked(getOrchestratorToken).mockResolvedValueOnce('token');
    vi.mocked(getImage).mockImplementationOnce((async (args: {
      id: number;
      userId?: number;
      isModerator?: boolean;
    }) => assertImageVisibleToViewer(args)) as never);
    return caller(viewer.id, credential, viewer.isModerator)
      .mintRemixProvenance({ imageId: 1 })
      .then(
        (result) => ({ ok: true as const, token: result.provenance }),
        (error: { code?: string }) => ({ ok: false as const, code: error.code })
      );
  };
  const key = { apiKeyId: 7, apiKeyType: 'User', subject: { type: 'apiKey', id: 7 } } as const;

  it('mints for the owner on a full-access key', async () => {
    await seed({ post: { '"publishedAt"': 'NULL' } });
    const result = await mintRemix({ ...key, tokenScope: TokenScope.Full });
    expect(result.ok).toBe(true);
    if (result.ok) expect(verifyProvenance(result.token, OWNER, 'mint')).toEqual([1]);
  });

  // The moderator view comes from the credential, as on image.get: a moderator user on a scoped key
  // reads the image as a plain user would.
  const moderatorViewAsked = async (credential: object) => {
    const asked: unknown[] = [];
    vi.mocked(getOrchestratorToken).mockResolvedValueOnce('token');
    vi.mocked(getImage).mockImplementationOnce((async (args: { isModerator?: boolean }) => {
      asked.push(args.isModerator);
      return { id: 1 };
    }) as never);
    await caller(VIEWER, {
      ...credential,
      user: {
        id: VIEWER,
        isModerator: true,
        onboarding: OnboardingSteps.Buzz,
        emailVerified: new Date('2020-01-01'),
        muted: false,
        bannedAt: null,
        showNsfw: true,
      },
    })
      .mintRemixProvenance({ imageId: 1 })
      .catch(() => undefined);
    return asked;
  };

  it('🔴 asks for a plain view for a moderator on a scoped AI-services key', async () => {
    expect(await moderatorViewAsked({ ...key, tokenScope: TokenScope.AIServicesRead })).toEqual([
      false,
    ]);
  });

  it('asks for the moderator view on a session (control)', async () => {
    expect(await moderatorViewAsked({})).toEqual([true]);
  });

  it('refuses the owner on a scoped AI-services key', async () => {
    await seed({ post: { '"publishedAt"': 'NULL' } });
    expect(await mintRemix({ ...key, tokenScope: TokenScope.AIServicesRead })).toEqual({
      ok: false,
      code: 'NOT_FOUND',
    });
  });

  it('mints for a moderator on a session, and not on a scoped AI-services key', async () => {
    const systemMod = { id: constants.system.user.id, isModerator: true };
    const scoped = { ...key, tokenScope: TokenScope.AIServicesRead };
    expect(withModeratorRightsFor(systemMod, scoped)?.isModerator).toBe(true);
    await seed({ post: { '"publishedAt"': 'NULL' } });
    expect((await mintRemix({}, systemMod)).ok).toBe(true);
    expect(await mintRemix(scoped, systemMod)).toEqual({ ok: false, code: 'NOT_FOUND' });
  });
});
