import { describe, it, expect, vi, beforeEach } from 'vitest';
import type * as HotReads6 from '@civitai/db-queries/hot-reads-6';
import { childBrowsingTagIds, peopleBrowsingTagIds } from '@civitai/shared';
import { NsfwLevel } from '~/server/common/enums';
import { DEFAULT_BROWSING_SETTINGS_ADDONS } from '~/shared/constants/browsing-settings-addons';
import { dbMock } from '~/__tests__/mocks/db.mock';

/**
 * GET /api/v1/model-versions/[id], GET by-hash/[hash] and POST by-hash serve a version's showcase
 * at the request's level, with the browsing-settings exclusions (tags, poi, minor) resolved at that
 * level, and keep out of the shared cache any body a caller in another region could see differently.
 * The exclusions are the real `getShowcaseImageFilter` over the default browsing-settings addons.
 */

const mockGetImages = vi.hoisted(() => vi.fn());
const curated = vi.hoisted(() => ({ value: false }));
const addons = vi.hoisted(() => ({ current: undefined as unknown }));

vi.mock('~/server/services/system-cache', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getBlockedBrowsingTags: async () => [],
  getBrowsingSettingAddons: async () => addons.current ?? DEFAULT_BROWSING_SETTINGS_ADDONS,
}));
vi.mock('@civitai/db-queries/hot-reads-6', async (importOriginal) => ({
  ...(await importOriginal<typeof HotReads6>()),
  getModelVersionPrivacyRow: vi.fn(async () => undefined),
}));
vi.mock('~/server/services/model.service', () => ({
  getVaeFiles: async () => [],
  holdShowcaseImages: async (byVersion: unknown) => byVersion,
}));
vi.mock('~/server/services/image.service', () => ({
  getImagesForModelVersion: mockGetImages,
}));
vi.mock('~/server/services/paid-access.service', () => ({
  getPaidAccess: async () => ({}),
  getPublicPaidAccessForModelVersions: async () => ({}),
  toPublicPaidAccessDto: () => null,
  bustModelSaleCache: vi.fn(),
}));
vi.mock('~/server/services/creator-program.service', () => ({
  hasValidCreatorMembershipCached: async () => false,
}));
vi.mock('~/server/services/file.service', () => ({
  getDownloadFilename: ({ file }: any) => `${file.id}.safetensors`,
}));
vi.mock('~/client-utils/edge-url', () => ({ getEdgeUrl: (url: string) => url }));
vi.mock('~/server/services/training-data-restricted.service', () => ({
  trainingDataListing: async () => () => true,
}));
vi.mock('~/server/utils/endpoint-helpers', () => ({
  MixedAuthEndpoint: (handler: any) => handler,
  PublicEndpoint: (handler: any) => handler,
}));
const region = vi.hoisted(() => ({ restricted: false }));
vi.mock('~/server/utils/region-blocking', () => ({
  getRegion: () => 'XX',
  isRegionRestricted: () => region.restricted,
}));

const VERSION = 4242;
const CHILD_TAG = childBrowsingTagIds[0];
const PEOPLE_TAG = peopleBrowsingTagIds[0];

type Fixture = { id: number; nsfwLevel: number; tags?: number[]; poi?: boolean; minor?: boolean };
const image = ({ id, nsfwLevel, tags = [], poi = false, minor = false }: Fixture) => ({
  id,
  nsfwLevel,
  tags,
  poi,
  minor,
  url: `u${id}`,
  userId: 7,
  name: null,
  modelVersionId: VERSION,
  type: 'image',
  width: 1,
  height: 1,
  hash: null,
  meta: null,
});

const UNTAGGED_PG = image({ id: 1, nsfwLevel: NsfwLevel.PG });
const CHILD_R = image({ id: 2, nsfwLevel: NsfwLevel.R, tags: [CHILD_TAG] });
const POI_R = image({ id: 3, nsfwLevel: NsfwLevel.R, poi: true });
const MINOR_R = image({ id: 4, nsfwLevel: NsfwLevel.R, minor: true });
const PEOPLE_PG = image({ id: 5, nsfwLevel: NsfwLevel.PG, tags: [PEOPLE_TAG] });
const UNTAGGED_R = image({ id: 6, nsfwLevel: NsfwLevel.R });
const UNTAGGED_PG13 = image({ id: 7, nsfwLevel: NsfwLevel.PG13 });
const CHILD_PG = image({ id: 8, nsfwLevel: NsfwLevel.PG, tags: [CHILD_TAG] });
const MINOR_PG = image({ id: 10, nsfwLevel: NsfwLevel.PG, minor: true });
const MINOR_PG13 = image({ id: 11, nsfwLevel: NsfwLevel.PG13, minor: true });
const POI_PG = image({ id: 12, nsfwLevel: NsfwLevel.PG, poi: true });
const MINOR_X = image({ id: 13, nsfwLevel: NsfwLevel.X, minor: true });
const MINOR_PG_R = image({ id: 14, nsfwLevel: NsfwLevel.PG | NsfwLevel.R, minor: true });
const matureLevels = [NsfwLevel.R, NsfwLevel.X, NsfwLevel.XXX];
// No entry in the tag read, as the tag cache answers for an image with no tags.
const NO_TAG_ROWS_PG = {
  ...image({ id: 9, nsfwLevel: NsfwLevel.PG }),
  tags: undefined as unknown as number[],
};

let showcase: ReturnType<typeof image>[] = [];

/** As the SQL does: the requested levels, no excluded tag, poi or minor, the limit, and tags only when asked for. */
function fakeGetImages({
  browsingLevel,
  excludedTagIds = [],
  excludePoi = false,
  excludeMinor = false,
  imagesPerVersion = 1,
  include = [],
}: {
  browsingLevel?: number;
  excludedTagIds?: number[];
  excludePoi?: boolean;
  excludeMinor?: boolean;
  imagesPerVersion?: number;
  include?: string[];
}) {
  return showcase
    .filter((i) => !browsingLevel || (i.nsfwLevel & browsingLevel) !== 0)
    .filter((i) => !(i.tags ?? []).some((t) => excludedTagIds.includes(t)))
    .filter((i) => !(excludePoi && i.poi) && !(excludeMinor && i.minor))
    .slice(0, imagesPerVersion)
    .map(({ tags, ...i }) => (include.includes('tags') ? { ...i, tags } : i));
}

function modelVersion(nsfwLevel: number, sfwName: string | null = null) {
  return {
    id: VERSION,
    modelId: 77,
    name: 'v1',
    baseModel: 'SD 1.5',
    status: 'Published',
    availability: 'Public',
    nsfwLevel,
    licensingFee: null,
    files: [
      {
        id: 21,
        type: 'Model',
        visibility: 'Public',
        sizeKB: 1,
        modelVersionId: VERSION,
        url: 's3://a',
        name: 'a.safetensors',
        hashes: [{ type: 'SHA256', hash: 'A'.repeat(64) }],
        metadata: { format: 'SafeTensor', size: 'pruned', fp: 'fp16' },
      },
    ],
    metrics: [],
    model: {
      name: 'M',
      sfwName,
      type: 'LORA',
      nsfw: false,
      poi: false,
      mode: null,
      availability: 'Public',
      userId: 7,
      minor: false,
      sfwOnly: false,
    },
  } as any;
}

function fakeRes() {
  return {
    headers: {} as Record<string, string>,
    statusCode: 0,
    body: undefined as any,
    setHeader(name: string, value: string) {
      this.headers[name] = value;
      return this;
    },
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(b: unknown) {
      this.body = b;
      return this;
    },
  };
}

type Route = 'id' | 'by-hash' | 'by-hash batch';

async function call(route: Route, host: string) {
  const res = fakeRes();
  const headers = { host };
  if (route === 'id') {
    const handler = (await import('~/pages/api/v1/model-versions/[id]')).default as any;
    await handler({ method: 'GET', query: { id: String(VERSION), nsfw: 'true' }, headers }, res);
    return { res, version: res.body };
  }
  if (route === 'by-hash') {
    const handler = (await import('~/pages/api/v1/model-versions/by-hash/[hash]')).default as any;
    await handler({ method: 'GET', query: { hash: 'a'.repeat(64), nsfw: 'true' }, headers }, res);
    return { res, version: res.body };
  }
  const handler = (await import('~/pages/api/v1/model-versions/by-hash')).default as any;
  await handler({ method: 'POST', query: {}, body: ['A'.repeat(64)], headers }, res);
  return { res, version: res.body?.[0] };
}

function serve(
  versionNsfwLevel: number,
  images: ReturnType<typeof image>[],
  sfwName: string | null = null,
  nsfw = false
) {
  showcase = images;
  const stored = modelVersion(versionNsfwLevel, sfwName);
  const version = { ...stored, model: { ...stored.model, nsfw } };
  // The version row, and the version showcase's rows: a hidden owner image when the test curates it.
  dbMock.dbRead.$queryRaw.mockImplementation((async (query: string[]) =>
    !query.join('').includes('FROM "ModelVersionShowcaseItem" s')
      ? [version]
      : curated.value
      ? [
          {
            modelVersionId: VERSION,
            imageId: 999,
            site: 'red',
            source: 'Owner',
            position: null,
            excluded: true,
          },
        ]
      : []) as never);
  dbMock.dbRead.modelFile.findFirst.mockResolvedValue({ modelVersion: version });
  dbMock.dbRead.modelFile.findMany.mockResolvedValue([{ modelVersion: version }]);
}

const servedIds = (version: any) => version.images.map((i: any) => Number(i.url.slice(1)));
const noStore = (res: ReturnType<typeof fakeRes>) =>
  res.headers['Cache-Control'] === 'private, no-store';

const MIXED = [UNTAGGED_PG, CHILD_R, POI_R, MINOR_R, PEOPLE_PG, UNTAGGED_R, NO_TAG_ROWS_PG];
const ROUTES: Route[] = ['id', 'by-hash', 'by-hash batch'];
const HOSTS = ['civitai.com', 'civitai.red'];

beforeEach(() => {
  vi.clearAllMocks();
  curated.value = false;
  region.restricted = false;
  addons.current = undefined;
  mockGetImages.mockImplementation(async (args: any) => fakeGetImages(args));
});

describe.each(ROUTES)('%s, anonymous', (route) => {
  describe.each(HOSTS)('on %s', (host) => {
    it('serves no child-tagged R+, poi, minor or people-tagged image; untagged ones stay', async () => {
      serve(NsfwLevel.PG | NsfwLevel.R, MIXED);
      const { res, version } = await call(route, host);
      expect(res.statusCode).toBe(200);
      expect(servedIds(version)).toEqual([UNTAGGED_PG.id, UNTAGGED_R.id, NO_TAG_ROWS_PG.id]);
      expect(version.images[0]).not.toHaveProperty('tags');
    });

    it('serves a region held to SFW only its SFW images', async () => {
      region.restricted = true;
      serve(NsfwLevel.PG | NsfwLevel.R, MIXED);
      const { version } = await call(route, host);
      expect(servedIds(version)).toEqual([UNTAGGED_PG.id, NO_TAG_ROWS_PG.id]);
    });

    it('resolves the exclusions at the SFW level for a region held to it', async () => {
      region.restricted = true;
      serve(NsfwLevel.PG, [UNTAGGED_PG, CHILD_PG]);
      const { version } = await call(route, host);
      expect(servedIds(version)).toEqual([UNTAGGED_PG.id, CHILD_PG.id]);
    });

    it('does not let poi images use up the ten-image showcase', async () => {
      const poi = Array.from({ length: 10 }, (_, i) =>
        image({ id: 200 + i, nsfwLevel: NsfwLevel.PG, poi: true })
      );
      serve(NsfwLevel.PG, [...poi, UNTAGGED_PG]);
      const { version } = await call(route, host);
      expect(servedIds(version)).toEqual([UNTAGGED_PG.id]);
    });

    it('does not let excluded images use up the ten-image showcase', async () => {
      const people = Array.from({ length: 10 }, (_, i) =>
        image({ id: 100 + i, nsfwLevel: NsfwLevel.PG, tags: [PEOPLE_TAG] })
      );
      serve(NsfwLevel.PG, [...people, UNTAGGED_PG, UNTAGGED_PG13]);
      const { version } = await call(route, host);
      expect(servedIds(version)).toEqual([UNTAGGED_PG.id, UNTAGGED_PG13.id]);
    });
  });

  describe('the shared cache', () => {
    it('keeps out an SFW version of a model with a civitai.com face, served the other face', async () => {
      serve(NsfwLevel.PG, [UNTAGGED_PG], 'Safe name');
      const { res, version } = await call(route, 'civitai.com');
      expect(version.model.name).toBe('M');
      expect(noStore(res)).toBe(true);
    });

    // Until the version's level is restamped after the model is marked mature.
    it('keeps out an SFW version of a mature model with no civitai.com face', async () => {
      region.restricted = false;
      serve(NsfwLevel.PG, [UNTAGGED_PG], null, true);
      const { res } = await call(route, 'civitai.com');
      expect(noStore(res)).toBe(true);
    });

    it.each([false, true])(
      'keeps out a version above SFW, for either region (restricted: %s)',
      async (restricted) => {
        region.restricted = restricted;
        serve(NsfwLevel.PG | NsfwLevel.R, [UNTAGGED_PG, UNTAGGED_R]);
        const { res } = await call(route, 'civitai.com');
        expect(noStore(res)).toBe(true);
      }
    );

    it.each([false, true])(
      'keeps out an SFW version whose exclusions differ by level (restricted: %s)',
      async (restricted) => {
        region.restricted = restricted;
        serve(NsfwLevel.PG, [UNTAGGED_PG, CHILD_PG]);
        const { res } = await call(route, 'civitai.com');
        expect(noStore(res)).toBe(true);
      }
    );

    it.each([false, true])(
      'keeps an SFW version whose exclusions agree at both levels only for a region served every level (restricted: %s)',
      async (restricted) => {
        region.restricted = restricted;
        // The people-tagged image is excluded at every level, so it changes nothing by region.
        serve(NsfwLevel.PG | NsfwLevel.PG13, [UNTAGGED_PG, UNTAGGED_PG13, PEOPLE_PG]);
        const { res, version } = await call(route, 'civitai.com');
        expect(noStore(res)).toBe(restricted);
        expect(servedIds(version)).toEqual([UNTAGGED_PG.id, UNTAGGED_PG13.id]);
      }
    );

    it("keeps out a version with a curated showcase, whose featured images its level doesn't show", async () => {
      region.restricted = false;
      serve(NsfwLevel.PG, [UNTAGGED_PG]);
      curated.value = true;
      const { res } = await call(route, 'civitai.com');
      expect(noStore(res)).toBe(true);
    });

    it('keeps out a region held to SFW even when its version is stored as SFW', async () => {
      region.restricted = true;
      serve(NsfwLevel.PG, [UNTAGGED_PG, UNTAGGED_R]);
      const { res, version } = await call(route, 'civitai.com');
      expect(servedIds(version)).toEqual([UNTAGGED_PG.id]);
      expect(noStore(res)).toBe(true);
    });
  });
});

describe.each(ROUTES)('%s, minor-flagged images', (route) => {
  describe.each(HOSTS)('on %s', (host) => {
    it.each([false, true])(
      'serves its SFW minor images and drops the mature ones (restricted: %s)',
      async (restricted) => {
        region.restricted = restricted;
        serve(NsfwLevel.PG | NsfwLevel.PG13 | NsfwLevel.R | NsfwLevel.X, [
          MINOR_PG,
          MINOR_PG13,
          MINOR_R,
          MINOR_X,
          UNTAGGED_R,
        ]);
        const { res, version } = await call(route, host);
        expect(res.statusCode).toBe(200);
        expect(servedIds(version)).toEqual(
          restricted ? [MINOR_PG.id, MINOR_PG13.id] : [MINOR_PG.id, MINOR_PG13.id, UNTAGGED_R.id]
        );
      }
    );

    it('drops a minor image whose level has a mature bit beside an SFW one', async () => {
      serve(NsfwLevel.PG | NsfwLevel.R, [MINOR_PG_R, UNTAGGED_PG]);
      const { version } = await call(route, host);
      expect(servedIds(version)).toEqual([UNTAGGED_PG.id]);
    });

    it('still drops SFW poi, people-tagged and mature-only-tagged images beside them', async () => {
      serve(NsfwLevel.PG, [MINOR_PG, POI_PG, PEOPLE_PG, CHILD_PG, UNTAGGED_PG]);
      const { version } = await call(route, host);
      expect(servedIds(version)).toEqual([MINOR_PG.id, UNTAGGED_PG.id]);
    });

    it.each([
      ['every SFW level', { type: 'some', nsfwLevels: [NsfwLevel.PG, NsfwLevel.PG13] }],
      // Applies to a viewer browsing PG alone, not to one browsing PG and PG13 together.
      ['a PG-only viewer', { type: 'none', nsfwLevels: [NsfwLevel.PG13, ...matureLevels] }],
    ])('drops SFW minor images when the settings exclude minor for %s', async (_, rule) => {
      addons.current = [...DEFAULT_BROWSING_SETTINGS_ADDONS, { ...rule, disableMinor: true }];
      serve(NsfwLevel.PG, [MINOR_PG, UNTAGGED_PG]);
      const { version } = await call(route, host);
      expect(servedIds(version)).toEqual([UNTAGGED_PG.id]);
      // The response filter holds it back on its own, without the SQL exclusion.
      mockGetImages.mockImplementation(async (args: any) =>
        fakeGetImages({ ...args, excludeMinor: false })
      );
      const { version: unfilteredBySql } = await call(route, host);
      expect(servedIds(unfilteredBySql)).toEqual([UNTAGGED_PG.id]);
    });
  });

  describe('the shared cache', () => {
    it('keeps an SFW version whose SFW minor images are served at both levels', async () => {
      serve(NsfwLevel.PG, [MINOR_PG, UNTAGGED_PG]);
      const { res, version } = await call(route, 'civitai.com');
      expect(servedIds(version)).toEqual([MINOR_PG.id, UNTAGGED_PG.id]);
      expect(noStore(res)).toBe(false);
    });

    it('keeps out an SFW version whose other exclusions still differ by level', async () => {
      serve(NsfwLevel.PG, [MINOR_PG, CHILD_PG]);
      const { res } = await call(route, 'civitai.com');
      expect(noStore(res)).toBe(true);
    });

    it('keeps out a version stored as SFW with a mature minor image', async () => {
      serve(NsfwLevel.PG, [MINOR_PG, MINOR_R]);
      const { res, version } = await call(route, 'civitai.com');
      expect(servedIds(version)).toEqual([MINOR_PG.id]);
      expect(noStore(res)).toBe(true);
    });
  });
});

describe('id, a version the region is not served', () => {
  it.each([
    [true, true],
    [false, false],
  ])('404 kept out of the shared cache: restricted %s → %s', async (restricted, kept) => {
    region.restricted = restricted;
    dbMock.dbRead.$queryRaw.mockResolvedValue([]);
    const { res } = await call('id', 'civitai.com');
    expect(res.statusCode).toBe(404);
    expect(noStore(res)).toBe(kept);
  });
});

describe('by-hash batch, a version above the level a region is served', () => {
  it.each([
    [true, 0],
    [false, 1],
  ])('restricted %s: %s versions returned', async (restricted, count) => {
    region.restricted = restricted;
    serve(NsfwLevel.R, [UNTAGGED_R]);
    const { res } = await call('by-hash batch', 'civitai.com');
    expect(res.statusCode).toBe(200);
    expect(res.body).toHaveLength(count);
  });
});
