import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';

/**
 * `getPostDetailByImageId` (behind the public `image.getContestCollectionDetails`) returns an image's
 * post title and detail. A Private or ToS-removed post answers null to anyone but its owner and
 * moderators, as post.get does. Its two reads run on an in-process Postgres.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const { getPostDetailByImageId } = await import('~/server/services/image.service');

const OWNER = 5;
const STRANGER = { id: 77 };
const MODERATOR = { id: 78, isModerator: true };
const POSTS = { public: 1, private: 2, tos: 3, privateTos: 4 } as const;
// Each post's one image shares its id.
const imageOf = (postId: number) => postId + 100;

let h: Awaited<ReturnType<typeof startPglitePrisma>>;

beforeAll(async () => {
  h = await startPglitePrisma(`
    CREATE TYPE "Availability" AS ENUM ('Public', 'Private', 'Unsearchable', 'EarlyAccess');
    CREATE TABLE "Image" (id int PRIMARY KEY, "postId" int);
    CREATE TABLE "Post" (
      id int PRIMARY KEY, "userId" int NOT NULL, title text, detail text,
      availability "Availability" NOT NULL DEFAULT 'Public',
      "tosViolation" boolean NOT NULL DEFAULT false
    );
    INSERT INTO "Post" (id, "userId", title, detail, availability, "tosViolation") VALUES
      (${POSTS.public}, ${OWNER}, 'public', 'd', 'Public', false),
      (${POSTS.private}, ${OWNER}, 'private', 'd', 'Private', false),
      (${POSTS.tos}, ${OWNER}, 'tos', 'd', 'Public', true),
      (${POSTS.privateTos}, ${OWNER}, 'private tos', 'd', 'Private', true);
    INSERT INTO "Image" (id, "postId") SELECT id + 100, id FROM "Post";
  `);
});

afterAll(async () => {
  await h?.stop();
});

beforeEach(() => {
  dbMock.dbRead.image.findUnique.mockImplementation(((args: never) =>
    h.prisma.image.findUnique(args)) as never);
  dbMock.dbRead.post.findFirst.mockImplementation(((args: never) =>
    h.prisma.post.findFirst(args)) as never);
  dbMock.dbRead.post.findUnique.mockImplementation(((args: never) =>
    h.prisma.post.findUnique(args)) as never);
});

type Viewer = { id: number; isModerator?: boolean } | undefined;
const titleFor = async (postId: number, viewer: Viewer) =>
  (await getPostDetailByImageId({ imageId: imageOf(postId), viewer }))?.title ?? null;

describe("an image's post title and detail", () => {
  it.each([
    ['signed out', undefined],
    ['a stranger', STRANGER],
  ])('are withheld from %s on a Private or ToS-removed post', async (_l, viewer) => {
    expect(await titleFor(POSTS.private, viewer)).toBeNull();
    expect(await titleFor(POSTS.tos, viewer)).toBeNull();
    expect(await titleFor(POSTS.privateTos, viewer)).toBeNull();
  });

  it.each([
    ['its owner', { id: OWNER }],
    ['a moderator', MODERATOR],
  ])('are served to %s on every post', async (_l, viewer) => {
    expect(await titleFor(POSTS.private, viewer)).toBe('private');
    expect(await titleFor(POSTS.tos, viewer)).toBe('tos');
    expect(await titleFor(POSTS.privateTos, viewer)).toBe('private tos');
  });

  it('control: a Public post is served to everyone', async () => {
    for (const viewer of [undefined, STRANGER, { id: OWNER }, MODERATOR])
      expect(await titleFor(POSTS.public, viewer)).toBe('public');
  });
});
