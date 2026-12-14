import { beforeEach, describe, expect, it } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { Model3DStatus } from '~/shared/utils/prisma/enums';

// The model itself is reachable by id; model3d-by-id-reachable.test.ts covers when it is not.
beforeEach(() => {
  dbMock.dbRead.model3D.findFirst.mockResolvedValue({ id: 9 } as never);
});

const { getModel3DByPostId } = await import('~/server/services/model3d.service');

const UPLOADER = 5;
const thumbnailFor = async (
  nsfwLevel: number,
  userId?: number,
  { needsReview = null as string | null, isModerator = false } = {}
) => {
  dbMock.dbRead.post.findUnique.mockResolvedValue({
    model3d: {
      id: 9,
      name: 'm',
      userId: UPLOADER,
      status: Model3DStatus.Published,
      deletedAt: null,
      thumbnailImage: {
        id: 1,
        url: 'u',
        name: null,
        userId: UPLOADER,
        nsfwLevel,
        modelRestricted: true,
        needsReview,
      },
    },
  } as never);
  return (
    (
      await getModel3DByPostId({
        postId: 3,
        userId,
        isModerator,
        asOwner: userId !== undefined,
        asModerator: isModerator,
      })
    )?.thumbnailImage ?? null
  );
};

describe("getModel3DByPostId's thumbnail restricted by its base model", () => {
  it('withholds a mature one from everyone but its uploader', async () => {
    expect(await thumbnailFor(4)).toBeNull();
    expect(await thumbnailFor(4, 6)).toBeNull();
    expect(await thumbnailFor(4, UPLOADER)).toEqual({ id: 1, url: 'u', name: null });
  });

  it('keeps a SFW one', async () => {
    expect(await thumbnailFor(1, 6)).toEqual({ id: 1, url: 'u', name: null });
  });
});

describe("getModel3DByPostId's thumbnail under a review hold", () => {
  const shown = { id: 1, url: 'u', name: null };
  const held = { needsReview: 'poi' };

  it('🔴 is withheld from a stranger and a signed-out viewer', async () => {
    expect(await thumbnailFor(1, 6, held)).toBeNull();
    expect(await thumbnailFor(1, undefined, held)).toBeNull();
  });

  it('is shown to its uploader and a moderator', async () => {
    expect(await thumbnailFor(1, UPLOADER, held)).toEqual(shown);
    expect(await thumbnailFor(1, 6, { ...held, isModerator: true })).toEqual(shown);
  });
});
