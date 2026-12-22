import type * as OrchestrationClient from '@civitai/orchestration-client';
import { describe, expect, it, vi } from 'vitest';

/**
 * A step type missing from `normalizeStepOutput` returns no items, so its output
 * never reaches the queue — the workflow succeeds and the user sees nothing.
 * There is no type error and no runtime error; the only symptom is an empty
 * result, which is how vid2vid:preprocess first shipped.
 *
 * Mock preamble keeps only
 * the heavy DB/redis module graph inert so the module imports.
 */
const orchestrator = vi.hoisted(() => ({ getWorkflow: vi.fn() }));
vi.mock('@civitai/orchestration-client', async (importOriginal) => ({
  ...(await importOriginal<typeof OrchestrationClient>()),
  getWorkflow: orchestrator.getWorkflow,
}));
vi.mock('~/server/db/pgDb', () => ({ pgDbReadLong: {}, pgDbRead: {}, pgDbWrite: {} }));
vi.mock('~/server/db/db-lag-helpers', () => ({
  getDbWithoutLag: vi.fn(),
  getDbWithoutLagBatch: vi.fn(),
  preventReplicationLag: vi.fn(),
}));
vi.mock('~/server/db/datapacketDb', () => ({ datapacketDbRead: {}, datapacketDbWrite: {} }));
vi.mock('~/server/clickhouse/client', () => ({ clickhouse: {} }));
vi.mock('~/server/search-index', () => ({}));
vi.mock('@civitai/db', () => ({
  createLagTracker: vi.fn(() => ({})),
  loadDbEnv: vi.fn(() => ({})),
}));
vi.mock('~/server/services/generation/generation.service', () => ({
  resolveTestingAccess: vi.fn(async () => false),
  getGateRules: vi.fn(async () => []),
  getSelfHostedDisabledBaseModels: vi.fn(() => [] as string[]),
  getResourceData: vi.fn(async () => []),
}));
vi.mock('~/server/services/image.service', () => ({
  getAllImages: vi.fn(),
  enqueueImageIngestion: vi.fn(),
  imagesForModelVersionsCache: {},
}));

const VIDEO_BLOB = { id: 'blob-1', url: 'https://x/control.mp4', available: true };

async function normalize(step: Record<string, unknown>) {
  const { normalizeStepOutput } = await import('../orchestration-new.service');
  return normalizeStepOutput(step as never);
}

describe('normalizeStepOutput — preprocessVideo', () => {
  it('surfaces the control map as a video output', async () => {
    const result = await normalize({
      $type: 'preprocessVideo',
      output: { blob: VIDEO_BLOB },
    });

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ ...VIDEO_BLOB, type: 'video' });
  });

  it('returns nothing when the step has no output yet', async () => {
    expect(await normalize({ $type: 'preprocessVideo', output: undefined })).toEqual([]);
    expect(await normalize({ $type: 'preprocessVideo', output: {} })).toEqual([]);
  });

  it('classifies preprocessImage as image, not video', async () => {
    const result = await normalize({
      $type: 'preprocessImage',
      output: { blob: { id: 'b', url: 'https://x/a.png', available: true } },
    });

    expect(result[0]).toMatchObject({ type: 'image' });
  });
});

describe('normalizeStepOutput — imageBackgroundRemoval', () => {
  it('surfaces the cutout as an image', async () => {
    const IMAGE_BLOB = { id: 'cutout', url: 'https://x/cutout.png', available: true };
    const result = await normalize({
      $type: 'imageBackgroundRemoval',
      output: { image: IMAGE_BLOB },
    });

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ ...IMAGE_BLOB, type: 'image' });
  });
});

describe('normalizeStepOutput — SD face fix and upscale', () => {
  it('surfaces every face-fixed image', async () => {
    const images = [
      { id: 'f1', url: 'https://x/f1.png', available: true },
      { id: 'f2', url: 'https://x/f2.png', available: true },
    ];
    const result = await normalize({ $type: 'imageFaceFix', output: { images } });

    expect(result).toHaveLength(2);
    expect(result[1]).toMatchObject({ ...images[1], type: 'image' });
  });

  it('surfaces the upscaled image', async () => {
    const blob = { id: 'up', url: 'https://x/up.png', available: true };
    const result = await normalize({ $type: 'imageUpscaler', output: { blob } });

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ ...blob, type: 'image' });
  });
});

describe('normalizeStepOutput — soniloAudioGen', () => {
  const AUDIO_BLOB = { id: 'blob-2', url: 'https://x/track.m4a', available: true };

  it('surfaces the generated clip as audio', async () => {
    const result = await normalize({ $type: 'soniloAudioGen', output: { blob: AUDIO_BLOB } });

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ ...AUDIO_BLOB, type: 'audio' });
  });

  it('returns nothing when the step has no output yet', async () => {
    expect(await normalize({ $type: 'soniloAudioGen', output: undefined })).toEqual([]);
    expect(await normalize({ $type: 'soniloAudioGen', output: {} })).toEqual([]);
  });
});

describe('normalizeStepOutput — seedAudioGen', () => {
  it('surfaces every returned track as audio', async () => {
    const tracks = [
      { id: 'a', url: 'https://x/a.mp3', available: true, duration: 6.2 },
      { id: 'b', url: 'https://x/b.mp3', available: true, duration: 6.2 },
    ];
    const result = await normalize({ $type: 'seedAudioGen', output: { blobs: tracks } });

    expect(result).toEqual(tracks.map((t) => expect.objectContaining({ ...t, type: 'audio' })));
  });

  it('returns nothing when the step has no output yet', async () => {
    expect(await normalize({ $type: 'seedAudioGen', output: {} })).toEqual([]);
  });
});

describe('normalizeStepOutput — polyGen', () => {
  const GLB = { id: 'glb', url: 'https://x/m.glb', format: 'glb', available: true };
  const FBX = { id: 'fbx', url: 'https://x/m.fbx', format: 'fbx', available: true };

  it('keeps the GLB as the base mesh with the FBX as its sibling', async () => {
    const [item] = await normalize({ $type: 'polyGen', output: { model: GLB, fbxModel: FBX } });

    expect(item).toMatchObject({ id: 'glb', format: 'glb', type: 'model3d', fbxModel: FBX });
  });

  // Tripo quad, after the orchestrator stopped emitting a GLB.
  it('surfaces the FBX when there is no GLB', async () => {
    const result = await normalize({ $type: 'polyGen', output: { model: null, fbxModel: FBX } });

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ id: 'fbx', format: 'fbx', type: 'model3d', fbxModel: null });
  });

  // Tripo quad, before that change: a GLB blob that never became available.
  it('surfaces the FBX when the GLB never became available', async () => {
    const [item] = await normalize({
      $type: 'polyGen',
      output: { model: { ...GLB, available: false }, fbxModel: FBX },
    });

    expect(item).toMatchObject({ id: 'fbx', format: 'fbx', available: true, fbxModel: null });
  });
});

// SD face fix and hires submit a hidden first pass, then one step per image with that image's seed.
const image = (id: string, nsfwLevel: string) => ({
  id,
  url: `https://x/${id}.png`,
  available: true,
  nsfwLevel,
});

describe('a hidden first pass', () => {
  it('does not make a yellow-Buzz unlock look like it releases something', async () => {
    const { assertUnlockReleasesOutput } = await import('../orchestration-new.service');
    orchestrator.getWorkflow.mockResolvedValue({
      data: {
        id: 'wf',
        allowMatureContent: false,
        nsfwLevel: 'x',
        steps: [
          {
            $type: 'imageGen',
            name: '$0',
            metadata: { suppressOutput: true },
            output: { images: [image('first-pass', 'x')] },
          },
          { $type: 'imageFaceFix', name: '$1', output: { images: [image('fixed', 'pg')] } },
        ],
      },
    });

    await expect(assertUnlockReleasesOutput({ token: 't', workflowId: 'wf' })).rejects.toThrow(
      'Nothing in this generation needs unlocking yet.'
    );
  });
});

describe('a hidden step whose later step failed', () => {
  it('unlocks off the hidden output, which the queue shows in its place', async () => {
    const { assertUnlockReleasesOutput } = await import('../orchestration-new.service');
    orchestrator.getWorkflow.mockResolvedValue({
      data: {
        id: 'wf',
        allowMatureContent: false,
        nsfwLevel: 'x',
        metadata: { params: { workflow: 'img2img:hires-fix' } },
        steps: [
          {
            $type: 'imageUpscaler',
            name: '$0',
            status: 'succeeded',
            metadata: { suppressOutput: true },
            output: { blob: image('upscaled', 'x') },
          },
          {
            $type: 'imageGen',
            name: '$1',
            status: 'failed',
            input: { operation: 'createVariant', quantity: 1 },
            output: { images: [] },
          },
        ],
      },
    });

    await expect(
      assertUnlockReleasesOutput({ token: 't', workflowId: 'wf' })
    ).resolves.toBeUndefined();
  });
});

describe('a 3D generation', () => {
  it('unlocks off its hidden preview render, since the mesh is never rated', async () => {
    const { assertUnlockReleasesOutput } = await import('../orchestration-new.service');
    orchestrator.getWorkflow.mockResolvedValue({
      data: {
        id: 'wf',
        allowMatureContent: false,
        nsfwLevel: 'x',
        steps: [
          {
            $type: 'polyGen',
            name: '$0',
            output: {
              model: {
                id: 'glb',
                url: 'https://x/m.glb',
                format: 'glb',
                available: true,
                nsfwLevel: null,
              },
            },
          },
          {
            $type: 'model3DPreview',
            name: '$1',
            metadata: { suppressOutput: true },
            output: { images: [image('preview', 'x')] },
          },
        ],
      },
    });

    await expect(
      assertUnlockReleasesOutput({ token: 't', workflowId: 'wf' })
    ).resolves.toBeUndefined();
  });
});

describe('a workflow submitted with its base pass hidden', () => {
  const hidden = { suppressOutput: true };
  const basePass = {
    $type: 'imageGen',
    name: '$0',
    status: 'succeeded',
    input: { operation: 'createImage', quantity: 1 },
    metadata: hidden,
    output: { images: [image('base', 'pg')] },
  };

  it.each([
    [
      'txt2img:hires-fix',
      [
        {
          $type: 'imageUpscaler',
          name: '$1',
          status: 'succeeded',
          metadata: hidden,
          output: { blob: image('upscaled', 'pg') },
        },
        {
          $type: 'imageGen',
          name: '$2',
          status: 'succeeded',
          input: { operation: 'createVariant', quantity: 1 },
          output: { images: [image('fixed', 'pg')] },
        },
      ],
    ],
    [
      'txt2img:face-fix',
      [
        {
          $type: 'imageFaceFix',
          name: '$1',
          status: 'succeeded',
          output: { images: [image('fixed', 'pg')] },
        },
      ],
    ],
  ])('%s shows each base image beside its fixed image, and nothing else', async (key, rest) => {
    const { formatGenerationResponse2 } = await import('../orchestration-new.service');
    const { WorkflowData } = await import('~/shared/orchestrator/workflow-data');
    const [normalized] = await formatGenerationResponse2(
      [
        {
          id: 'wf',
          status: 'succeeded',
          createdAt: '2026-12-09T00:00:00Z',
          metadata: { params: { workflow: key } },
          steps: [basePass, ...rest],
        } as never,
      ],
      undefined,
      { skipResourceEnrichment: true }
    );
    const wf = new WorkflowData(normalized as never, { domain: { green: true } as never });

    expect(wf.displayOutput.map((o) => o.id)).toEqual(['base', 'fixed']);
  });
});

describe('a per-image face-fix step', () => {
  it("shows its own image's seed, not the workflow's", async () => {
    const { formatStepOutputs } = await import('../orchestration-new.service');
    const { output } = formatStepOutputs({
      $type: 'imageFaceFix',
      name: '$3',
      input: { seed: 102 },
      metadata: { params: { seed: 100 } },
      output: { images: [image('third', 'pg')] },
    } as never);

    expect(output[0]).toMatchObject({ id: 'third', seed: 102 });
  });
});

// Invariant guards for moving the params fallback into `outputDimensionsFromParams` (shared with the
// queue card's reserved tiles): an output with no size of its own is sized as before.
describe('an output with no size of its own', () => {
  const sizeOf = async (
    params: Record<string, unknown>,
    extra: { input?: Record<string, unknown>; transformations?: unknown[] } = {}
  ) => {
    const { formatStepOutputs } = await import('../orchestration-new.service');
    const { output } = formatStepOutputs({
      $type: 'textToImage',
      name: '$0',
      input: extra.input,
      metadata: { params, transformations: extra.transformations },
      output: { images: [image('only', 'pg')] },
    } as never);
    const out = output[0] as { width: number; height: number; aspect: number };
    return [out.width, out.height];
  };

  it('takes the requested size, the upscaled size over it', async () => {
    expect(await sizeOf({ width: 832, height: 1216 })).toEqual([832, 1216]);
    expect(
      await sizeOf({ width: 832, height: 1216, upscaleWidth: 1248, upscaleHeight: 1824 })
    ).toEqual([1248, 1824]);
  });

  it('takes a transformation size over the params', async () => {
    expect(
      await sizeOf(
        { width: 832, height: 1216 },
        { transformations: [{ params: { width: 2048, height: 2048 } }] }
      )
    ).toEqual([2048, 2048]);
  });

  it('takes an aspect ratio from the params, else the step input, else the source image', async () => {
    expect(await sizeOf({ aspectRatio: '16:9' })).toEqual([512, 288]);
    expect(await sizeOf({ aspectRatio: { value: '3:2', width: 1216, height: 832 } })).toEqual([
      1216, 832,
    ]);
    expect(await sizeOf({}, { input: { aspectRatio: '9:16' } })).toEqual([288, 512]);
    expect(await sizeOf({ images: [{ width: 640, height: 960 }] })).toEqual([640, 960]);
  });

  it('gives each output its own per-image target size', async () => {
    const { formatStepOutputs } = await import('../orchestration-new.service');
    const { output } = formatStepOutputs({
      $type: 'textToImage',
      name: '$0',
      metadata: {
        params: {
          targetDimensions: [
            { width: 1024, height: 1024 },
            { width: 832, height: 1216 },
          ],
        },
      },
      output: { images: [image('first', 'pg'), image('second', 'pg')] },
    } as never);
    const sizes = (output as unknown as { width: number; height: number }[]).map((o) => [
      o.width,
      o.height,
    ]);
    expect(sizes).toEqual([
      [1024, 1024],
      [832, 1216],
    ]);
  });

  it('is 512 square with no size anywhere', async () => {
    expect(await sizeOf({ prompt: 'a lighthouse' })).toEqual([512, 512]);
  });
});
