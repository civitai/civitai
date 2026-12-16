import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import type * as HotReads6 from '@civitai/db-queries/hot-reads-6';
import type * as DbLagHelpers from '~/server/db/db-lag-helpers';
import type * as Caches from '~/server/redis/caches';
import type * as TagService from '~/server/services/tag.service';
import {
  allBrowsingLevelsFlag,
  sfwBrowsingLevelsFlag,
} from '~/shared/constants/browsingLevel.constants';
import type { SessionUser } from '~/types/session';

// getPostEditImages' own `where`, run by Prisma against real Postgres (PGlite). The editor's
// heavy select is not under test: the ids and block fields come back, with a stand-in url.

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

vi.mock('~/server/db/db-lag-helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof DbLagHelpers>()),
  getDbWithoutLag: vi.fn(async () => dbMock.dbRead),
  getKyselyWithoutLag: vi.fn(async () => (await import('~/server/db/kyselyDb')).kyselyRead),
}));
// getPostEditDetail reads the post row and its user through Kysely; only the images are under test.
const { getPostDetailRow, getUserWithCosmetics } = vi.hoisted(() => ({
  getPostDetailRow: vi.fn(),
  getUserWithCosmetics: vi.fn(),
}));
vi.mock('@civitai/db-queries/hot-reads-6', async (importOriginal) => ({
  ...(await importOriginal<typeof HotReads6>()),
  getPostDetailRow,
  getUserWithCosmetics,
}));
vi.mock('~/server/services/tag.service', async (importOriginal) => ({
  ...(await importOriginal<typeof TagService>()),
  getVotableImageTags: vi.fn(async () => []),
}));
vi.mock('~/server/redis/caches', async (importOriginal) => {
  const actual = await importOriginal<typeof Caches>();
  return {
    ...actual,
    thumbnailCache: { ...actual.thumbnailCache, fetch: vi.fn(async () => ({})) },
  };
});

const { getPostEditImages, countPostEditImagesAboveCap, getPostEditDetail, getPostImageIds } =
  await import('~/server/services/post.service');

const OWNER = 10;
const POST = 1000;
const CLEAN = 1;
const HELD_CSAM = 2;
const HELD_MINOR = 3;
const OTHER_REVIEW = 4;
const MATURE = 5;
const UNRATED = 6;
const OTHER_UNRATED = 7;
const HELD_UNRATED = 8;
const OTHERS_HELD = 9;
const BLOCKED_POST = 2000;
const BLOCKED_POST_CLEAN = 20;
const MOD_BLOCKED = 21;
const SCAN_BLOCKED = 22;
const METADATA_HOLD = 23;
const RATED_BLOCKED = 24;
const CSAM_BLOCKED = 25;
const LISTED_REASONS = 26;
const CAP_POST = 3000;
const CAP_MATURE = 30;
const CAP_HELD_CSAM = 31;
const CAP_HELD_MINOR = 32;
const CAP_UNRATED = 33;

const owner = { id: OWNER } as SessionUser;
const moderator = { id: 99, isModerator: true } as SessionUser;

let harness: Awaited<ReturnType<typeof startPglitePrisma>>;
beforeAll(async () => {
  harness = await startPglitePrisma(`
    CREATE TYPE "ImageIngestionStatus" AS ENUM
      ('Pending', 'Scanned', 'Error', 'Blocked', 'NotFound', 'PendingManualAssignment', 'Rescan');
    CREATE TABLE "Image" (
      id int PRIMARY KEY, "userId" int NOT NULL, "postId" int, "nsfwLevel" int NOT NULL DEFAULT 1,
      "needsReview" text, ingestion "ImageIngestionStatus" NOT NULL DEFAULT 'Scanned',
      "blockedFor" text
    );
    CREATE TABLE "Post" (id int PRIMARY KEY, "userId" int NOT NULL, "publishedAt" timestamp(3));
  `);
  await harness.pg.exec(`
    INSERT INTO "Post" (id, "userId", "publishedAt") VALUES (${POST}, ${OWNER}, now() - interval '1 day');
    INSERT INTO "Image" (id, "userId", "postId", "nsfwLevel", "needsReview") VALUES
      (${CLEAN}, ${OWNER}, ${POST}, 1, NULL),
      (${HELD_CSAM}, ${OWNER}, ${POST}, 1, 'csam'),
      (${HELD_MINOR}, ${OWNER}, ${POST}, 1, 'minor'),
      (${OTHER_REVIEW}, ${OWNER}, ${POST}, 1, 'poi'),
      (${MATURE}, ${OWNER}, ${POST}, 16, NULL),
      (${UNRATED}, ${OWNER}, ${POST}, 0, NULL),
      (${OTHER_UNRATED}, 11, ${POST}, 0, NULL),
      (${HELD_UNRATED}, ${OWNER}, ${POST}, 0, 'csam'),
      (${OTHERS_HELD}, 11, ${POST}, 1, 'minor');
    INSERT INTO "Image" (id, "userId", "postId", "nsfwLevel", ingestion, "blockedFor") VALUES
      (${BLOCKED_POST_CLEAN}, ${OWNER}, ${BLOCKED_POST}, 1, 'Scanned', NULL),
      (${MOD_BLOCKED}, ${OWNER}, ${BLOCKED_POST}, 32, 'Blocked', 'moderated'),
      (${SCAN_BLOCKED}, ${OWNER}, ${BLOCKED_POST}, 1, 'Blocked', NULL),
      (${METADATA_HOLD}, ${OWNER}, ${BLOCKED_POST}, 1, 'Blocked', 'AiNotVerified'),
      (${RATED_BLOCKED}, ${OWNER}, ${BLOCKED_POST}, 32, 'Scanned', NULL),
      (${CSAM_BLOCKED}, ${OWNER}, ${BLOCKED_POST}, 32, 'Blocked', 'CSAM'),
      (${LISTED_REASONS}, ${OWNER}, ${BLOCKED_POST}, 32, 'Blocked', 'AiNotVerified,CSAM');
    INSERT INTO "Image" (id, "userId", "postId", "nsfwLevel", "needsReview") VALUES
      (${CAP_MATURE}, ${OWNER}, ${CAP_POST}, 16, NULL),
      (${CAP_HELD_CSAM}, ${OWNER}, ${CAP_POST}, 16, 'csam'),
      (${CAP_HELD_MINOR}, ${OWNER}, ${CAP_POST}, 16, 'minor'),
      (${CAP_UNRATED}, ${OWNER}, ${CAP_POST}, 0, NULL);
  `);
  dbMock.dbRead.image.findMany.mockImplementation((async (args: { where: object }) =>
    (
      await harness.prisma.image.findMany({
        where: args.where,
        select: { id: true, nsfwLevel: true, ingestion: true, blockedFor: true },
      })
    ).map((row) => ({
      ...row,
      url: `media-${row.id}`,
      hash: 'blur-hash',
      meta: { prompt: 'p', image: `https://image.example/source-${row.id}.png` },
      metadata: null,
      index: row.id,
      tools: [],
      techniques: [],
    }))) as never);
  dbMock.dbRead.image.count.mockImplementation((async (args: { where: object }) =>
    harness.prisma.image.count({ where: args.where })) as never);
});
afterAll(() => harness.stop());

// A session, or a full-access key: the request carries the owner's view.
const editorIds = async (
  user: SessionUser,
  servableLevels = allBrowsingLevelsFlag,
  ownerSeesHeld = true,
  asModerator = !!user.isModerator
) =>
  (await getPostEditImages({ id: POST, user, servableLevels, ownerSeesHeld, asModerator })).map(
    (i) => i.id
  );

describe('getPostEditImages: images held for review', () => {
  it('shows the owner their own held images but csam-held ones, and leaves out a held image of another user', async () => {
    expect(await editorIds(owner)).toEqual([
      CLEAN,
      HELD_MINOR,
      OTHER_REVIEW,
      MATURE,
      UNRATED,
      OTHER_UNRATED,
    ]);
  });

  it("leaves the owner's held images out without the owner's view (a scoped key or app token)", async () => {
    expect(await editorIds(owner, allBrowsingLevelsFlag, false)).toEqual([
      CLEAN,
      OTHER_REVIEW,
      MATURE,
      UNRATED,
      OTHER_UNRATED,
    ]);
  });

  it("shows a signed-in editor their own held image, and none of another uploader's", async () => {
    const other = { id: 11 } as SessionUser;
    expect(await editorIds(other)).toEqual([
      CLEAN,
      OTHER_REVIEW,
      MATURE,
      UNRATED,
      OTHER_UNRATED,
      OTHERS_HELD,
    ]);
  });

  it('keeps a minor hold for a moderator, never a csam hold', async () => {
    expect(await editorIds(moderator)).toEqual([
      CLEAN,
      HELD_MINOR,
      OTHER_REVIEW,
      MATURE,
      UNRATED,
      OTHER_UNRATED,
      OTHERS_HELD,
    ]);
  });

  it('keeps no held image for a moderator on an app token', async () => {
    expect(await editorIds(moderator, allBrowsingLevelsFlag, false, false)).toEqual([
      CLEAN,
      OTHER_REVIEW,
      MATURE,
      UNRATED,
      OTHER_UNRATED,
    ]);
  });
});

describe('getPostImageIds: images held for review', () => {
  const postIds = async (user: SessionUser, asOwner = true) =>
    (await getPostImageIds({ id: POST, user, asOwner })).sort((a, b) => a - b);
  const ALL = [1, 2, 3, 4, 5, 6, 7, 8, 9];

  it('gives another user no id of an image under an owner-hidden hold', async () => {
    expect(await postIds({ id: 12 } as SessionUser)).toEqual([
      CLEAN,
      OTHER_REVIEW,
      MATURE,
      UNRATED,
      OTHER_UNRATED,
    ]);
  });

  it("gives the owner their own held ids but csam-held ones, only with the owner's view", async () => {
    expect(await postIds(owner)).toEqual([
      CLEAN,
      HELD_MINOR,
      OTHER_REVIEW,
      MATURE,
      UNRATED,
      OTHER_UNRATED,
    ]);
    expect(await postIds(owner, false)).toEqual([
      CLEAN,
      OTHER_REVIEW,
      MATURE,
      UNRATED,
      OTHER_UNRATED,
    ]);
  });

  it('gives a moderator every id', async () => {
    expect(await postIds(moderator)).toEqual(ALL);
  });
});

describe('getPostEditImages: the request level cap', () => {
  it('a capped request gets no image above the cap, and no unrated one but the owner’s own', async () => {
    expect(await editorIds(owner, sfwBrowsingLevelsFlag)).toEqual([
      CLEAN,
      HELD_MINOR,
      OTHER_REVIEW,
      UNRATED,
    ]);
  });

  it('holds a moderator to the cap as well, unrated images of others included', async () => {
    expect(await editorIds(moderator, sfwBrowsingLevelsFlag)).toEqual([
      CLEAN,
      HELD_MINOR,
      OTHER_REVIEW,
      OTHERS_HELD,
    ]);
  });
});

describe('countPostEditImagesAboveCap', () => {
  const aboveCap = (user: SessionUser, servableLevels: number, ownerSeesHeld = true) =>
    countPostEditImagesAboveCap({
      id: CAP_POST,
      user,
      servableLevels,
      ownerSeesHeld,
      asModerator: !!user.isModerator,
    });

  it("counts the owner's above-cap images, held ones only with the owner's view", async () => {
    expect(await aboveCap(owner, sfwBrowsingLevelsFlag)).toBe(2);
    expect(await aboveCap(owner, sfwBrowsingLevelsFlag, false)).toBe(1);
  });

  it('counts a minor hold for a moderator, never a csam hold', async () => {
    expect(await aboveCap(moderator, sfwBrowsingLevelsFlag)).toBe(3);
  });

  it('counts nothing for an uncapped request', async () => {
    expect(await aboveCap(owner, allBrowsingLevelsFlag)).toBe(0);
  });
});

// What the editor reads: the images it shows, and the count behind its "N images here aren't
// available" notice. Together they are every image of the post the request may see.
describe('getPostEditDetail: images above the level cap', () => {
  const editDetail = (user: SessionUser, servableLevels: number) => {
    getPostDetailRow.mockResolvedValue({
      id: CAP_POST,
      publishedAt: null,
      modelVersionId: null,
      publishedModelVersionId: null,
      userId: OWNER,
      tags: [],
    });
    getUserWithCosmetics.mockResolvedValue({
      id: OWNER,
      username: 'owner',
      deletedAt: null,
      image: null,
      profilePictureId: null,
      cosmetics: [],
    });
    return getPostEditDetail({
      id: CAP_POST,
      user,
      servableLevels,
      ownerSeesHeld: true,
      asModerator: !!user.isModerator,
    });
  };

  it('on a capped request, counts what it leaves out of the editor', async () => {
    const post = await editDetail(owner, sfwBrowsingLevelsFlag);
    expect(post.images.map((i) => i.id)).toEqual([CAP_UNRATED]);
    expect(post.aboveCapImageCount).toBe(2);
  });

  it('on an uncapped request, shows every image and counts none', async () => {
    const post = await editDetail(owner, allBrowsingLevelsFlag);
    expect(post.images.map((i) => i.id)).toEqual([CAP_MATURE, CAP_HELD_MINOR, CAP_UNRATED]);
    expect(post.aboveCapImageCount).toBe(0);
  });
});

describe('getPostEditImages: blocked images', () => {
  // `asModerator` is `actsAsModerator(ctx)`: a session or a full-access key.
  const blockedPostRows = async (user: SessionUser, asModerator = !!user.isModerator) =>
    (
      await getPostEditImages({
        id: BLOCKED_POST,
        user,
        servableLevels: allBrowsingLevelsFlag,
        ownerSeesHeld: true,
        asModerator,
      })
    ).map(({ id, url, hash, thumbnailUrl, blockedFor, ingestion, meta }) => ({
      id,
      url,
      hash,
      thumbnailUrl,
      blockedFor,
      ingestion,
      sourceImage: (meta as { image?: string } | null)?.image ?? null,
    }));

  // civitai/civitai#10505: the owner keeps the row and its block notice, not the media.
  it('keeps a blocked image for its owner as a notice row with no media', async () => {
    expect(await blockedPostRows(owner)).toEqual([
      expect.objectContaining({
        id: BLOCKED_POST_CLEAN,
        url: `media-${BLOCKED_POST_CLEAN}`,
        hash: 'blur-hash',
      }),
      {
        id: MOD_BLOCKED,
        url: null,
        hash: null,
        thumbnailUrl: null,
        blockedFor: null,
        ingestion: 'Blocked',
        sourceImage: null,
      },
      {
        id: SCAN_BLOCKED,
        url: null,
        hash: null,
        thumbnailUrl: null,
        blockedFor: null,
        ingestion: 'Blocked',
        sourceImage: null,
      },
      expect.objectContaining({ id: METADATA_HOLD, url: `media-${METADATA_HOLD}` }),
      expect.objectContaining({ id: RATED_BLOCKED, url: `media-${RATED_BLOCKED}` }),
      expect.objectContaining({ id: CSAM_BLOCKED, url: null }),
      expect.objectContaining({ id: LISTED_REASONS, url: null }),
    ]);
  });

  // civitai/civitai#10663: no payload the owner receives names a block reason they cannot act on.
  // Only an owner-actionable hold (OWNER_MEDIA_EXEMPT_BLOCKS) keeps its reason, matched exactly.
  it("names only an owner-actionable reason in the owner's editor load", async () => {
    const reasons = Object.fromEntries(
      (await blockedPostRows(owner)).map(({ id, blockedFor }) => [id, blockedFor])
    );
    expect(reasons[CSAM_BLOCKED]).toBeNull();
    expect(reasons[LISTED_REASONS]).toBeNull();
    expect(reasons[MOD_BLOCKED]).toBeNull();
    expect(reasons[METADATA_HOLD]).toBe('AiNotVerified');
    expect(JSON.stringify(await blockedPostRows(owner))).not.toContain('CSAM');
  });

  it('still names the reason to a moderator', async () => {
    const reasons = Object.fromEntries(
      (await blockedPostRows(moderator)).map(({ id, blockedFor }) => [id, blockedFor])
    );
    expect(reasons[CSAM_BLOCKED]).toBe('CSAM');
    expect(reasons[MOD_BLOCKED]).toBe('moderated');
  });

  it('serves every one with its media to a moderator', async () => {
    expect((await blockedPostRows(moderator)).map(({ id, url }) => [id, url])).toEqual(
      [
        BLOCKED_POST_CLEAN,
        MOD_BLOCKED,
        SCAN_BLOCKED,
        METADATA_HOLD,
        RATED_BLOCKED,
        CSAM_BLOCKED,
        LISTED_REASONS,
      ].map((id) => [id, `media-${id}`])
    );
  });

  it('gives a moderator on a scoped key no media of a blocked image', async () => {
    expect((await blockedPostRows(moderator, false)).map(({ id, url }) => [id, url])).toEqual([
      [BLOCKED_POST_CLEAN, `media-${BLOCKED_POST_CLEAN}`],
      [MOD_BLOCKED, null],
      [SCAN_BLOCKED, null],
      [METADATA_HOLD, `media-${METADATA_HOLD}`],
      [RATED_BLOCKED, `media-${RATED_BLOCKED}`],
      [CSAM_BLOCKED, null],
      [LISTED_REASONS, null],
    ]);
  });
});
