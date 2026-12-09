import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import {
  getModel3DById,
  getModel3DByPostId,
  getModel3DFiles,
  getModel3DGallerySettings,
  getModel3DRelatedPosts,
  getModel3DReviewSummary,
} from '~/server/services/model3d.service';
import { getModel3DReviews } from '~/server/services/model3d-review.service';
import { Model3DStatus } from '~/shared/utils/prisma/enums';

/**
 * Which published 3D models a single-model read serves to someone other than the owner or a
 * moderator, with the reachability check run against real rows. Unlisted stays reachable by its
 * link. The availability value comes from OWNER_ONLY_LISTING_AVAILABILITY, a code constant spliced
 * into SQL text elsewhere; it must never be derived from a request. Ids are invented.
 */
const SCHEMA = `
  CREATE TYPE "Availability" AS ENUM ('Public', 'Unsearchable', 'Private', 'EarlyAccess');
  CREATE TYPE "Model3DStatus" AS ENUM ('Draft', 'Published', 'Unpublished');
  CREATE TABLE "User" (id int PRIMARY KEY, "bannedAt" timestamp(3), "deletedAt" timestamp(3));
  INSERT INTO "User" VALUES (1, NULL, NULL), (2, now(), NULL), (3, NULL, now());
  CREATE TABLE "Model3D" (
    id int PRIMARY KEY, "userId" int NOT NULL REFERENCES "User"(id),
    "tosViolation" boolean NOT NULL DEFAULT false, unlisted boolean NOT NULL DEFAULT false,
    availability "Availability" NOT NULL DEFAULT 'Public',
    status "Model3DStatus" NOT NULL DEFAULT 'Published', "deletedAt" timestamp(3)
  );
  INSERT INTO "Model3D" (id, "userId", unlisted, availability, "tosViolation") VALUES
    (1, 1, false, 'Public', false),
    (2, 1, true, 'Public', false),
    (3, 1, false, 'Private', false),
    (4, 1, false, 'Public', true),
    (5, 2, false, 'Public', false),
    (6, 3, false, 'Public', false);
  INSERT INTO "Model3D" (id, "userId", status, "deletedAt") VALUES
    (7, 1, 'Draft', NULL), (8, 1, 'Unpublished', NULL), (9, 1, 'Published', now());
`;
const OWNERS: Record<number, number> = { 1: 1, 2: 1, 3: 1, 4: 1, 5: 2, 6: 3, 7: 1, 8: 1, 9: 1 };
const DENIED = [
  ['Private availability', 3],
  ['a ToS violation', 4],
  ['a banned owner', 5],
  ['a deleted owner', 6],
] as const;
const SERVED = [
  ['a public model', 1],
  ['an unlisted model', 2],
] as const;

const stranger = { id: 50, isModerator: false } as never;
const moderator = { id: 99, isModerator: true } as never;
const ownerOf = (id: number) => ({ id: OWNERS[id], isModerator: false } as never);

let h: Awaited<ReturnType<typeof startPglitePrisma>>;
beforeAll(async () => {
  h = await startPglitePrisma(SCHEMA);
});
afterAll(async () => {
  await h?.stop();
});

const published = (id: number) => ({
  id,
  name: `m${id}`,
  userId: OWNERS[id],
  status: Model3DStatus.Published,
  deletedAt: null,
  thumbnailImage: null,
  sourceImage: null,
  tags: [],
  files: [],
});

beforeEach(() => {
  dbMock.dbRead.model3D.findFirst.mockReset();
  dbMock.dbRead.model3D.findFirst.mockImplementation(((args: never) =>
    h.prisma.model3D.findFirst(args)) as never);
  dbMock.dbRead.model3DReview.findUnique.mockResolvedValue(null as never);
  dbMock.dbRead.model3DReview.findMany.mockResolvedValue([] as never);
  dbMock.dbRead.model3DReview.count.mockResolvedValue(0 as never);
  dbMock.dbRead.model3DReview.aggregate.mockResolvedValue({ _count: { _all: 0 } } as never);
  dbMock.dbRead.post.findMany.mockResolvedValue([] as never);
  dbMock.dbRead.$queryRaw.mockResolvedValue([] as never);
});

const READS = {
  getById: async (id: number, user?: never, asModerator = false) => {
    dbMock.dbRead.model3D.findUnique.mockResolvedValue(published(id) as never);
    return getModel3DById({ id, user, asModerator }).then((m) => m.id);
  },
  getFiles: async (id: number, user?: never, asModerator = false) => {
    dbMock.dbRead.model3D.findUnique.mockResolvedValue(published(id) as never);
    return getModel3DFiles({ input: { id }, user, asModerator }).then(() => id);
  },
  getByPostId: async (id: number, user?: { id: number }, asModerator = false) => {
    dbMock.dbRead.post.findUnique.mockResolvedValue({ model3d: published(id) } as never);
    const m = await getModel3DByPostId({
      postId: 1,
      userId: user?.id,
      isModerator: asModerator,
      asModerator,
    });
    if (!m) throw new Error('not found');
    return m.id;
  },
  getRelatedPosts: async (id: number, user?: never, asModerator = false) => {
    dbMock.dbRead.model3D.findUnique.mockResolvedValue({ id, userId: OWNERS[id] } as never);
    return getModel3DRelatedPosts({ input: { model3dId: id, limit: 10 }, user, asModerator }).then(
      () => id
    );
  },
  getReviews: async (id: number, user?: never, asModerator = false) =>
    getModel3DReviews({ input: { model3dId: id, limit: 10, page: 1 }, user, asModerator }).then(
      () => id
    ),
  getReviewSummary: async (id: number, user?: never, asModerator = false) =>
    getModel3DReviewSummary({ input: { model3dId: id }, user, asModerator }).then(() => id),
  getGallerySettings: async (id: number, user?: never, asModerator = false) => {
    dbMock.dbRead.model3D.findUnique.mockResolvedValue({
      id,
      userId: OWNERS[id],
      gallerySettings: null,
    } as never);
    const settings = await getModel3DGallerySettings({ id, user, asModerator });
    if (!settings) throw new Error('not found');
    return id;
  },
};

// The three above read status and deletion from the row they load; these four ask the database.
const UNPUBLISHED = [
  ['a draft', 7],
  ['an unpublished model', 8],
  ['a deleted model', 9],
] as const;
const ROW_FREE_READS = ['getRelatedPosts', 'getReviews', 'getReviewSummary', 'getGallerySettings'];
describe.each(ROW_FREE_READS)('3D model %s for others', (name) => {
  const read = READS[name as keyof typeof READS];
  it.each(UNPUBLISHED)('is not served for %s, signed out or as a stranger', async (_, id) => {
    await expect(read(id)).rejects.toThrow();
    await expect(read(id, stranger)).rejects.toThrow();
  });

  it.each(UNPUBLISHED)('still serves %s to its owner and a moderator', async (_, id) => {
    expect(await read(id, ownerOf(id))).toBe(id);
    expect(await read(id, moderator, true)).toBe(id);
  });
});

describe.each(Object.entries(READS))('3D model %s for others', (_, read) => {
  it.each(DENIED)('is not served for %s, signed out or as a stranger', async (_, id) => {
    await expect(read(id)).rejects.toThrow();
    await expect(read(id, stranger)).rejects.toThrow();
  });

  it.each(SERVED)('serves %s to a signed-out viewer', async (_, id) => {
    expect(await read(id)).toBe(id);
  });

  it.each(DENIED)('still serves a model with %s to its owner and a moderator', async (_, id) => {
    expect(await read(id, ownerOf(id))).toBe(id);
    expect(await read(id, moderator, true)).toBe(id);
  });
});
