import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { sfwBrowsingLevelsFlag } from '~/shared/constants/browsingLevel.constants';
import { Flags } from '~/shared/utils/flags';

vi.mock('~/server/services/creator-gallery-hidden-users.service', () => ({
  bustModelGallerySettings: vi.fn(),
  getCreatorGalleryHiddenUserIds: vi.fn(async () => []),
}));

const {
  bustPostVersionCache,
  getDeletedModelVersionIds,
  getHeldGalleryLevel,
  getHeldLevelsByPost,
  getHeldVersionLevelsOfModels,
  getWithheldVersionIds,
  holdHubRows,
} = await import('~/server/services/model.service');

// Model 1 is minor with PG stored, model 2 is SFW-only with PG13 stored, model 3 is unflagged.
const models: Record<number, { minor: boolean; sfwOnly: boolean; level: number }> = {
  1: { minor: true, sfwOnly: false, level: 1 },
  2: { minor: false, sfwOnly: true, level: 2 },
  3: { minor: false, sfwOnly: false, level: 31 },
};
// Version 10n belongs to model n.
const versionModel = (id: number) => Math.floor(id / 10);

beforeEach(() => {
  vi.clearAllMocks();
  installFakeCacheRedis();
  for (const db of [dbMock.dbRead, dbMock.dbWrite])
    db.model.findFirst.mockImplementation((async ({ where }: { where: { id: number } }) => {
      const model = models[where.id];
      return (
        model && { id: where.id, userId: 9, ...model, gallerySettings: { level: model.level } }
      );
    }) as never);
  dbMock.dbRead.modelVersion.findMany.mockImplementation((async ({
    where,
  }: {
    where: { id: { in: number[] } };
  }) => where.id.in.map((id) => ({ id, modelId: versionModel(id) }))) as never);
  // Post 100n is on version 10n; post 7 is on no version.
  dbMock.dbRead.post.findMany.mockImplementation((async ({
    where,
  }: {
    where: { id: { in: number[] } };
  }) => where.id.in.map((id) => ({ id, modelVersionId: id === 7 ? null : id / 10 }))) as never);
  // The same posts on the primary, filtered by version when the query names some.
  dbMock.dbWrite.post.findMany.mockImplementation((async ({
    where,
  }: {
    where: { id: { in: number[] }; modelVersionId?: { in: number[] } };
  }) =>
    where.id.in
      .map((id) => ({ id, modelVersionId: id === 7 ? null : id / 10 }))
      .filter(
        (post) =>
          !where.modelVersionId ||
          (post.modelVersionId !== null && where.modelVersionId.in.includes(post.modelVersionId))
      )) as never);
  dbMock.dbRead.resourceReview.findUnique.mockImplementation((async ({
    where,
  }: {
    where: { id: number };
  }) => ({ modelVersionId: where.id * 10 })) as never);
});

describe('getHeldGalleryLevel', () => {
  it('holds a request that names only the version of a held model', async () => {
    expect(await getHeldGalleryLevel({ modelVersionId: 10 })).toBe(1);
  });

  it("holds a held model's version even when the request names an unheld model", async () => {
    expect(await getHeldGalleryLevel({ modelId: 3, modelVersionId: 10 })).toBe(1);
  });

  it('holds a request that names many versions when one is of a held model', async () => {
    expect(await getHeldGalleryLevel({ modelVersionIds: [30, 10] })).toBe(1);
  });

  it('holds a request that names a post on a held model', async () => {
    expect(await getHeldGalleryLevel({ postId: 100 })).toBe(1);
  });

  it('holds a page of posts when one is on a held model', async () => {
    expect(await getHeldGalleryLevel({ postIds: [7, 100] })).toBe(1);
  });

  it('does not empty a page of posts over one it cannot find', async () => {
    dbMock.dbRead.post.findMany.mockResolvedValueOnce([{ id: 7, modelVersionId: null }] as never);
    dbMock.dbWrite.post.findMany.mockResolvedValueOnce([] as never);
    expect(await getHeldGalleryLevel({ postIds: [7, 100] })).toBeUndefined();
  });

  it('follows a post to the version it was re-pointed to once told', async () => {
    expect(await getHeldGalleryLevel({ postId: 300 })).toBeUndefined();
    dbMock.dbRead.post.findMany.mockResolvedValue([{ id: 300, modelVersionId: 10 }] as never);
    expect(await getHeldGalleryLevel({ postId: 300 })).toBeUndefined();

    await bustPostVersionCache([300]);

    expect(await getHeldGalleryLevel({ postId: 300 })).toBe(1);
  });

  it('follows a re-pointed post even when a lagging read re-caches the old version', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
    try {
      dbMock.dbRead.post.findMany.mockResolvedValue([{ id: 300, modelVersionId: 30 }] as never);
      await bustPostVersionCache([300]);
      // The replica still has the old version after the first bust's window.
      await vi.advanceTimersByTimeAsync(3_000);
      expect(await getHeldGalleryLevel({ postId: 300 })).toBeUndefined();

      dbMock.dbRead.post.findMany.mockResolvedValue([{ id: 300, modelVersionId: 10 }] as never);
      await vi.advanceTimersByTimeAsync(3_000);

      expect(await getHeldGalleryLevel({ postId: 300 })).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('holds a storyline at the level of its one held chapter', async () => {
    // Chapters on no model (7) and on an unheld model (300), and one on held model 1 (100).
    dbMock.dbRead.post.findMany.mockResolvedValue([
      { id: 7, modelVersionId: null },
      { id: 300, modelVersionId: 30 },
      { id: 100, modelVersionId: 10 },
    ] as never);
    expect(await getHeldGalleryLevel({ postIds: [7, 300, 100] })).toBe(1);
  });

  it('serves nothing for a storyline whose held chapters allow no level in common', async () => {
    // Model 1 is held at PG and model 2 at PG13.
    expect(await getHeldGalleryLevel({ postIds: [100, 200] })).toBe(0);
  });

  it('holds nothing for a post on no model', async () => {
    expect(await getHeldGalleryLevel({ postId: 7 })).toBeUndefined();
  });

  it('serves nothing for a post it cannot find', async () => {
    dbMock.dbRead.post.findMany.mockResolvedValueOnce([] as never);
    dbMock.dbWrite.post.findMany.mockResolvedValueOnce([] as never);
    expect(await getHeldGalleryLevel({ postId: 100 })).toBe(0);
  });

  it('holds nothing for a post whose version is gone', async () => {
    dbMock.dbRead.modelVersion.findMany.mockResolvedValueOnce([] as never);
    expect(await getHeldGalleryLevel({ postId: 100 })).toBeUndefined();
  });

  it('holds a model whose settings it cannot read at SFW rather than skipping it', async () => {
    const read = dbMock.dbRead.model.findFirst.getMockImplementation();
    for (const db of [dbMock.dbRead, dbMock.dbWrite])
      db.model.findFirst.mockImplementation((async (args: { where: { id: number } }) => {
        if (args.where.id === 1) throw new Error('read failed');
        return read?.(args as never);
      }) as never);

    const level = await getHeldGalleryLevel({ modelIds: [3, 1] });
    expect(level).toBeDefined();
    expect(Flags.intersection(level!, ~sfwBrowsingLevelsFlag)).toBe(0);
  });

  it('reads the cached settings of every model on a page in one round trip', async () => {
    await getHeldGalleryLevel({ modelIds: [1, 2, 3] });
    vi.clearAllMocks();

    const level = await getHeldGalleryLevel({ modelIds: [1, 2, 3] });

    expect(level).toBe(models[1].level & models[2].level);
    expect(redisMock.redis.mGet).toHaveBeenCalledTimes(1);
    const singleReads = redisMock.redis.get.mock.calls.filter(([key]) =>
      /^model:gallery-settings:\d+$/.test(String(key))
    );
    expect(singleReads).toEqual([]);
  });

  it('reads each model on its own when the batched read fails', async () => {
    redisMock.redis.mGet.mockRejectedValueOnce(new Error('redis down'));
    expect(await getHeldGalleryLevel({ modelIds: [1, 3] })).toBe(models[1].level);
  });

  it('holds nothing for a model it does not know', async () => {
    expect(await getHeldGalleryLevel({ modelId: 999 })).toBeUndefined();
  });

  it('holds a request that names a review of a held model', async () => {
    expect(await getHeldGalleryLevel({ reviewId: 1 })).toBe(1);
  });

  it('serves nothing for a review it cannot find', async () => {
    dbMock.dbRead.resourceReview.findUnique.mockResolvedValue(null as never);
    expect(await getHeldGalleryLevel({ reviewId: 1 })).toBe(0);
  });

  it('serves nothing for a version it cannot find', async () => {
    dbMock.dbRead.modelVersion.findMany.mockResolvedValueOnce([] as never);
    expect(await getHeldGalleryLevel({ modelVersionId: 10 })).toBe(0);
  });

  it("does not empty a hub's versions over one it cannot find", async () => {
    dbMock.dbRead.modelVersion.findMany.mockResolvedValueOnce([{ id: 30, modelId: 3 }] as never);
    expect(await getHeldGalleryLevel({ modelVersionIds: [30, 99] })).toBeUndefined();
  });

  it('holds a request that names many models when one is held', async () => {
    expect(await getHeldGalleryLevel({ modelIds: [3, 2] })).toBe(2);
  });

  it('holds a request that names only a held model', async () => {
    expect(await getHeldGalleryLevel({ modelId: 2 })).toBe(2);
  });

  it('holds to what every named held model allows', async () => {
    expect(await getHeldGalleryLevel({ modelId: 1, modelVersionId: 20 })).toBe(0);
  });

  it('holds a version of a held model that did not exist when it was first asked about', async () => {
    const lookup = dbMock.dbRead.modelVersion.findMany;
    const found = lookup.getMockImplementation();
    lookup.mockResolvedValueOnce([] as never);
    expect(await getHeldGalleryLevel({ modelVersionId: 10 })).toBe(0);

    lookup.mockImplementation(found as never);
    expect(await getHeldGalleryLevel({ modelVersionId: 10 })).toBe(1);
  });

  it('holds a post on a held model that did not exist when it was first asked about', async () => {
    const lookup = dbMock.dbRead.post.findMany;
    const found = lookup.getMockImplementation();
    lookup.mockResolvedValueOnce([] as never);
    dbMock.dbWrite.post.findMany.mockResolvedValueOnce([] as never);
    expect(await getHeldGalleryLevel({ postId: 100 })).toBe(0);

    lookup.mockImplementation(found as never);
    expect(await getHeldGalleryLevel({ postId: 100 })).toBe(1);
  });

  it('holds nothing for an unheld model and its version', async () => {
    expect(await getHeldGalleryLevel({ modelId: 3, modelVersionId: 30 })).toBeUndefined();
  });
});

describe('getHeldLevelsByPost', () => {
  beforeEach(() => {
    dbMock.dbRead.model.findMany.mockImplementation((async ({
      where,
    }: {
      where: { id: { in: number[] } };
    }) => where.id.in.map((id) => ({ id, userId: id * 11 }))) as never);
  });

  it("gives each post on a held model that model's held level and owner, and no other post", async () => {
    const held = await getHeldLevelsByPost([100, 200, 300, 7, 100]);

    expect(Object.fromEntries(held)).toEqual({
      100: { level: 1, ownerId: 11 },
      200: { level: 2, ownerId: 22 },
    });
  });

  it('holds a post not yet on the replica by the version the primary has it on', async () => {
    dbMock.dbRead.post.findMany.mockResolvedValueOnce([{ id: 100, modelVersionId: 10 }] as never);

    expect(Object.fromEntries(await getHeldLevelsByPost([100, 200]))).toEqual({
      100: { level: 1, ownerId: 11 },
      200: { level: 2, ownerId: 22 },
    });
  });

  it("still holds a post when its model's owner cannot be found", async () => {
    dbMock.dbRead.model.findMany.mockResolvedValueOnce([] as never);

    expect(Object.fromEntries(await getHeldLevelsByPost([100]))).toEqual({
      100: { level: 1, ownerId: undefined },
    });
  });

  it('holds the same posts without reading owners when asked not to', async () => {
    expect(
      Object.fromEntries(await getHeldLevelsByPost([100, 200], { withOwners: false }))
    ).toEqual({
      100: { level: 1, ownerId: undefined },
      200: { level: 2, ownerId: undefined },
    });
    expect(dbMock.dbRead.model.findMany).not.toHaveBeenCalled();
  });

  it('asks nothing for no posts, or for posts on no held model', async () => {
    expect((await getHeldLevelsByPost([])).size).toBe(0);
    expect((await getHeldLevelsByPost([300, 7])).size).toBe(0);
    expect(dbMock.dbRead.model.findMany).not.toHaveBeenCalled();
  });
});

describe('getWithheldVersionIds', () => {
  // Model 4 is taken down and model 5 archived, both owned by user 9; model 3 is in no mode.
  beforeEach(() => {
    dbMock.dbRead.model.findMany.mockImplementation((async ({
      where,
    }: {
      where: { id: { in: number[] } };
    }) =>
      where.id.in.map((id) => ({
        id,
        userId: 9,
        mode: id === 4 ? 'TakenDown' : id === 5 ? 'Archived' : null,
      }))) as never);
  });

  it("names only a taken-down model's versions", async () => {
    expect([...(await getWithheldVersionIds([30, 40, 41, 50]))].sort()).toEqual([40, 41]);
  });

  it("names none of a taken-down model's versions to its owner", async () => {
    expect([...(await getWithheldVersionIds([40, 41], 9))]).toEqual([]);
  });

  it("names a taken-down model's versions to a viewer who does not own it", async () => {
    expect([...(await getWithheldVersionIds([40], 8))]).toEqual([40]);
  });

  it('names no version it cannot find', async () => {
    dbMock.dbRead.modelVersion.findMany.mockResolvedValueOnce([] as never);
    expect([...(await getWithheldVersionIds([42]))]).toEqual([]);
  });
});

describe('getDeletedModelVersionIds', () => {
  beforeEach(() => {
    // Model 2 is deleted; the fake answers the status the query asks for, so a query that stops
    // asking for one returns every model.
    const status: Record<number, string> = { 1: 'Published', 2: 'Deleted', 3: 'Unpublished' };
    dbMock.dbRead.model.findMany.mockImplementation((async ({
      where,
    }: {
      where: { id: { in: number[] }; status?: string };
    }) =>
      where.id.in
        .filter((id) => where.status === undefined || status[id] === where.status)
        .map((id) => ({ id }))) as never);
  });

  it('names only the versions of a deleted model, whether or not their model is known', async () => {
    // 20 is looked up; 30 comes mapped to deleted model 2, which the version cache would not say
    // (it maps 30 to model 3), so the caller's map must be used; 990's model is not deleted.
    const deleted = await getDeletedModelVersionIds([10, 20, 30, 990], new Map([[30, 2]]));

    expect([...deleted]).toEqual([20, 30]);
  });
});

describe('getHeldVersionLevelsOfModels', () => {
  // Model 1 (held at 1) has versions 10-12, model 2 (held at 2) has 20-21, model 3 (unheld) has 30.
  const versions = [
    { id: 10, modelId: 1 },
    { id: 11, modelId: 1 },
    { id: 12, modelId: 1 },
    { id: 20, modelId: 2 },
    { id: 21, modelId: 2 },
    { id: 30, modelId: 3 },
  ];
  // Answers the version-to-model lookup and the by-model read, honouring a deleted-model filter.
  // The replica answers the version-to-model lookup only, as if it had not caught up on the rest;
  // the primary answers the by-model read, honouring a deleted-model filter if one is sent.
  type VersionWhere = {
    id?: { in: number[] };
    modelId?: { in: number[] };
    model?: { status: { not: string } };
  };
  const stubVersionTable = (deleted: number[] = []) => {
    const answer = (where: VersionWhere) =>
      versions.filter(
        (v) =>
          (!where.id || where.id.in.includes(v.id)) &&
          (!where.modelId || where.modelId.in.includes(v.modelId)) &&
          (where.model?.status.not !== 'Deleted' || !deleted.includes(v.modelId))
      );
    dbMock.dbRead.modelVersion.findMany.mockImplementation((async ({
      where,
    }: {
      where: VersionWhere;
    }) => (where.modelId ? [] : answer(where))) as never);
    dbMock.dbWrite.modelVersion.findMany.mockImplementation((async ({
      where,
    }: {
      where: VersionWhere;
    }) => answer(where)) as never);
  };

  it('gives every version of a held model its level, named or not, and no unheld model', async () => {
    stubVersionTable();
    // Model 1 named as a Model source; model 2 reached through its version 20; 30 is unheld.
    const held = await getHeldVersionLevelsOfModels([1], [20, 30]);

    expect(Object.fromEntries(held)).toEqual({ 10: 1, 11: 1, 12: 1, 20: 2, 21: 2 });
  });

  it("drops a user source's image made with a held model's unnamed version", async () => {
    stubVersionTable();
    // Image 5 is posted to unheld version 30 (a user source's post) and carries version 12 by hand.
    dbMock.dbWrite.$queryRaw.mockResolvedValue([
      { imageId: 5, modelVersionId: 12, detected: false },
    ] as never);
    const levels = [...(await getHeldVersionLevelsOfModels([1], []))];
    const rows = [
      { id: 5, user: { id: 8 }, postId: 300, nsfwLevel: 4 },
      { id: 6, user: { id: 8 }, postId: 300, nsfwLevel: 4 },
    ];

    expect((await holdHubRows(rows, levels)).map((row) => row.id)).toEqual([6]);
  });

  // A deleted model adds no source (#10468), but its images can still reach a hub another way.
  it('still holds a deleted model', async () => {
    stubVersionTable([2]);
    const held = await getHeldVersionLevelsOfModels([1], [20]);

    expect(Object.fromEntries(held)).toEqual({ 10: 1, 11: 1, 12: 1, 20: 2, 21: 2 });
  });

  it("drops a deleted held model's image a user source brings in, and serves a deleted unheld one's", async () => {
    stubVersionTable([2, 3]);
    // Both are posted to a user source's post; image 7 carries deleted held model 2's version 21,
    // image 8 deleted unheld model 3's version 30.
    dbMock.dbWrite.$queryRaw.mockResolvedValue([
      { imageId: 7, modelVersionId: 21, detected: true },
    ] as never);
    const levels = [...(await getHeldVersionLevelsOfModels([2, 3], []))];
    const rows = [
      { id: 7, user: { id: 8 }, postId: 300, nsfwLevel: 4 },
      { id: 8, user: { id: 8 }, postId: 300, nsfwLevel: 4 },
    ];

    expect((await holdHubRows(rows, levels)).map((row) => row.id)).toEqual([8]);
  });
});

// #317: a hub serves each image at the level of the held versions it carries, not the whole hub
// at the level of its most held model.
describe('holdHubRows', () => {
  const [PG, PG13, R] = [1, 2, 4];
  // The replica has not caught up on any post: what a page is posted to must come from the primary.
  beforeEach(() => {
    dbMock.dbRead.post.findMany.mockResolvedValue([] as never);
  });
  type Resource = { imageId: number; modelVersionId: number; detected: boolean };
  // Stands in for the ImageResourceNew read, filtering by the ids the query was built with.
  const stubResources = (resources: Resource[]) =>
    dbMock.dbWrite.$queryRaw.mockImplementation((async (
      _strings: TemplateStringsArray,
      ...values: { values: number[] }[]
    ) =>
      resources.filter(
        (r) => values[0].values.includes(r.imageId) && values[1].values.includes(r.modelVersionId)
      )) as never);
  const ids = (rows: { id: number }[]) => rows.map((row) => row.id);

  it('drops an image above the level of a held version, however it is attributed', async () => {
    // Post 300 is on unheld version 30 (a user source's post); post 100 is on held version 10.
    stubResources([
      { imageId: 3, modelVersionId: 10, detected: true },
      { imageId: 4, modelVersionId: 10, detected: false },
    ]);
    const rows = [
      { id: 1, user: { id: 9 }, postId: 300, nsfwLevel: R }, // carries no held version
      { id: 2, user: { id: 9 }, postId: 100, nsfwLevel: R }, // posted to the held version
      { id: 3, user: { id: 9 }, postId: 300, nsfwLevel: R }, // held version detected in its resources
      { id: 4, user: { id: 9 }, postId: 300, nsfwLevel: R }, // held version added by hand
      { id: 5, user: { id: 9 }, postId: 100, nsfwLevel: PG }, // posted to the held version, within its level
    ];

    expect(ids(await holdHubRows(rows, [[10, PG]]))).toEqual([1, 5]);
  });

  it('holds each image to the held versions it carries, not to every held version', async () => {
    stubResources([
      { imageId: 3, modelVersionId: 10, detected: false },
      { imageId: 4, modelVersionId: 20, detected: true },
    ]);
    const rows = [
      { id: 1, user: { id: 9 }, postId: 200, nsfwLevel: PG13 }, // version 20, held at PG13
      { id: 2, user: { id: 9 }, postId: 100, nsfwLevel: PG13 }, // version 10, held at PG
      { id: 3, user: { id: 9 }, postId: 200, nsfwLevel: PG13 }, // both: the narrower wins
      { id: 4, user: { id: 9 }, postId: 100, nsfwLevel: PG13 }, // both, the wider one read last: still the narrower
    ];

    expect(
      ids(
        await holdHubRows(rows, [
          [10, PG],
          [20, PG13],
        ])
      )
    ).toEqual([1]);
  });

  it('holds every image to every held level when the attributions cannot be read', async () => {
    dbMock.dbWrite.$queryRaw.mockRejectedValue(new Error('statement timeout'));
    const rows = [
      { id: 1, user: { id: 9 }, postId: 300, nsfwLevel: R },
      { id: 2, user: { id: 9 }, postId: 300, nsfwLevel: PG13 },
      { id: 3, user: { id: 9 }, postId: 100, nsfwLevel: R },
    ];

    expect(ids(await holdHubRows(rows, [[10, PG | PG13]]))).toEqual([2]);
  });

  it('holds every image to the intersection of several held levels when unreadable', async () => {
    dbMock.dbWrite.$queryRaw.mockRejectedValue(new Error('statement timeout'));
    const rows = [
      { id: 1, user: { id: 9 }, postId: 300, nsfwLevel: PG },
      { id: 2, user: { id: 9 }, postId: 300, nsfwLevel: PG13 },
      { id: 3, user: { id: 9 }, postId: 300, nsfwLevel: R },
    ];

    expect(
      ids(
        await holdHubRows(rows, [
          [10, PG | PG13],
          [20, PG13 | R],
        ])
      )
    ).toEqual([2]);
  });

  // An unrated image is its owner's to see; to anyone else a held version keeps it out.
  describe('an unrated image on a held version', () => {
    const OWNER = 7;
    const rows = [
      { id: 1, user: { id: OWNER }, postId: 100, nsfwLevel: 0 },
      { id: 2, user: { id: 8 }, postId: 100, nsfwLevel: 0 },
    ];
    beforeEach(() => {
      stubResources([]);
    });

    it('passes for its owner and no one else', async () => {
      expect(ids(await holdHubRows(rows, [[10, PG]], OWNER))).toEqual([1]);
    });

    it("still drops the owner's own rated image above the held level", async () => {
      const own = [{ id: 3, user: { id: OWNER }, postId: 100, nsfwLevel: R }];
      expect(ids(await holdHubRows(own, [[10, PG]], OWNER))).toEqual([]);
    });

    it('passes for no one when the viewer is not on an owner view', async () => {
      expect(ids(await holdHubRows(rows, [[10, PG]], undefined))).toEqual([]);
    });

    it('passes for its owner when the attributions cannot be read', async () => {
      dbMock.dbWrite.$queryRaw.mockRejectedValue(new Error('statement timeout'));
      expect(ids(await holdHubRows(rows, [[10, PG]], OWNER))).toEqual([1]);
    });
  });
});
