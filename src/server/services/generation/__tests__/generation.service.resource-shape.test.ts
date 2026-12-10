import { NEUTRAL_MODEL_NAME } from '~/shared/utils/model-sfw-face';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import '~/__tests__/mocks/redis.mock';
import '~/__tests__/mocks/logging.mock';
import type * as ResourceDataRedis from '~/server/redis/resource-data.redis';

/**
 * The resource data shape: what `getResourceData` makes of a version row's columns and its
 * settings JSON. The graph, the cards and the public projection all read this shape, and every
 * other test of them hand-builds it, so this is the one place a wrong mapping shows.
 */
const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));
vi.mock('~/server/redis/resource-data.redis', async (importOriginal) => ({
  ...(await importOriginal<typeof ResourceDataRedis>()),
  resourceDataCache: { fetch: fetchMock, bust: vi.fn() },
}));
vi.mock('~/server/prom/client', () => ({
  cacheHitCounter: { inc: vi.fn() },
  cacheMissCounter: { inc: vi.fn() },
  cacheRevalidateCounter: { inc: vi.fn() },
  cacheFailOpenDegradedCounter: { inc: vi.fn() },
  cacheFailOpenOriginFetchCounter: { inc: vi.fn() },
}));
vi.mock('~/server/clickhouse/client', () => ({ clickhouse: {} }));
vi.mock('~/server/search-index', () => ({ modelsSearchIndex: {} }));
vi.mock('~/server/services/common.service', () => ({ hasEntityAccess: vi.fn() }));
vi.mock('~/server/db/db-lag-helpers', () => ({
  getDbWithoutLag: vi.fn(),
  getDbWithoutLagBatch: vi.fn(async () => ({
    modelVersion: { findMany: vi.fn(async () => []) },
  })),
}));
vi.mock('~/server/services/model.service', () => ({ getFeaturedModels: vi.fn(async () => []) }));
vi.mock('~/server/services/model-file.service', () => ({
  getFilesForModelVersionCache: vi.fn(async () => ({})),
}));
vi.mock('~/server/services/model-version.service', () => ({
  getLinkedVaeIds: vi.fn(),
  bustMvCache: vi.fn(),
}));
vi.mock('~/server/services/image.service', () => ({
  imagesForModelVersionsCache: { fetch: vi.fn(async () => ({})) },
}));
vi.mock('~/server/services/generation/paid-access-gating', () => ({
  applyPaidAccessGating: vi.fn(async () => undefined),
}));
vi.mock('~/server/services/generation/version-generation-state.service', () => ({
  getVisibleSystemWildcardSetIdsByVersionId: vi.fn(async () => new Map()),
}));
vi.mock('~/server/flipt/client', () => ({
  FLIPT_FEATURE_FLAGS: { GENERATION_TESTING: 'generation-testing' },
  isFlipt: vi.fn(async () => false),
}));
vi.mock('~/server/utils/otel-helpers', () => ({
  withSpan: (_name: string, fn: () => unknown) => fn(),
}));

import { getLinkedVaeIds } from '~/server/services/model-version.service';
import {
  getGenerationData,
  getResourceData,
  swapGenerationAliases,
  weightImageResources,
} from '~/server/services/generation/generation.service';

const VERSION_ID = 5151;

const dbRow = (over: Record<string, unknown> = {}) => ({
  id: VERSION_ID,
  name: 'v1',
  trainedWords: [],
  clipSkip: null,
  vaeId: null,
  baseModel: 'MOSS Image',
  settings: null,
  availability: 'Public',
  aliasId: null,
  covered: true,
  coveredNext: true,
  status: 'Published',
  flags: 0,
  generatorLoaded: true,
  hasAccess: true,
  model: { id: 99, name: 'A Model', type: 'LORA', nsfw: false, poi: false, userId: 777 },
  ...over,
});

beforeEach(() => {
  fetchMock.mockReset();
});

const fetchOne = async (row: ReturnType<typeof dbRow>) => {
  fetchMock.mockResolvedValue([row]);
  const [resource] = await getResourceData([VERSION_ID], { user: {} });
  return resource;
};

describe('getResourceData: the resource data shape', () => {
  it('lifts the columns and the settings JSON into settings, the sampling mode and the bands', async () => {
    const band = {
      steps: { min: 4, max: 8, default: 8 },
      cfgScale: { min: 1, max: 1, default: 1 },
    };
    const resource = await fetchOne(
      dbRow({
        clipSkip: 2,
        settings: {
          minStrength: 0.2,
          maxStrength: 1.4,
          strength: 0.9,
          turbo: band,
        },
      })
    );
    expect(resource.settings).toEqual({
      strength: { min: 0.2, max: 1.4, default: 0.9 },
      clipSkip: 2,
    });
    expect(resource.samplingMode).toBe('turbo');
    expect(resource.recommendedSettings).toEqual(band);
    // The data carries no weight; a value takes one from `settings.strength.default`.
    for (const gone of ['strength', 'minStrength', 'maxStrength', 'clipSkip', 'vaeId']) {
      expect(resource).not.toHaveProperty(gone);
    }
  });

  it("carries a sampling mode LoRA's mode, with its own band or none", async () => {
    const steps = { min: 4, max: 8, default: 6 };
    const withBand = await fetchOne(
      dbRow({ settings: { samplingMode: 'turbo', sampling: { steps } } })
    );
    expect(withBand.samplingMode).toBe('turbo');
    expect(withBand.recommendedSettings).toEqual({ steps });
    const withoutBand = await fetchOne(dbRow({ settings: { samplingMode: 'turbo' } }));
    expect(withoutBand.samplingMode).toBe('turbo');
    expect(withoutBand.recommendedSettings).toBeUndefined();
    const lightning = await fetchOne(dbRow({ settings: { samplingMode: 'lightning' } }));
    expect(lightning.samplingMode).toBe('lightning');
    // A previous-release client reads a turbo LoRA from `turbo: true` alone.
    expect(withBand.turbo).toBe(true);
    expect(lightning).not.toHaveProperty('turbo');
  });

  // Backfilled versions store `accelerator`; versions saved before either key hold a turbo block.
  it.each([
    ['an accelerator key', { accelerator: 'turbo' }],
    ['a turbo block alone', { turbo: { steps: { min: 4, max: 8, default: 6 } } }],
  ])('reads a turbo LoRA from %s', async (_, settings) => {
    const resource = await fetchOne(dbRow({ settings }));
    expect(resource.samplingMode).toBe('turbo');
    expect(resource.turbo).toBe(true);
  });

  // The previous release starts a checkpoint's Turbo toggle on its stored LoRA.
  it("serves a checkpoint's stored Turbo LoRA", async () => {
    const resource = await fetchOne(
      dbRow({ settings: { generation: { turboLora: { id: 7, strength: 0.8 } } } })
    );
    expect(resource.settings).toMatchObject({ turboLora: { id: 7, strength: 0.8 } });
  });

  // Every turbo save keeps a block for the previous release; switched off, the key decides.
  it('does not flag a LoRA whose sampling mode was switched off beside a turbo block', async () => {
    const band = {
      steps: { min: 4, max: 8, default: 6 },
      cfgScale: { min: 1, max: 2, default: 1 },
    };
    const resource = await fetchOne(dbRow({ settings: { samplingMode: null, turbo: band } }));
    expect(resource).not.toHaveProperty('samplingMode');
    expect(resource).not.toHaveProperty('recommendedSettings');
  });

  it('a version with no settings gets the default range and no flag, band or companions', async () => {
    const resource = await fetchOne(dbRow());
    expect(resource.settings).toEqual({ strength: { min: -1, max: 2, default: 1 } });
    expect(resource).not.toHaveProperty('samplingMode');
    expect(resource).not.toHaveProperty('recommendedSettings');
  });

  // The client gets the disclosure booleans, never the raw bitfield (it carries moderator bits too).
  it.each([
    [0, false, false],
    [32 | 8, true, false],
    [32 | 64 | 2, true, true],
  ])(
    'flags %s reach the client as partnerService %s, partnerTrains %s',
    async (flags, partnerService, partnerTrains) => {
      const resource = await fetchOne(dbRow({ flags }));
      expect(resource).not.toHaveProperty('flags');
      expect(resource).toMatchObject({ partnerService, partnerTrains });
    }
  );
});

// The call site, not the helper, is what can drop the image's strength.
describe('weightImageResources', () => {
  it("takes the image's recorded weight and falls back to the version default", async () => {
    const recorded = { ...(await fetchOne(dbRow({ settings: { strength: 0.9 } }))), id: 1 };
    const unrecorded = { ...(await fetchOne(dbRow({ settings: { strength: 0.6 } }))), id: 2 };
    const weighted = weightImageResources(
      [recorded, unrecorded],
      [{ modelVersionId: 1, strength: 0.4 }]
    );
    expect(weighted.map((r) => r.strength)).toEqual([0.4, 0.6]);
  });
});

// A cover resource redirects to its alias target; the image's weight must ride across.
describe('swapGenerationAliases', () => {
  it("carries the image's weight onto the alias target", async () => {
    const cover = { ...(await fetchOne(dbRow({ settings: { strength: 0.9 } }))), aliasId: 2 };
    const target = dbRow({ id: 2, settings: { strength: 0.9 } });
    fetchMock.mockResolvedValue([target]);
    const [swapped] = await swapGenerationAliases([{ ...cover, strength: 0.4, air: 'urn:air:x' }], {
      user: {},
    });
    expect(swapped).toMatchObject({ id: 2, strength: 0.4 });
  });
});

describe('getResourceData: the names the model page serves', () => {
  const PG = 1;
  const ALL = 1 | 2 | 4 | 8 | 16;
  const face = {
    id: 99,
    name: 'Red title',
    type: 'LORA',
    nsfw: true,
    nsfwLevel: 28,
    sfwName: null,
    sfwCoverImageId: null,
    meta: null,
  };
  const row = () =>
    dbRow({
      name: 'Red version',
      trainedWords: ['red trigger'],
      model: { ...dbRow().model, name: 'Red title', nsfw: true },
    });

  beforeEach(() => {
    dbMock.dbRead.model.findMany.mockResolvedValue([face] as never);
    // Display order, newest first: this version is the second of three listed.
    dbMock.dbRead.modelVersion.findMany.mockResolvedValue([
      { id: VERSION_ID + 1, modelId: 99 },
      { id: VERSION_ID, modelId: 99 },
      { id: VERSION_ID - 1, modelId: 99 },
    ] as never);
    fetchMock.mockResolvedValue([row()]);
  });

  it('civitai.com names a mature model not listed there, and its version, neutrally', async () => {
    const [resource] = await getResourceData([VERSION_ID], { browsingLevel: PG, site: 'com' });
    expect(resource).toMatchObject({
      name: 'V2',
      trainedWords: [],
      model: { name: NEUTRAL_MODEL_NAME },
    });
  });

  it('civitai.com shows a model whose .com face lists it there by its .com title', async () => {
    dbMock.dbRead.model.findMany.mockResolvedValue([
      { ...face, nsfwLevel: 29, sfwName: 'Com title', sfwCoverImageId: 5 },
    ] as never);
    const [resource] = await getResourceData([VERSION_ID], { browsingLevel: PG, site: 'com' });
    expect(resource).toMatchObject({
      name: 'Red version',
      trainedWords: ['red trigger'],
      model: { name: 'Com title' },
    });
  });

  it('control: civitai.red with mature levels on keeps the stored names', async () => {
    const [resource] = await getResourceData([VERSION_ID], { browsingLevel: ALL, site: 'red' });
    expect(resource).toMatchObject({
      name: 'Red version',
      trainedWords: ['red trigger'],
      model: { name: 'Red title' },
    });
  });

  it('a read with no host (the submit paths) keeps the stored names and drops the .com title', async () => {
    fetchMock.mockResolvedValue([
      dbRow({ name: 'Red version', model: { ...row().model, sfwName: 'Com title' } }),
    ]);
    const [resource] = await getResourceData([VERSION_ID], { user: {} });
    expect(resource).toMatchObject({ name: 'Red version', model: { name: 'Red title' } });
    expect(resource.model).not.toHaveProperty('sfwName');
  });
});

describe('getGenerationData: a linked VAE is named as the model page serves it', () => {
  const CKPT_ID = 6000;
  const mature = {
    id: 99,
    name: 'Red title',
    type: 'VAE',
    nsfw: true,
    nsfwLevel: 28,
    sfwName: null,
    sfwCoverImageId: null,
    meta: null,
  };
  const read = async (model: typeof mature) => {
    vi.mocked(getLinkedVaeIds).mockResolvedValue(new Map([[CKPT_ID, VERSION_ID]]));
    fetchMock.mockImplementation(async (ids: number[]) =>
      ids.map((id) =>
        id === CKPT_ID
          ? dbRow({ id, model: { ...dbRow().model, id: 98, name: 'Ckpt', type: 'Checkpoint' } })
          : dbRow({
              name: 'Red version',
              model: { ...dbRow().model, name: 'Red title', type: 'VAE' },
            })
      )
    );
    dbMock.dbRead.model.findMany.mockImplementation((async ({ where }: never) =>
      (where as { id: { in: number[] } }).id.in.includes(99) ? [model] : []) as never);
    // The alias read, then the listed versions of model 99.
    dbMock.dbRead.modelVersion.findMany.mockImplementation((async ({ select }: never) =>
      'meta' in (select as object) ? [] : [{ id: VERSION_ID, modelId: 99 }]) as never);
    const data = await getGenerationData({
      query: { type: 'modelVersion', id: CKPT_ID, generation: false } as never,
      browsingLevel: 1,
      site: 'com',
      mediaViewer: {} as never,
    });
    return data.resources.find((r) => r.id === VERSION_ID);
  };

  it('civitai.com names a mature VAE not listed there neutrally', async () => {
    const vae = await read(mature);
    expect(vae).toMatchObject({ name: 'V1', model: { name: NEUTRAL_MODEL_NAME } });
  });

  it('control: a VAE that is not mature keeps its stored names', async () => {
    expect(await read({ ...mature, nsfw: false })).toMatchObject({
      name: 'Red version',
      model: { name: 'Red title' },
    });
  });
});
