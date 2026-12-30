import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import type * as ModelService from '~/server/services/model.service';
import { NsfwLevel } from '~/server/common/enums';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import { ApiKeyType } from '~/shared/utils/prisma/enums';

const OWNER = 7;
const MODEL = 100;
const VERSION = 200;
const OTHER_MODEL = 101;
const OTHER_VERSION = 201;

// Before the env module parses them on import.
vi.hoisted(() => {
  vi.stubEnv('SERVER_DOMAIN_GREEN', 'civitai.com');
  vi.stubEnv('SERVER_DOMAIN_GREEN_ALIASES', '');
  vi.stubEnv('SERVER_DOMAIN_RED', 'civitai.red');
  vi.stubEnv('SERVER_DOMAIN_RED_ALIASES', '');
});

const {
  getModelsRaw,
  getImagesForModelVersion,
  getImagesForModelVersionCache,
  getSponsoredModels,
  readTargets,
  modelRow,
} = vi.hoisted(() => ({
  getModelsRaw: vi.fn(),
  getImagesForModelVersion: vi.fn(),
  getImagesForModelVersionCache: vi.fn(),
  getSponsoredModels: vi.fn(async (): Promise<unknown[]> => []),
  readTargets: vi.fn(async () => [
    { toModelId: 100, toArticleId: null },
    { toModelId: 101, toArticleId: null },
  ]),
  modelRow: { minor: false, sfwOnly: false },
}));

// The real holdShowcaseImages; only the model read is stubbed.
vi.mock('~/server/services/model.service', async (importOriginal) => ({
  ...(await importOriginal<typeof ModelService>()),
  getModelsRaw,
}));
vi.mock('~/server/services/image.service', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getImagesForModelVersion,
  getImagesForModelVersionCache,
}));
vi.mock('~/server/services/hot-reads-6.reads', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  readModelAssociationTargetsViaKysely: readTargets,
}));
vi.mock('~/server/db/kyselyDb.lazy', () => ({ loadKyselyDb: async () => ({ kyselyRead: {} }) }));
vi.mock('~/server/services/promotion.service', () => ({ getSponsoredModels }));
vi.mock('~/server/services/generation/coverage-source', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  nextCoverageEnabled: async () => false,
}));
vi.mock('~/server/services/generation/generation.service', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  resolveCanGenerateForVersions: async () => new Map(),
}));
vi.mock('~/server/services/user-preferences.service', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  HiddenUsers: { getCached: async () => [] },
  BlockedByUsers: { getCached: async () => [] },
  BlockedUsers: { getCached: async () => [] },
}));

import { getAssociatedResourcesCardDataHandler } from '~/server/controllers/model.controller';

const image = (id: number, nsfwLevel: number, extra: { poi?: boolean; minor?: boolean } = {}) => ({
  id,
  nsfwLevel,
  userId: OWNER,
  modelVersionId: VERSION,
  poi: false,
  minor: false,
  ...extra,
});

const scopedKey = {
  apiKeyId: 9,
  apiKeyType: ApiKeyType.User,
  subject: { type: 'apiKey', id: 9 },
  tokenScope: TokenScope.ModelsRead,
};

async function cardImages(
  ctx: { user?: { id: number; isModerator?: boolean } } & Record<string, unknown>,
  addons: { disablePoi?: boolean; disableMinor?: boolean; excludedTagIds?: number[] } = {},
  { browsingLevel = 31, cover = {} as Record<string, unknown> } = {}
) {
  getModelsRaw.mockImplementation(async ({ input }: { input: Record<string, unknown> }) => {
    // Stands in for the addon resolution getModelsRaw runs on the input it is given.
    Object.assign(input, addons);
    return {
      items: [
        {
          id: OTHER_MODEL,
          name: 'other',
          nsfwLevel: 31,
          mode: null,
          ...modelRow,
          user: { id: 8 },
          modelVersions: [{ id: OTHER_VERSION }],
          hashes: [],
          tagsOnModels: [],
          rank: {},
          metricPrivacy: null,
        },
        {
          id: MODEL,
          name: 'model',
          nsfwLevel: 31,
          mode: null,
          ...modelRow,
          ...cover,
          user: { id: OWNER },
          modelVersions: [{ id: VERSION }],
          hashes: [],
          tagsOnModels: [],
          rank: {},
          metricPrivacy: null,
        },
      ],
    };
  });
  const result = await getAssociatedResourcesCardDataHandler({
    input: { fromId: 1, type: 'model', browsingLevel },
    ctx: { features: {}, req: { headers: {} }, ...ctx },
  } as never);
  const cards = result as { id: number; images: { id: number }[] }[];
  const ids = (id: number) => cards.find((r) => r.id === id)?.images.map((i) => i.id) ?? [];
  lastOther = ids(OTHER_MODEL);
  return ids(MODEL);
}
let lastOther: number[] = [];

describe('associated-resource card images', () => {
  beforeEach(() => {
    modelRow.minor = false;
    modelRow.sfwOnly = false;
    redisMock.redis.get.mockResolvedValue(null);
    dbMock.dbRead.$queryRaw.mockResolvedValue([]);
    dbMock.dbWrite.$queryRaw.mockResolvedValue([]);
    getImagesForModelVersion.mockResolvedValue([
      image(1, NsfwLevel.PG),
      image(2, NsfwLevel.PG13),
      image(3, NsfwLevel.X),
      image(4, NsfwLevel.PG, { poi: true }),
      image(5, NsfwLevel.PG, { minor: true }),
      { ...image(11, NsfwLevel.PG), userId: 8, modelVersionId: OTHER_VERSION },
      { ...image(13, NsfwLevel.X), userId: 8, modelVersionId: OTHER_VERSION },
    ]);
  });

  it.each([
    ['a session', {}, true],
    ['a scoped key', scopedKey, false],
  ])("reads the cards with the owner's view only on %s", async (_n, credential, ownerView) => {
    await cardImages({ user: { id: OWNER }, ...credential });
    expect(getModelsRaw.mock.calls.at(-1)?.[0]).toMatchObject({ ownerView });
  });

  it.each([
    ['civitai.red', 'red'],
    ['civitai.com', 'green'],
  ])('reads the cards for the host %s serves', async (host, domain) => {
    await cardImages({ user: { id: 99 }, req: { headers: { host } } });
    expect(getModelsRaw.mock.calls.at(-1)?.[0]).toMatchObject({ domain });
  });

  it('keeps an unheld model whole when no setting hides anything', async () => {
    expect(await cardImages({ user: { id: 99 } })).toEqual([1, 2, 3, 4, 5]);
  });

  it('drops poi and minor entries the viewer settings hide, each on its own', async () => {
    expect(await cardImages({ user: { id: 99 } }, { disablePoi: true })).toEqual([1, 2, 3, 5]);
    expect(await cardImages({ user: { id: 99 } }, { disableMinor: true })).toEqual([1, 2, 3, 4]);
  });

  // A guard: the route never sets pending, so the cache's images are all rated today.
  it('guard: drops an unrated image for a moderator on a scoped key, not on a session', async () => {
    getImagesForModelVersion.mockResolvedValue([image(1, NsfwLevel.PG), image(6, 0)]);
    expect(await cardImages({ user: { id: 5, isModerator: true }, ...scopedKey })).toEqual([1]);
    expect(await cardImages({ user: { id: 5, isModerator: true } })).toEqual([1, 6]);
  });

  describe('a minor or SFW-only model', () => {
    // Stored at PG: the PG-13 entry drops, which the SFW fallback level would keep.
    beforeEach(() => {
      modelRow.sfwOnly = true;
      redisMock.redis.get.mockResolvedValue(
        JSON.stringify({ sfwHeld: true, level: NsfwLevel.PG }) as never
      );
    });

    it('holds its card images at the stored gallery level', async () => {
      expect(await cardImages({ user: { id: 99 } })).toEqual([1, 4, 5]);
      expect(await cardImages({})).toEqual([1, 4, 5]);
      modelRow.sfwOnly = false;
      modelRow.minor = true;
      expect(await cardImages({ user: { id: 99 } })).toEqual([1, 4, 5]);
    });

    it('serves it whole to its owner and a moderator on a session', async () => {
      expect(await cardImages({ user: { id: OWNER } })).toEqual([1, 2, 3, 4, 5]);
      // Another creator's held model stays held for this owner.
      expect(lastOther).toEqual([11]);
      expect(await cardImages({ user: { id: 5, isModerator: true } })).toEqual([1, 2, 3, 4, 5]);
    });

    it('holds it for its owner or a moderator on a scoped key', async () => {
      expect(await cardImages({ user: { id: OWNER }, ...scopedKey })).toEqual([1, 4, 5]);
      expect(await cardImages({ user: { id: 5, isModerator: true }, ...scopedKey })).toEqual([
        1, 4, 5,
      ]);
    });
  });

  describe('the cover the creator picked', () => {
    const COVER = 50;
    const SFW_COVER = 51;
    const OLD_VERSION = 199;
    const viewer = { user: { id: 99 } };

    /** The newest version's own image is 1; both covers sit on an older version. */
    function covers(extra: Record<string, unknown> = {}) {
      const older = [COVER, SFW_COVER].map((id) => ({
        ...image(id, NsfwLevel.PG),
        modelVersionId: OLD_VERSION,
        tags: [],
        ...extra,
      }));
      getImagesForModelVersion.mockImplementation(async ({ imageIds }: { imageIds?: number[] }) =>
        imageIds ? older.filter(({ id }) => imageIds.includes(id)) : [image(1, NsfwLevel.PG)]
      );
      getImagesForModelVersionCache.mockResolvedValue({ [OLD_VERSION]: { images: older } });
      dbMock.dbRead.image.findMany.mockResolvedValue(
        older.map(({ id }) => ({
          id,
          post: { userId: OWNER, modelVersionId: OLD_VERSION, modelVersion: { modelId: MODEL } },
        })) as never
      );
    }
    /** The version showcase's reads, answered as if `featured` were in it on the red site. */
    function featureCommunityImage(featured: ReturnType<typeof image>, tagId: number) {
      const row = { modelVersionId: OLD_VERSION, imageId: featured.id, site: 'red' };
      const answer = async (query: unknown) => {
        const sql = (
          Array.isArray(query) ? query : (query as { strings?: string[] })?.strings ?? []
        ).join('?');
        if (sql.includes('SELECT DISTINCT s."modelVersionId", mv."modelId", s."imageId"'))
          return [{ ...row, modelId: MODEL }];
        if (sql.includes('SELECT s."modelVersionId", s."imageId", s.site, s.source'))
          return [{ ...row, source: 'Community', position: null, excluded: false }];
        if (sql.includes('u.username AS "authorUsername"')) return [{ ...featured, ...row }];
        if (sql.includes('FROM "TagsOnImageDetails"')) return [{ imageId: featured.id, tagId }];
        if (sql.includes('SELECT i.id, i."nsfwLevel" FROM "Image" i')) return [featured];
        return [];
      };
      dbMock.dbRead.$queryRaw.mockImplementation(answer as never);
      dbMock.dbWrite.$queryRaw.mockImplementation(answer as never);
    }
    const picked = { cover: { coverImageId: COVER } };

    it("leads the card, ahead of the newest version's first image", async () => {
      covers();
      expect(await cardImages(viewer, {}, picked)).toEqual([COVER, 1]);
    });

    it('is not shown above the browsing level', async () => {
      covers({ nsfwLevel: NsfwLevel.X });
      expect(await cardImages(viewer, {}, { ...picked, browsingLevel: 3 })).toEqual([1]);
      expect(await cardImages(viewer, {}, picked)).toEqual([COVER, 1]);
    });

    it('follows the live rating, not the cached one', async () => {
      covers();
      getImagesForModelVersion.mockImplementation(async ({ imageIds }: { imageIds?: number[] }) => [
        imageIds ? image(COVER, NsfwLevel.X) : image(1, NsfwLevel.PG),
      ]);
      expect(await cardImages(viewer, {}, { ...picked, browsingLevel: 3 })).toEqual([1]);
      getImagesForModelVersion.mockImplementation(async ({ imageIds }: { imageIds?: number[] }) =>
        imageIds ? [] : [image(1, NsfwLevel.PG)]
      );
      expect(await cardImages(viewer, {}, picked)).toEqual([1]);
    });

    it('is not shown with an excluded tag, except to its uploader', async () => {
      covers({ tags: [77] });
      expect(await cardImages(viewer, { excludedTagIds: [77] }, picked)).toEqual([1]);
      expect(await cardImages(viewer, { excludedTagIds: [78] }, picked)).toEqual([COVER, 1]);
      expect(await cardImages({ user: { id: OWNER } }, { excludedTagIds: [77] }, picked)).toEqual([
        COVER,
        1,
      ]);
    });

    it('is not shown when the poi or minor setting hides it', async () => {
      covers({ poi: true });
      expect(await cardImages(viewer, { disablePoi: true }, picked)).toEqual([1]);
      covers({ minor: true });
      expect(await cardImages(viewer, { disableMinor: true }, picked)).toEqual([1]);
    });

    it("is held at an SFW-only model's gallery level", async () => {
      modelRow.sfwOnly = true;
      covers({ nsfwLevel: NsfwLevel.X });
      expect(await cardImages(viewer, {}, picked)).toEqual([1]);
    });

    it('can be a featured community image, held to the same level and excluded tags', async () => {
      covers();
      dbMock.dbRead.image.findMany.mockResolvedValue([]);
      featureCommunityImage({ ...image(COVER, NsfwLevel.R), userId: 8 }, 77);
      expect(await cardImages(viewer, {}, picked)).toEqual([COVER, 1]);
      expect(await cardImages(viewer, {}, { ...picked, browsingLevel: 3 })).toEqual([1]);
      expect(await cardImages(viewer, { excludedTagIds: [77] }, picked)).toEqual([1]);
    });

    it('is the .com cover at a safe browsing level', async () => {
      covers();
      const cover = { coverImageId: COVER, sfwCoverImageId: SFW_COVER, nsfw: false };
      expect(await cardImages(viewer, {}, { cover, browsingLevel: 3 })).toEqual([SFW_COVER, 1]);
      expect(await cardImages(viewer, {}, { cover })).toEqual([COVER, 1]);
    });

    it('is the .com cover of a mature model with a face, and only PG or PG-13', async () => {
      const cover = {
        coverImageId: COVER,
        sfwCoverImageId: SFW_COVER,
        nsfw: true,
        hasSfwFace: true,
      };
      covers({ nsfwLevel: NsfwLevel.PG13 });
      expect(await cardImages(viewer, {}, { cover, browsingLevel: 3 })).toEqual([SFW_COVER, 1]);
      covers({ nsfwLevel: NsfwLevel.R });
      expect(await cardImages(viewer, {}, { cover, browsingLevel: 3 })).toEqual([1]);
    });
  });
});

describe('sponsored cards in Suggested Resources', () => {
  // The model's own rating. Organic order is 1, 2, 3, 4; model 5 is only there as a paid run.
  const levels: Record<number, number> = {
    1: NsfwLevel.PG,
    2: NsfwLevel.PG,
    3: NsfwLevel.PG,
    4: NsfwLevel.X,
    5: NsfwLevel.X,
  };
  const run = (modelId: number, servingLevel: number) => ({
    placementId: modelId * 10,
    modelId,
    servingLevel,
  });

  async function cards() {
    const result = (await getAssociatedResourcesCardDataHandler({
      input: { fromId: 9, type: 'Suggested', browsingLevel: 31 },
      ctx: { features: {}, req: { headers: {} }, user: { id: 99 } },
    } as never)) as { id: number; sponsored: boolean }[];
    return result.map(({ id, sponsored }) => [id, sponsored]);
  }

  beforeEach(() => {
    redisMock.redis.get.mockResolvedValue(null);
    dbMock.dbRead.$queryRaw.mockResolvedValue([]);
    dbMock.dbWrite.$queryRaw.mockResolvedValue([]);
    readTargets.mockResolvedValue(
      [1, 2, 3, 4].map((toModelId) => ({ toModelId, toArticleId: null }))
    );
    getModelsRaw.mockResolvedValue({
      items: Object.entries(levels).map(([id, nsfwLevel]) => ({
        id: Number(id),
        name: `model ${id}`,
        nsfwLevel,
        mode: null,
        minor: false,
        sfwOnly: false,
        user: { id: 8 },
        modelVersions: [{ id: Number(id) + 1000 }],
        hashes: [],
        tagsOnModels: [],
        rank: {},
        metricPrivacy: null,
      })),
    });
    getImagesForModelVersion.mockResolvedValue(
      Object.keys(levels).map((id) => ({
        ...image(Number(id), NsfwLevel.PG),
        userId: 8,
        modelVersionId: Number(id) + 1000,
      }))
    );
  });

  it('go in together from the second slot, once each', async () => {
    getSponsoredModels.mockResolvedValue([
      run(3, NsfwLevel.PG),
      run(5, NsfwLevel.PG | NsfwLevel.X),
    ]);
    expect(await cards()).toEqual([
      [1, false],
      [3, true],
      [5, true],
      [2, false],
      [4, false],
    ]);
  });

  it('are each held to their own accepted level, so one over it drops alone', async () => {
    getSponsoredModels.mockResolvedValue([
      run(3, NsfwLevel.PG),
      run(4, NsfwLevel.PG),
      run(5, NsfwLevel.PG | NsfwLevel.X),
    ]);
    expect(await cards()).toEqual([
      [1, false],
      [3, true],
      [5, true],
      [2, false],
    ]);
  });
});
