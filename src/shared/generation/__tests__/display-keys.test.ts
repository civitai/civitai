import { describe, expect, it, vi } from 'vitest';
import { getGenerationDisplayKeys } from '~/shared/generation/display-keys';
import { getGenerationDisplayKeys as getServerGenerationDisplayKeys } from '~/server/services/orchestrator/legacy-metadata-mapper';
import {
  needsClientDisplayKeys,
  toDisplayResources,
} from '~/components/Image/DetailV2/useClientDisplayKeys';

/**
 * The client computes on-site display keys itself when `image.getGenerationData` omits them. It
 * must reach exactly the keys the server reaches, from what the response carries: `meta` as served
 * and `resources` with strength divided by 100 (LoRA-like types only, else undefined).
 */

const BLOB = 'https://orchestration.civitai.com/v1/consumer/blobs/abc?sig=s&exp=1';

/** `image.getGenerationData` resources as the server's resource cache holds them (raw strength). */
type CachedResource = {
  modelVersionId: number;
  baseModel: string | null;
  modelType: string;
  strength: number | null;
};

const STRENGTH_TYPES = ['TextualInversion', 'LORA', 'DoRA', 'LoCon'];

/** What image.service hands getGenerationDisplayKeys. */
const serverResources = (rs: CachedResource[]) =>
  rs.map((r) => ({
    id: r.modelVersionId,
    baseModel: r.baseModel,
    model: { type: r.modelType },
    strength: r.strength,
  }));

/** What the response carries for the same rows. */
const responseResources = (rs: CachedResource[]) =>
  rs.map((r) => ({
    modelVersionId: r.modelVersionId,
    baseModel: r.baseModel,
    modelType: r.modelType,
    strength: STRENGTH_TYPES.includes(r.modelType) && r.strength ? r.strength / 100 : undefined,
  }));

const SDXL: CachedResource[] = [
  { modelVersionId: 128078, baseModel: 'SDXL 1.0', modelType: 'Checkpoint', strength: 100 },
  { modelVersionId: 555, baseModel: 'SDXL 1.0', modelType: 'LORA', strength: 80 },
];

const cases: {
  name: string;
  meta: Record<string, unknown>;
  resources: CachedResource[];
  keys: string[] | null;
}[] = [
  {
    name: 'txt2img (SDXL, with a LoRA and A1111-style junk keys)',
    meta: {
      prompt: 'a cat',
      negativePrompt: 'bad',
      cfgScale: 7,
      steps: 30,
      sampler: 'Euler a',
      seed: 123,
      clipSkip: 2,
      width: 832,
      height: 1216,
      baseModel: 'SDXL',
      workflow: 'txt2img',
      quantity: 1,
      civitaiResources: [
        { type: 'checkpoint', modelVersionId: 128078 },
        { type: 'lora', weight: 0.8, modelVersionId: 555 },
      ],
      Size: '832x1216',
      'Created Date': '2025-01-01',
    },
    resources: SDXL,
    keys: ['workflow', 'baseModel', 'sampler', 'cfgScale', 'steps', 'clipSkip', 'seed', 'quantity'],
  },
  {
    name: 'txt2vid (Wan)',
    meta: {
      prompt: 'a dog runs',
      seed: 5,
      workflow: 'txt2vid',
      baseModel: 'WanVideo',
      ecosystem: 'WanVideo',
      duration: 5,
      aspectRatio: '16:9',
      resolution: '480p',
      engine: 'wan',
      process: 'txt2vid',
      civitaiResources: [{ modelVersionId: 999 }],
    },
    resources: [],
    keys: ['workflow', 'seed', 'resolution', 'aspectRatio', 'duration'],
  },
  {
    name: 'img2vid (Wan) with a source image',
    meta: {
      prompt: 'waves',
      seed: 5,
      workflow: 'img2vid',
      baseModel: 'WanVideo',
      ecosystem: 'WanVideo',
      duration: 5,
      resolution: '480p',
      images: [{ url: BLOB, width: 832, height: 480 }],
      civitaiResources: [{ modelVersionId: 999 }],
    },
    resources: [],
    keys: ['workflow', 'images', 'seed', 'resolution', 'duration'],
  },
  {
    name: 'img2img (SDXL) with a first-party source image',
    meta: {
      prompt: 'a cat',
      negativePrompt: 'bad',
      cfgScale: 7,
      steps: 30,
      sampler: 'Euler a',
      seed: 9,
      denoise: 0.6,
      width: 1024,
      height: 1024,
      baseModel: 'SDXL',
      workflow: 'img2img',
      sourceImage: { url: BLOB, width: 1024, height: 1024 },
      civitaiResources: [{ type: 'checkpoint', modelVersionId: 128078 }],
    },
    resources: SDXL,
    keys: ['workflow', 'baseModel', 'sampler', 'cfgScale', 'steps', 'seed', 'denoise'],
  },
  {
    name: 'img2img (SDXL) whose source image is on a foreign host (dropped: unresolvable)',
    meta: {
      prompt: 'a cat',
      cfgScale: 7,
      steps: 30,
      sampler: 'Euler a',
      seed: 9,
      denoise: 0.6,
      width: 1024,
      height: 1024,
      baseModel: 'SDXL',
      workflow: 'img2img',
      sourceImage: { url: 'https://evil.example/a.png', width: 1024, height: 1024 },
      civitaiResources: [{ type: 'checkpoint', modelVersionId: 128078 }],
    },
    resources: SDXL,
    keys: null,
  },
  {
    name: 'draft (SDXL txt2img:draft)',
    meta: {
      prompt: 'a cat',
      cfgScale: 1,
      steps: 8,
      sampler: 'LCM',
      seed: 9,
      width: 832,
      height: 1216,
      baseModel: 'SDXL',
      workflow: 'txt2img:draft',
      quantity: 4,
      civitaiResources: [{ type: 'checkpoint', modelVersionId: 128078 }],
    },
    resources: SDXL,
    keys: ['workflow', 'baseModel', 'sampler', 'cfgScale', 'steps', 'seed', 'quantity'],
  },
];

describe('getGenerationDisplayKeys (shared)', () => {
  it.each(cases)('$name: pinned keys', ({ meta, resources, keys }) => {
    expect(getGenerationDisplayKeys(meta, serverResources(resources))).toEqual(keys);
  });

  it.each(cases)('$name: the server path returns the same keys', ({ meta, resources, keys }) => {
    expect(getServerGenerationDisplayKeys(meta, serverResources(resources))).toEqual(keys);
  });

  it.each(cases)(
    '$name: the client, from the response, returns the same keys as the server',
    ({ meta, resources }) => {
      const server = getServerGenerationDisplayKeys(meta, serverResources(resources));
      const client = getGenerationDisplayKeys(
        meta,
        toDisplayResources(responseResources(resources))
      );
      expect(client).toEqual(server);
    }
  );

  it('reports a dropped foreign media host to the callback, and only that', () => {
    const onDroppedMediaHost = vi.fn();
    const foreign = cases.find((c) => c.keys === null)!;
    getGenerationDisplayKeys(foreign.meta, serverResources(foreign.resources), {
      onDroppedMediaHost,
    });
    expect(onDroppedMediaHost.mock.calls).toEqual([
      [{ key: 'sourceImage', url: 'https://evil.example/a.png' }],
    ]);

    const firstParty = cases.find((c) => c.name.startsWith('img2img (SDXL) with a first-party'))!;
    const quiet = vi.fn();
    getGenerationDisplayKeys(firstParty.meta, serverResources(firstParty.resources), {
      onDroppedMediaHost: quiet,
    });
    expect(quiet).not.toHaveBeenCalled();
  });

  /**
   * The one input the response cannot reproduce: a resource row with a NULL strength (a resource
   * added to the image by hand, or matched by hash; on-site `civitaiResources` rows default to
   * 100). The server passes null, which the graph's resource schema rejects, so it returns null
   * (show all keys). The response serves that strength as undefined, which the schema accepts.
   */
  it('known difference: a NULL-strength resource fails the server parse but not the client', () => {
    const [txt2img] = cases;
    const withNull: CachedResource[] = [
      SDXL[0],
      { modelVersionId: 777, baseModel: 'SDXL 1.0', modelType: 'LORA', strength: null },
    ];
    expect(getServerGenerationDisplayKeys(txt2img.meta, serverResources(withNull))).toBeNull();
    expect(
      getGenerationDisplayKeys(txt2img.meta, toDisplayResources(responseResources(withNull)))
    ).toEqual(txt2img.keys);
  });
});

describe('needsClientDisplayKeys', () => {
  const meta = { prompt: 'a cat', seed: 1 };
  it.each([
    [
      'on-site, keys not computed (undefined)',
      { onSite: true, meta, displayKeys: undefined },
      true,
    ],
    ['on-site, keys absent from the response', { onSite: true, meta }, true],
    [
      'on-site, the server computed null (show all keys)',
      { onSite: true, meta, displayKeys: null },
      false,
    ],
    ['on-site, the server sent keys', { onSite: true, meta, displayKeys: ['seed'] }, false],
    ['off-site', { onSite: false, meta, displayKeys: undefined }, false],
    ['on-site with no meta', { onSite: true, meta: null, displayKeys: undefined }, false],
    ['an on-site song', { type: 'audio', onSite: true, meta, displayKeys: undefined }, false],
  ])('%s → %s', (_label, data, expected) => {
    expect(needsClientDisplayKeys(data)).toBe(expected);
  });
});
