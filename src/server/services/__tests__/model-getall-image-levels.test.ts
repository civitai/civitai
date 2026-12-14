import { beforeEach, describe, expect, it, vi } from 'vitest';
import '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { getModelsWithImagesAndModelVersions } from '~/server/services/model.service';
import {
  getImagesForModelVersion,
  getImagesForModelVersionCache,
} from '~/server/services/image.service';
import { getCoverImages } from '~/server/services/model-cover.service';
import { enforceBlockedBrowsingTagsForModels } from '~/server/services/blocked-browsing-tags.service';
import { dataForModelsCache } from '~/server/redis/caches';
import { matureRestrictedBaseModels } from '~/shared/constants/basemodel.constants';
import type { SessionUser } from '~/types/session';
import {
  MODEL,
  OWNER,
  VERSION,
  cardImage,
  extraFeedRows,
  feedModelRows,
  modelRow,
  resetModelRow,
  stubPackedRedis,
} from './getall-feed-harness';

stubPackedRedis();

vi.mock('~/server/services/image.service', async () =>
  (await import('./getall-feed-harness')).imageServiceModule()
);
vi.mock('~/server/flipt/client', async () =>
  (await import('./getall-feed-harness')).fliptClientModule()
);
vi.mock('~/server/services/blocked-browsing-tags.service', () => ({
  enforceBlockedBrowsingTagsForModels: vi.fn(),
}));
vi.mock('~/server/db/pgDb', () => ({
  pgDbRead: {
    cancellableQuery: async () => ({
      result: async () => (await import('./getall-feed-harness')).feedModelRows(),
    }),
  },
  pgDbWrite: {},
  pgDbReadLong: {},
}));
vi.mock('~/server/redis/caches', async (importOriginal) =>
  (await import('./getall-feed-harness')).cachesModule(importOriginal)
);
vi.mock('~/server/services/user.service', async (importOriginal) =>
  (await import('./getall-feed-harness')).userServiceModule(importOriginal)
);
vi.mock('~/server/services/cosmetic.service', async (importOriginal) =>
  (await import('./getall-feed-harness')).cosmeticServiceModule(importOriginal)
);
vi.mock('~/server/services/paid-access.service', async (importOriginal) =>
  (await import('./getall-feed-harness')).paidAccessServiceModule(importOriginal)
);
vi.mock('~/server/services/model-cover.service', async () =>
  (await import('./getall-feed-harness')).modelCoverServiceModule()
);
vi.mock('~/server/services/generation/coverage-source', async (importOriginal) =>
  (await import('./getall-feed-harness')).coverageSourceModule(importOriginal)
);

const image = (id: number, nsfwLevel: number, extra: { poi?: boolean; minor?: boolean } = {}) =>
  cardImage(id, { nsfwLevel, ...extra });

async function cardImages(
  browsingLevel: number,
  opts: {
    user?: Partial<SessionUser>;
    heldViewer?: boolean;
    disablePoi?: boolean;
    disableMinor?: boolean;
  } = {}
) {
  vi.mocked(enforceBlockedBrowsingTagsForModels).mockImplementation(async (input) => {
    // Stands in for the addon resolution getModelsRaw runs on the viewer's input.
    if (opts.disablePoi) input.disablePoi = true;
    if (opts.disableMinor) input.disableMinor = true;
    return { emptyResult: false };
  });
  const { items } = await getModelsWithImagesAndModelVersions({
    input: { browsingLevel, limit: 10, sort: 'Newest', period: 'AllTime' } as never,
    user: opts.user as SessionUser | undefined,
    heldViewer: opts.heldViewer,
    metricPrivacyEnabled: false,
  });
  return items.find((m) => m.id === MODEL)?.images.map((i) => i.id) ?? [];
}

beforeEach(() => {
  resetModelRow();
  redisMock.redis.get.mockResolvedValue(null);
  vi.mocked(getCoverImages).mockResolvedValue(new Map());
});

describe('getModelsWithImagesAndModelVersions card images', () => {
  beforeEach(() => {
    vi.mocked(getImagesForModelVersionCache).mockResolvedValue({
      [VERSION]: {
        modelVersionId: VERSION,
        images: [image(1, 1), image(4, 4), image(8, 8), image(16, 16)],
      },
    } as never);
  });

  it('sends a signed-out level-1 viewer no image above that level', async () => {
    expect(await cardImages(1)).toEqual([1]);
  });

  it('still sends a level-31 viewer every level', async () => {
    expect(await cardImages(31, { user: { id: 99 } })).toEqual([1, 4, 8, 16]);
  });

  it('keeps an nsfw model up to the viewer highest level, as the client does', async () => {
    modelRow.nsfw = true;
    vi.mocked(getImagesForModelVersionCache).mockResolvedValue({
      [VERSION]: {
        modelVersionId: VERSION,
        images: [image(1, 1), image(2, 2), image(4, 4), image(8, 8)],
      },
    } as never);
    expect(await cardImages(1 | 4, { user: { id: 99 } })).toEqual([1, 2, 4]);
  });

  it('sends a caller that passes no browsing level only public images', async () => {
    expect(await cardImages(undefined as never)).toEqual([1]);
    expect(await cardImages(0)).toEqual([1]);
  });

  describe('a cover found outside the shown images', () => {
    it('is sent when within the viewer level', async () => {
      vi.mocked(getCoverImages).mockResolvedValue(new Map([[MODEL, image(97, 1)]]) as never);
      expect(await cardImages(1)).toEqual([97, 1]);
    });

    it('is dropped above the viewer level, and with no level given', async () => {
      vi.mocked(getCoverImages).mockResolvedValue(new Map([[MODEL, image(99, 8)]]) as never);
      expect(await cardImages(1)).toEqual([1]);
      expect(await cardImages(undefined as never)).toEqual([1]);
    });

    it('is dropped when flagged and the viewer settings hide it', async () => {
      vi.mocked(getCoverImages).mockResolvedValue(
        new Map([[MODEL, image(98, 1, { poi: true })]]) as never
      );
      expect(await cardImages(1, { user: { id: 99 }, disablePoi: true })).toEqual([1]);
    });
  });

  describe('poi and minor flags', () => {
    beforeEach(() => {
      vi.mocked(getImagesForModelVersionCache).mockResolvedValue({
        [VERSION]: {
          modelVersionId: VERSION,
          images: [image(1, 1), image(2, 1, { poi: true }), image(3, 1, { minor: true })],
        },
      } as never);
    });

    it('drops flagged entries when the viewer settings hide them', async () => {
      expect(await cardImages(1, { disablePoi: true, disableMinor: true })).toEqual([1]);
    });

    it('keeps them when the settings do not hide them', async () => {
      expect(await cardImages(1)).toEqual([1, 2, 3]);
    });

    it('keeps them for their owner', async () => {
      expect(
        await cardImages(1, { user: { id: OWNER }, disablePoi: true, disableMinor: true })
      ).toEqual([1, 2, 3]);
    });
  });

  describe('a minor or SFW-only model', () => {
    // Its cached gallery settings: held, at PG|PG13.
    const holdAt = (level: number) =>
      redisMock.redis.get.mockResolvedValue(JSON.stringify({ sfwHeld: true, level }) as never);

    it('serves a level-31 viewer only the images within its hold', async () => {
      modelRow.sfwOnly = true;
      holdAt(1 | 2);
      expect(await cardImages(31, { user: { id: 99 } })).toEqual([1]);
    });

    it('serves its owner the whole showcase', async () => {
      modelRow.minor = true;
      holdAt(1 | 2);
      expect(await cardImages(31, { user: { id: OWNER }, heldViewer: true })).toEqual([
        1, 4, 8, 16,
      ]);
    });

    it('serves a moderator the whole showcase', async () => {
      modelRow.minor = true;
      holdAt(1 | 2);
      expect(
        await cardImages(31, { user: { id: 99, isModerator: true }, heldViewer: true })
      ).toEqual([1, 4, 8, 16]);
    });

    it('holds it for an owner or moderator on a limited credential', async () => {
      modelRow.minor = true;
      holdAt(1 | 2);
      expect(await cardImages(31, { user: { id: OWNER } })).toEqual([1]);
      expect(await cardImages(31, { user: { id: 99, isModerator: true } })).toEqual([1]);
    });

    it('holds it for any other viewer on a full credential', async () => {
      modelRow.minor = true;
      holdAt(1 | 2);
      expect(await cardImages(31, { user: { id: 99 }, heldViewer: true })).toEqual([1]);
    });

    it('serves a moderator a cover found outside the shown images', async () => {
      modelRow.sfwOnly = true;
      holdAt(1 | 2);
      vi.mocked(getCoverImages).mockResolvedValue(new Map([[MODEL, image(99, 8)]]) as never);
      expect(
        await cardImages(31, { user: { id: 5, isModerator: true }, heldViewer: true })
      ).toEqual([99, 1, 4, 8, 16]);
    });

    it('holds a cover found outside the shown images', async () => {
      modelRow.sfwOnly = true;
      holdAt(1 | 2);
      vi.mocked(getCoverImages).mockResolvedValue(new Map([[MODEL, image(99, 8)]]) as never);
      expect(await cardImages(31, { user: { id: 99 } })).toEqual([1]);
    });

    it('keeps that cover for the owner', async () => {
      modelRow.sfwOnly = true;
      holdAt(1 | 2);
      vi.mocked(getCoverImages).mockResolvedValue(new Map([[MODEL, image(99, 8)]]) as never);
      expect(await cardImages(31, { user: { id: OWNER }, heldViewer: true })).toEqual([
        99, 1, 4, 8, 16,
      ]);
    });
  });

  // `pending` reads the showcase uncached, with the viewer's hold view: the owner's own held images
  // and a moderator's every-but-csam view need a session or full key (`heldViewer`).
  describe('a pending read', () => {
    const holdView = async (user: Partial<SessionUser>, heldViewer?: boolean) => {
      vi.mocked(getImagesForModelVersion).mockResolvedValue([]);
      await getModelsWithImagesAndModelVersions({
        input: {
          browsingLevel: 31,
          limit: 10,
          sort: 'Newest',
          period: 'AllTime',
          pending: true,
        } as never,
        user: user as SessionUser,
        heldViewer,
        metricPrivacyEnabled: false,
      });
      const [args] = vi.mocked(getImagesForModelVersion).mock.calls.at(-1)!;
      return { ownerSeesHeld: args.ownerSeesHeld, asModerator: args.asModerator };
    };

    it("gives a moderator on a session or full key the moderator's hold view", async () => {
      expect(await holdView({ id: 99, isModerator: true }, true)).toEqual({
        ownerSeesHeld: true,
        asModerator: true,
      });
    });

    it('gives a moderator on a limited credential neither', async () => {
      expect(await holdView({ id: 99, isModerator: true })).toEqual({
        ownerSeesHeld: false,
        asModerator: false,
      });
    });

    it("gives a non-moderator on a session the owner's view only", async () => {
      expect(await holdView({ id: OWNER }, true)).toEqual({
        ownerSeesHeld: true,
        asModerator: false,
      });
    });
  });
});

const OLDER = 199;
const OLDEST = 198;
const PG = 1;
const PG13 = 2;

const version = (id: number, overrides: Record<string, unknown> = {}) => ({
  id,
  status: 'Published',
  availability: 'Public',
  nsfwLevel: 31,
  baseModel: 'SDXL 1.0',
  flags: 0,
  ...overrides,
});

const versionImage = (id: number, nsfwLevel: number, modelVersionId = VERSION) =>
  cardImage(id, { nsfwLevel, modelVersionId } as never);

function withVersions(versions: ReturnType<typeof version>[]) {
  vi.mocked(dataForModelsCache.fetch).mockResolvedValue({
    [MODEL]: { versions, tags: [], hashes: [] },
  } as never);
}

function withImages(byVersion: Record<number, ReturnType<typeof versionImage>[]>) {
  vi.mocked(getImagesForModelVersionCache).mockImplementation(
    async (ids) =>
      Object.fromEntries(
        ids
          .filter((id) => byVersion[id])
          .map((id) => [id, { modelVersionId: id, images: byVersion[id] }])
      ) as never
  );
}

async function fallbackCardImages(
  opts: { fallback?: boolean; user?: Partial<SessionUser>; input?: Record<string, unknown> } = {}
) {
  const { items } = await getModelsWithImagesAndModelVersions({
    input: {
      browsingLevel: 31,
      limit: 10,
      sort: 'Newest',
      period: 'AllTime',
      ...opts.input,
    } as never,
    user: opts.user as SessionUser | undefined,
    metricPrivacyEnabled: false,
    otherVersionImagesLevel: opts.fallback === false ? undefined : PG,
  });
  return items.find((m) => m.id === MODEL)?.images.map((i) => i.id);
}

describe('getModelsWithImagesAndModelVersions otherVersionImagesLevel', () => {
  beforeEach(() => {
    vi.mocked(enforceBlockedBrowsingTagsForModels).mockResolvedValue({ emptyResult: false });
    vi.mocked(getImagesForModelVersionCache).mockClear();
    withVersions([version(VERSION), version(OLDER), version(OLDEST)]);
  });

  it('adds the PG images of older versions, newest first, when the shown one has none', async () => {
    withImages({
      [VERSION]: [versionImage(1, PG13)],
      [OLDER]: [versionImage(2, PG13, OLDER), versionImage(3, PG, OLDER)],
      [OLDEST]: [versionImage(4, PG, OLDEST)],
    });
    expect(await fallbackCardImages()).toEqual([1, 3, 4]);
  });

  it('keeps a model with no image at all on its shown version', async () => {
    withImages({ [OLDER]: [versionImage(3, PG, OLDER)] });
    expect(await fallbackCardImages()).toEqual([3]);
  });

  it('reads no other version when the shown one has a PG image', async () => {
    withImages({ [VERSION]: [versionImage(1, PG)], [OLDER]: [versionImage(3, PG, OLDER)] });
    expect(await fallbackCardImages()).toEqual([1]);
    expect(getImagesForModelVersionCache).toHaveBeenCalledTimes(1);
  });

  it('changes nothing without the option', async () => {
    withImages({ [VERSION]: [versionImage(1, PG13)], [OLDER]: [versionImage(3, PG, OLDER)] });
    expect(await fallbackCardImages({ fallback: false })).toEqual([1]);
  });

  it('skips versions that are not published or not public', async () => {
    withVersions([
      version(VERSION),
      version(OLDER, { status: 'Draft' }),
      version(OLDEST, { availability: 'Private' }),
    ]);
    withImages({
      [VERSION]: [versionImage(1, PG13)],
      [OLDER]: [versionImage(3, PG, OLDER)],
      [OLDEST]: [versionImage(4, PG, OLDEST)],
    });
    expect(await fallbackCardImages()).toEqual([1]);
  });

  it('holds the older images of a minor model like the shown ones', async () => {
    modelRow.minor = true;
    redisMock.redis.get.mockResolvedValue(JSON.stringify({ sfwHeld: true, level: PG13 }) as never);
    withImages({ [VERSION]: [versionImage(1, PG13)], [OLDER]: [versionImage(3, PG, OLDER)] });
    expect(await fallbackCardImages({ user: { id: 99 } })).toEqual([1]);
  });

  it('skips a mature version on a base model restricted for models', async () => {
    const [restricted] = matureRestrictedBaseModels('models');
    withVersions([
      version(VERSION),
      version(OLDER, { baseModel: restricted }),
      version(OLDEST, { baseModel: restricted, nsfwLevel: PG }),
    ]);
    withImages({
      [VERSION]: [versionImage(1, PG13)],
      [OLDER]: [versionImage(3, PG, OLDER)],
      [OLDEST]: [versionImage(4, PG, OLDEST)],
    });
    expect(await fallbackCardImages()).toEqual([1, 4]);
  });

  it('reads no more than the five newest other versions', async () => {
    const ids = [199, 198, 197, 196, 195, 194];
    withVersions([version(VERSION), ...ids.map((id) => version(id))]);
    withImages({
      [VERSION]: [versionImage(1, PG13)],
      ...Object.fromEntries(ids.map((id) => [id, [versionImage(id * 10, PG, id)]])),
    });
    expect(await fallbackCardImages()).toEqual([1, 1990, 1980, 1970, 1960, 1950]);
  });

  it('adds nothing to a taken-down model', async () => {
    // A second, shown model, so the image read runs at all.
    const [row] = feedModelRows();
    extraFeedRows.push({ ...row, id: MODEL + 1, mode: null });
    vi.mocked(dataForModelsCache.fetch).mockResolvedValue({
      [MODEL]: { versions: [version(VERSION), version(OLDER)], tags: [], hashes: [] },
      [MODEL + 1]: { versions: [version(300)], tags: [], hashes: [] },
    } as never);
    modelRow.mode = 'TakenDown';
    withImages({ [OLDER]: [versionImage(3, PG, OLDER)], [300]: [versionImage(30, PG, 300)] });
    expect(await fallbackCardImages({ user: { id: 99 } })).toBeUndefined();
  });

  it('looks past an unrated image on the shown version', async () => {
    withImages({ [VERSION]: [versionImage(1, 0)], [OLDER]: [versionImage(3, PG, OLDER)] });
    expect(await fallbackCardImages()).toEqual([3]);
  });

  it.each([{ hidePaid: true }, { baseModels: ['SDXL 1.0'] }])(
    'keeps to the shown version under %o, as the cover does',
    async (input) => {
      withImages({ [VERSION]: [versionImage(1, PG13)], [OLDER]: [versionImage(3, PG, OLDER)] });
      expect(await fallbackCardImages({ input })).toEqual([1]);
    }
  );
});
