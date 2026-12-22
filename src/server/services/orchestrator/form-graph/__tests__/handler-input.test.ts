import { describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { getSurfaceKeyFor } from '@civitai/shared/basemodel2';
import { generationHub } from '~/shared/form-graph/generation/hub.graph';
import { normalizeSelection } from '~/shared/form-graph/generation/base-model';
import { getSurfaceStates } from '~/shared/form-graph/generation/surface-gates';
import type { GenerationCtx } from '~/shared/generation/context';
import type { GenerationHandlerCtx, GenerationData } from '../../orchestration-new.service';
import type * as FliptClient from '~/server/flipt/client';

// Wan v2.2 routes on this flag; pinned per test so the arm is deterministic.
let wan22MultiStep = false;
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  isFlipt: vi.fn(async () => wan22MultiStep),
}));

import { hiDreamO1AspectRatiosByResolution } from '~/shared/form-graph/generation/image/hi-dream-o1.graph';
import { nanoBananaVersionIds } from '~/shared/form-graph/generation/image/nano-banana.graph';
import { openaiVersionIds } from '~/shared/form-graph/generation/image/openai.graph';
import { seedreamVersionIds } from '~/shared/form-graph/generation/image/seedream.graph';
import { flux3VideoVersionIds } from '~/shared/generation/version-ids';
import { flux3VersionIds } from '~/shared/form-graph/generation/image/flux3.graph';
import { geminiOmniVersionIds } from '~/shared/form-graph/generation/video/gemini-omni.graph';
import { createFlux3VideoInput } from '../flux3-video.handler';
import { createFormGraphStepInput } from '../index';
import { versionIdsInStepInputs } from '../../step-input-versions';

/**
 * What each handler actually puts on the wire, asserted absolutely.
 *
 * These assertions were written against `createEcosystemStepInput` as an oracle: the two
 * dispatchers were fed the same parsed data and had to emit identical steps. The oracle is
 * gone with the data-graph lane, and a differential has no meaning with one lane — but the
 * ABSOLUTE half never depended on it. The deleted suite said so itself: "`expect(v2)
 * .toEqual(v1)` is invariant under an edit applied to BOTH lanes, so every payload below
 * needs an absolute assertion or a revert stays green." Those are the assertions, kept
 * verbatim and re-pointed at the surviving dispatcher.
 *
 * Flux.3 and Ideogram 4.5 are the reason this file exists rather than being folded into
 * `form-graph-step-input.test.ts`: both launched within a day of the lane removal, both put
 * all their coverage here, and `ideogram.handler.ts` forks fal-vs-comfy on a VERSION ID —
 * which model runs and what it costs turns on that fork, with nothing else red if it flips.
 */

const BASE: GenerationCtx = {
  limits: { maxQuantity: 4, maxResources: 9, vidQuantity: 4 },
  user: { isMember: true, tier: 'gold' },
  flags: {},
  gateRules: [],
};

/** A fake of the resolved AIR map: every version resolves to `air(id)`. */
const airMap = (air: (id: number) => string) => ({ get: air, getOrThrow: air });

const ctx = {
  airs: airMap((id) => `urn:air:test:${id}`),
  user: { id: 1, isModerator: false, isMember: false },
  baseStepIndex: 0,
} as unknown as GenerationHandlerCtx;

const IMAGE = { url: 'https://example.com/a.png', width: 1216, height: 832 };
const IMAGE2 = { url: 'https://example.com/b.png', width: 1216, height: 832 };

/**
 * Parse through the hub, then dispatch — with both guards the oracle version carried.
 *
 * They are not ceremony. A hub redirect (an unsupported workflow x ecosystem) routes the
 * case to a DIFFERENT family's handler, and `migrateWorkflowKey` coerces a retired workflow
 * key to `txt2img` with no note. Either one silently turns an assertion about Flux.3 into an
 * assertion about whatever answered instead, which still passes.
 */
async function dispatch({
  expectSurface,
  expectWorkflow,
  expectFlags,
  gateRules,
  isMember = false,
  airs,
  ...input
}: Record<string, unknown>) {
  const ext = {
    ...BASE,
    flags: { ...BASE.flags, ...(expectFlags as object) } as GenerationCtx['flags'],
    gateRules: (gateRules as GenerationCtx['gateRules']) ?? BASE.gateRules,
  };
  const selection = normalizeSelection(input);
  const parsed = generationHub.parse(selection, ext);
  if (!parsed.success) throw new Error(`parse failed: ${JSON.stringify(parsed.errors)}`);

  const parsedSurface = (parsed.data as { surface?: string }).surface;
  const labelled = expectSurface ?? getSurfaceKeyFor(selection.baseModel as string | undefined);
  if (!labelled || parsedSurface !== labelled)
    throw new Error(
      `case labeled ${String(input.ecosystem)} parsed to surface ${String(
        parsedSurface
      )} — redirected, not testing the named handler`
    );

  const parsedWorkflow = (parsed.data as { workflow?: string }).workflow;
  if (parsedWorkflow !== (expectWorkflow ?? input.workflow))
    throw new Error(
      `case labeled ${String(input.workflow)} parsed to ${String(
        parsedWorkflow
      )} — a migrated or retired workflow key, not testing the named workflow`
    );

  return createFormGraphStepInput(parsed.data as GenerationData, {
    ...ctx,
    ...(airs ? { airs: airs as GenerationHandlerCtx['airs'] } : {}),
    user: { ...ctx.user, isMember: isMember as boolean },
  });
}

const firstInput = (steps: unknown[]) => (steps[0] as { input: unknown }).input;

describe('flux3.handler', () => {
  it('create reaches fal with resolution and aspect ratio intact', async () => {
    const create = await dispatch({
      workflow: 'txt2img',
      ecosystem: 'Flux3',
      prompt: 'a cat',
      resolution: '2k',
      aspectRatio: '16:9',
    });
    expect(firstInput(create)).toMatchObject({
      engine: 'fal',
      model: 'flux3',
      operation: 'createImage',
      resolution: '2k',
      aspectRatio: '16:9',
      enhancePrompt: false,
    });
  });

  // Both directions: the default-off above is satisfiable by a handler that never sends
  // the key at all.
  it('passes prompt expansion through when it is on', async () => {
    const expanded = await dispatch({
      workflow: 'txt2img',
      ecosystem: 'Flux3',
      prompt: 'a cat',
      enablePromptExpansion: true,
    });
    expect(firstInput(expanded)).toMatchObject({ enhancePrompt: true });
  });

  it('edit switches operation, forces aspectRatio auto, and keeps image order', async () => {
    const edit = await dispatch({
      workflow: 'img2img:edit',
      ecosystem: 'Flux3',
      prompt: 'a cat',
      images: [IMAGE, IMAGE2],
    });
    expect(firstInput(edit)).toMatchObject({
      engine: 'fal',
      model: 'flux3',
      operation: 'editImage',
      aspectRatio: 'auto',
      resolution: '1k',
      images: [IMAGE.url, IMAGE2.url],
    });
  });

  it('3.1 is the default and sends version 3.1', async () => {
    const create = await dispatch({ workflow: 'txt2img', ecosystem: 'Flux3', prompt: 'a cat' });
    expect(firstInput(create)).toMatchObject({ model: 'flux3', version: '3.1' });
  });

  it('a user gated from 3.1 defaults to FLUX 3 and sends no version', async () => {
    const create = await dispatch({
      workflow: 'txt2img',
      ecosystem: 'Flux3',
      prompt: 'a cat',
      gateRules: [
        {
          availableTo: 'moderators',
          presentation: 'hidden',
          ecosystems: [],
          workflows: [],
          modelVersionIds: [flux3VersionIds['3.1']],
        },
      ],
    });
    expect(firstInput(create)).toMatchObject({ model: 'flux3' });
    expect(firstInput(create)).not.toHaveProperty('version');
  });

  it('picking FLUX 3 sends no version', async () => {
    const create = await dispatch({
      workflow: 'txt2img',
      ecosystem: 'Flux3',
      prompt: 'a cat',
      model: { id: flux3VersionIds['3'] },
    });
    expect(firstInput(create)).toMatchObject({ model: 'flux3' });
    expect(firstInput(create)).not.toHaveProperty('version');
  });
});

describe('flux3-video.handler', () => {
  const V3 = flux3VideoVersionIds['v3.0'];
  const MAX = flux3VideoVersionIds['v3.0-max'];

  it('v3.0 still sends first/last frames as firstLastFrameToVideo', async () => {
    const steps = await dispatch({
      workflow: 'img2vid:first-last',
      ecosystem: 'Flux3Video',
      model: { id: V3 },
      prompt: 'a cat',
      images: [IMAGE, IMAGE2],
    });
    expect(firstInput(steps)).toMatchObject({
      engine: 'flux',
      version: 'v3.0',
      operation: 'firstLastFrameToVideo',
      startImage: IMAGE.url,
      endImage: IMAGE2.url,
      aspectRatio: 'auto',
    });
    expect(firstInput(steps)).not.toHaveProperty('reasoningLevel');
  });

  it('Max text-to-video carries the ratio, reasoning level and audio default', async () => {
    const steps = await dispatch({
      workflow: 'txt2vid',
      ecosystem: 'Flux3Video',
      model: { id: MAX },
      prompt: 'a cat',
      aspectRatio: '9:16',
      resolution: '1080p',
      duration: 8,
    });
    expect(firstInput(steps)).toMatchObject({
      engine: 'flux',
      version: 'v3.0-max',
      operation: 'textToVideo',
      aspectRatio: '9:16',
      resolution: '1080p',
      duration: 8,
      reasoningLevel: 'high',
      generateAudio: true,
    });
    expect(firstInput(steps)).not.toHaveProperty('draft');
  });

  it('Max image-to-video takes the end frame on the same operation', async () => {
    const steps = await dispatch({
      workflow: 'img2vid:first-last',
      ecosystem: 'Flux3Video',
      model: { id: MAX },
      prompt: 'a cat',
      images: [IMAGE, IMAGE2],
      reasoningLevel: 'low',
    });
    expect(firstInput(steps)).toMatchObject({
      version: 'v3.0-max',
      operation: 'imageToVideo',
      image: IMAGE.url,
      endImage: IMAGE2.url,
      aspectRatio: 'auto',
      reasoningLevel: 'low',
    });
  });

  it('Max image-to-video with one image sends no end frame, and passes audio off and the seed', async () => {
    const steps = await dispatch({
      workflow: 'img2vid',
      ecosystem: 'Flux3Video',
      model: { id: MAX },
      prompt: 'a cat',
      images: [IMAGE],
      generateAudio: false,
      seed: 42,
    });
    expect(firstInput(steps)).toMatchObject({
      operation: 'imageToVideo',
      image: IMAGE.url,
      generateAudio: false,
      seed: 42,
    });
    expect(firstInput(steps)).not.toHaveProperty('endImage');
  });

  it('refuses keyframes when the picker has swapped Max away, rather than sending a v3.0 text-to-video', () => {
    const data = {
      workflow: 'img2vid:keyframes',
      ecosystem: 'Flux3Video',
      flux3VideoVersion: 'v3',
      model: { id: V3, model: { type: 'Checkpoint' } },
      prompt: 'a cat',
      duration: 5,
      resolution: '720p',
      generateAudio: false,
      draft: false,
    } as never;

    expect(() => createFlux3VideoInput(data, ctx)).toThrow(/Max/);
  });

  it('keyframes picked with v3.0 selected go out on Max, in frame order as url + frameIndex pairs', async () => {
    const steps = await dispatch({
      workflow: 'img2vid:keyframes',
      ecosystem: 'Flux3Video',
      model: { id: V3 },
      prompt: 'a cat',
      duration: 5,
      keyframes: [
        { image: IMAGE, frameIndex: 96 },
        { image: IMAGE2, frameIndex: 0 },
      ],
    });
    expect(firstInput(steps)).toMatchObject({
      version: 'v3.0-max',
      operation: 'keyframesToVideo',
      aspectRatio: 'auto',
      keyframes: [
        { image: IMAGE2.url, frameIndex: 0 },
        { image: IMAGE.url, frameIndex: 96 },
      ],
    });
    expect(firstInput(steps)).not.toHaveProperty('images');
  });

  describe('v3.1', () => {
    const V31 = flux3VideoVersionIds['v3.1'];

    it('text to video sends Turbo as fast, the resolution and the ratio, and no audio or seed field', async () => {
      const steps = await dispatch({
        workflow: 'txt2vid',
        ecosystem: 'Flux3Video',
        model: { id: V31 },
        prompt: 'a cat',
        resolution: '2160p',
        aspectRatio: '9:16',
        duration: 10,
        turbo: true,
      });
      expect(firstInput(steps)).toEqual({
        engine: 'flux',
        version: 'v3.1',
        operation: 'textToVideo',
        prompt: 'a cat',
        resolution: '2160p',
        aspectRatio: '9:16',
        duration: 10,
        fast: true,
      });
    });

    it('image to video sends the first frame as image, with Turbo off by default', async () => {
      const steps = await dispatch({
        workflow: 'img2vid',
        ecosystem: 'Flux3Video',
        model: { id: V31 },
        prompt: 'a cat',
        images: [IMAGE],
      });
      expect(firstInput(steps)).toMatchObject({
        version: 'v3.1',
        operation: 'imageToVideo',
        image: IMAGE.url,
        aspectRatio: 'auto',
        fast: false,
      });
    });

    it('reference to video picked on v3.0 goes out on v3.1 with every reference image', async () => {
      const steps = await dispatch({
        workflow: 'img2vid:ref2vid',
        ecosystem: 'Flux3Video',
        model: { id: flux3VideoVersionIds['v3.0'] },
        prompt: 'image 1 meets image 2',
        images: [IMAGE, IMAGE2],
        aspectRatio: '1:1',
      });
      expect(firstInput(steps)).toMatchObject({
        version: 'v3.1',
        operation: 'referenceToVideo',
        images: [IMAGE.url, IMAGE2.url],
        aspectRatio: '1:1',
      });
    });

    it.each(['v3', 'max'])(
      'refuses reference to video when the picker has swapped v3.1 for %s',
      (version) => {
        const data = {
          workflow: 'img2vid:ref2vid',
          ecosystem: 'Flux3Video',
          flux3VideoVersion: version,
          model: { id: flux3VideoVersionIds['v3.0'], model: { type: 'Checkpoint' } },
          prompt: 'a cat',
          images: [IMAGE],
          duration: 5,
          resolution: '720p',
          generateAudio: false,
          draft: false,
        } as never;

        expect(() => createFlux3VideoInput(data, ctx)).toThrow(
          'Reference to video needs Flux 3 Video v3.1'
        );
      }
    );
  });
});

describe('krea3.handler', () => {
  it('create sends ratio, resolution and thinking mode with no images', async () => {
    const create = await dispatch({
      workflow: 'txt2img',
      ecosystem: 'Krea3',
      prompt: 'a cat',
      resolution: '2k',
      aspectRatio: '16:9',
      thinkingMode: 'medium',
      images: [IMAGE],
    });
    expect(firstInput(create)).toEqual({
      engine: 'krea3',
      prompt: 'a cat',
      quantity: 1,
      resolution: '2k',
      aspectRatio: '16:9',
      thinkingMode: 'medium',
      images: [],
    });
  });

  it('edit omits the ratio so Krea follows the references, and keeps image order', async () => {
    const edit = await dispatch({
      workflow: 'img2img:edit',
      ecosystem: 'Krea3',
      prompt: 'a cat',
      aspectRatio: '16:9',
      images: [IMAGE, IMAGE2],
    });
    const input = firstInput(edit) as Record<string, unknown>;
    expect(input).toMatchObject({
      engine: 'krea3',
      resolution: '1k',
      thinkingMode: 'instant',
      images: [IMAGE.url, IMAGE2.url],
    });
    expect(input).not.toHaveProperty('aspectRatio');
  });

  it('falls back to the defaults for a resolution or thinking mode Krea 3 does not offer', async () => {
    const create = await dispatch({
      workflow: 'txt2img',
      ecosystem: 'Krea3',
      prompt: 'a cat',
      resolution: '4k',
      thinkingMode: 'high',
    });
    expect(firstInput(create)).toMatchObject({ resolution: '1k', thinkingMode: 'instant' });
  });

  it('sends Ultra only when krea3Ultra is on', async () => {
    const on = await dispatch({
      workflow: 'txt2img',
      ecosystem: 'Krea3',
      prompt: 'a cat',
      resolution: '2k',
      thinkingMode: 'ultra',
      expectFlags: { krea3Ultra: true },
    });
    expect(firstInput(on)).toMatchObject({ thinkingMode: 'ultra' });

    const off = await dispatch({
      workflow: 'txt2img',
      ecosystem: 'Krea3',
      prompt: 'a cat',
      resolution: '2k',
      thinkingMode: 'ultra',
    });
    expect(firstInput(off)).toMatchObject({ thinkingMode: 'instant' });
  });

  // The orchestrator refuses Ultra at 1K ("Ultra is only available at 2K"), and 1K is the default.
  it('sends Ultra only at 2K, falling back to instant at 1K', async () => {
    const at2k = await dispatch({
      workflow: 'txt2img',
      ecosystem: 'Krea3',
      prompt: 'a cat',
      resolution: '2k',
      thinkingMode: 'ultra',
      expectFlags: { krea3Ultra: true },
    });
    expect(firstInput(at2k)).toMatchObject({ resolution: '2k', thinkingMode: 'ultra' });

    const at1k = await dispatch({
      workflow: 'txt2img',
      ecosystem: 'Krea3',
      prompt: 'a cat',
      resolution: '1k',
      thinkingMode: 'ultra',
      expectFlags: { krea3Ultra: true },
    });
    expect(firstInput(at1k)).toMatchObject({ resolution: '1k', thinkingMode: 'instant' });
  });
});

describe('seedream.handler', () => {
  const v55 = seedreamVersionIds['v5.5'];
  const v50pro = seedreamVersionIds['v5.0-pro'];
  const GATED: GenerationCtx['gateRules'] = [
    {
      availableTo: 'moderators',
      presentation: 'hidden',
      ecosystems: [],
      workflows: [],
      modelVersionIds: [v55],
    },
  ];
  const modelMeta = (gateRules: GenerationCtx['gateRules']) => {
    const store = generationHub.createStore({ ext: { ...BASE, gateRules } });
    store.set(normalizeSelection({ workflow: 'txt2img', ecosystem: 'Seedream' }));
    return store.getField('model')?.meta as {
      versions?: { options: { label: string; value: number; newUntil?: Date }[] };
      defaultModelId?: number;
    };
  };

  it('while v5.5 is gated, the default and the version list are v5.0-pro and the four before it', async () => {
    const steps = await dispatch({
      workflow: 'txt2img',
      ecosystem: 'Seedream',
      prompt: 'a cat',
      gateRules: GATED,
    });
    expect(firstInput(steps)).toMatchObject({ engine: 'seedream', version: 'v5.0-pro' });

    const meta = modelMeta(GATED);
    expect(meta.defaultModelId).toBe(v50pro);
    expect(meta.versions?.options).toEqual([
      { label: 'v3', value: 2208174 },
      { label: 'v4', value: 2208278 },
      { label: 'v4.5', value: 2470991 },
      { label: 'v5.0 lite', value: 2720141 },
      { label: 'v5.0 pro', value: 3110984 },
    ]);
  });

  // The orchestrator answers 400 to v5.5 until its release, which is what the gate waits on.
  // A disabled version stays in the picker, but it must not be the default the user lands on.
  it('a disabled v5.5 is offered but is not the default', () => {
    const meta = modelMeta([{ ...GATED[0], presentation: 'disabled' }]);
    expect(meta.defaultModelId).toBe(v50pro);
    expect(meta.versions?.options.map((o) => o.value)).toContain(v55);
  });

  it('while v5.5 is gated, a submitted v5.5 is sent as v5.0-pro', async () => {
    const steps = await dispatch({
      workflow: 'txt2img',
      ecosystem: 'Seedream',
      prompt: 'a cat',
      model: v55,
      gateRules: GATED,
    });
    expect(firstInput(steps)).toMatchObject({ version: 'v5.0-pro' });
  });

  it('ungated, v5.5 is offered, marked New and the default', async () => {
    const steps = await dispatch({ workflow: 'txt2img', ecosystem: 'Seedream', prompt: 'a cat' });
    expect(firstInput(steps)).toMatchObject({ engine: 'seedream', version: 'v5.5' });

    const meta = modelMeta([]);
    expect(meta.defaultModelId).toBe(v55);
    expect(meta.versions?.options.at(-1)).toEqual({
      label: 'v5.5',
      value: v55,
      newUntil: expect.any(Date),
    });
  });

  // Like v5.0-pro, v5.5 is offered at 2K only, with no 2K/4K toggle.
  it('v5.5 has no resolution toggle and sends 2K sizes', async () => {
    const store = generationHub.createStore({ ext: BASE });
    store.set(normalizeSelection({ workflow: 'txt2img', ecosystem: 'Seedream' }));
    expect(store.getField('resolution')).toBeNull();
    // the toggle exists for v4.5, so the null above is about v5.5
    store.set({
      model: { id: seedreamVersionIds['v4.5'], model: { type: 'Checkpoint' } },
    } as never);
    expect(store.getField('resolution')).not.toBeNull();

    const steps = await dispatch({
      workflow: 'txt2img',
      ecosystem: 'Seedream',
      prompt: 'a cat',
      aspectRatio: '1:1',
    });
    expect(firstInput(steps)).toMatchObject({ version: 'v5.5', width: 2048, height: 2048 });
  });

  it('a picked v5.0-pro stays v5.0-pro', async () => {
    const steps = await dispatch({
      workflow: 'txt2img',
      ecosystem: 'Seedream',
      prompt: 'a cat',
      model: v50pro,
    });
    expect(firstInput(steps)).toMatchObject({ version: 'v5.0-pro' });
  });
});

describe('gemini-omni.handler', () => {
  const v11 = geminiOmniVersionIds['1.1-flash'];
  const PORTRAIT = { url: 'https://example.com/p.png', width: 832, height: 1216 };

  it('defaults to 1.2 Flash and sends the chosen duration, ratio and resolution', async () => {
    const steps = await dispatch({
      workflow: 'txt2vid',
      ecosystem: 'GeminiOmni',
      prompt: 'a cat',
      aspectRatio: '9:16',
      resolution: '1080p',
      duration: 15,
    });
    expect(firstInput(steps)).toEqual({
      engine: 'gemini-omni',
      model: '1.2-flash',
      prompt: 'a cat',
      aspectRatio: '9:16',
      resolution: '1080p',
      duration: 15,
    });
  });

  it('sends no duration for 1.1 Flash', async () => {
    const steps = await dispatch({
      workflow: 'txt2vid',
      ecosystem: 'GeminiOmni',
      prompt: 'a cat',
      model: v11,
      duration: 8,
    });
    expect(firstInput(steps)).toMatchObject({ model: '1.1-flash' });
    expect(firstInput(steps)).not.toHaveProperty('duration');
  });

  it('defaults 1.2 to 10 seconds, and allows 15 with a single image', async () => {
    const byDefault = await dispatch({
      workflow: 'txt2vid',
      ecosystem: 'GeminiOmni',
      prompt: 'a cat',
    });
    expect(firstInput(byDefault)).toMatchObject({ duration: 10 });

    const single = await dispatch({
      workflow: 'img2vid',
      ecosystem: 'GeminiOmni',
      prompt: 'a cat',
      images: [IMAGE],
      duration: 15,
    });
    expect(firstInput(single)).toMatchObject({ images: [IMAGE.url], duration: 15 });
  });

  it('keeps the chosen ratio for reference to video rather than the first image', async () => {
    const steps = await dispatch({
      workflow: 'img2vid:ref2vid',
      ecosystem: 'GeminiOmni',
      prompt: 'a cat',
      aspectRatio: '16:9',
      images: [PORTRAIT, IMAGE, IMAGE2],
    });
    expect(firstInput(steps)).toMatchObject({
      aspectRatio: '16:9',
      images: [PORTRAIT.url, IMAGE.url, IMAGE2.url],
    });
  });

  it('caps first/last frame at 10 seconds and takes the orientation from the first frame', async () => {
    const steps = await dispatch({
      workflow: 'img2vid',
      ecosystem: 'GeminiOmni',
      prompt: 'a cat',
      images: [PORTRAIT, IMAGE],
      duration: 15,
    });
    expect(firstInput(steps)).toMatchObject({
      aspectRatio: '9:16',
      images: [PORTRAIT.url, IMAGE.url],
      duration: 10,
    });
  });

  // Fewer than three images would turn a reference request into image to video (one) or
  // first/last frame (two).
  it('refuses reference to video with fewer than three images', () => {
    const parsed = generationHub.parse(
      normalizeSelection({
        workflow: 'img2vid:ref2vid',
        ecosystem: 'GeminiOmni',
        prompt: 'a cat',
        images: [IMAGE, IMAGE2],
      }),
      BASE
    );
    expect(parsed.success).toBe(false);
  });
});

describe('minimax-h3-image.handler', () => {
  const GATED: GenerationCtx['gateRules'] = [
    {
      availableTo: 'moderators',
      presentation: 'hidden',
      ecosystems: ['MiniMaxH3Image'],
      workflows: [],
      modelVersionIds: [],
    },
  ];

  it('create sends a comfy createImage step at the 2K size for the ratio, with no images', async () => {
    const create = await dispatch({
      workflow: 'txt2img',
      ecosystem: 'MiniMaxH3Image',
      prompt: 'a cat',
      aspectRatio: '16:9',
      quantity: 3,
      seed: 42,
      images: [IMAGE],
    });
    expect(firstInput(create)).toEqual({
      engine: 'comfy',
      ecosystem: 'h3-image',
      operation: 'createImage',
      prompt: 'a cat',
      width: 2784,
      height: 1568,
      quantity: 3,
      seed: 42,
      diffusionModel: 'urn:air:test:3463368',
    });
  });

  it('4K doubles both sides and stays inside the 4-20 MP canvas', async () => {
    const create = await dispatch({
      workflow: 'txt2img',
      ecosystem: 'MiniMaxH3Image',
      prompt: 'a cat',
      resolution: '4K',
      aspectRatio: '3:1',
    });
    const { width, height } = firstInput(create) as { width: number; height: number };
    expect([width, height]).toEqual([7104, 2368]);
    expect(width * height).toBeLessThanOrEqual(20_971_520);
  });

  it('a resolution the engine cannot render falls back to 2K', async () => {
    const create = await dispatch({
      workflow: 'txt2img',
      ecosystem: 'MiniMaxH3Image',
      prompt: 'a cat',
      resolution: '1K',
    });
    expect(firstInput(create)).toMatchObject({ width: 2048, height: 2048 });
  });

  it('edit switches operation and sends the references in order', async () => {
    const edit = await dispatch({
      workflow: 'img2img:edit',
      ecosystem: 'MiniMaxH3Image',
      prompt: 'a cat',
      aspectRatio: '1:1',
      images: [IMAGE, IMAGE2],
    });
    expect(firstInput(edit)).toMatchObject({
      engine: 'comfy',
      ecosystem: 'h3-image',
      operation: 'editImage',
      width: 2048,
      height: 2048,
      images: [IMAGE.url, IMAGE2.url],
    });
  });

  it('a creator checkpoint and its LoRAs reach the orchestrator, on create and edit', async () => {
    for (const workflow of ['txt2img', 'img2img:edit']) {
      const steps = await dispatch({
        workflow,
        ecosystem: 'MiniMaxH3Image',
        prompt: 'a cat',
        images: [IMAGE],
        model: { id: 424242, baseModel: 'MiniMax H3 Image', model: { type: 'Checkpoint' } },
        resources: [
          { id: 111, baseModel: 'MiniMax H3 Image', model: { type: 'LORA' }, strength: 0.8 },
        ],
      });
      expect(firstInput(steps)).toMatchObject({
        diffusionModel: 'urn:air:test:424242',
        loras: { 'urn:air:test:111': 0.8 },
      });
    }
  });

  it('accepts sixteen references and no more', () => {
    const images = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ ...IMAGE, url: `https://example.com/${i}.png` }));
    const parse = (n: number) =>
      generationHub.parse(
        normalizeSelection({
          workflow: 'img2img:edit',
          ecosystem: 'MiniMaxH3Image',
          prompt: 'a cat',
          images: images(n),
        }),
        BASE
      );
    const sixteen = parse(16);
    expect(sixteen.success && (sixteen.data as { images: unknown[] }).images).toHaveLength(16);
    const seventeen = parse(17);
    expect(seventeen.success && (seventeen.data as { images: unknown[] }).images).not.toHaveLength(
      17
    );
  });

  it('a hiding gate rule takes it out of the picker, and a submission naming it never reaches it', () => {
    const input = normalizeSelection({
      workflow: 'txt2img',
      ecosystem: 'MiniMaxH3Image',
      prompt: 'a cat',
    });
    const surfaceOf = (ext: GenerationCtx) => {
      const parsed = generationHub.parse(input, ext);
      return parsed.success ? (parsed.data as { surface: string }).surface : undefined;
    };
    expect(surfaceOf(BASE)).toBe('MiniMaxH3Image');
    expect(surfaceOf({ ...BASE, gateRules: GATED })).not.toBe('MiniMaxH3Image');

    expect(getSurfaceStates('txt2img', BASE).compatibleSurfaces).toContain('MiniMaxH3Image');
    const gated = getSurfaceStates('txt2img', { ...BASE, gateRules: GATED });
    expect(gated.compatibleSurfaces).not.toContain('MiniMaxH3Image');
    expect(gated.hiddenSurfaces).toContain('MiniMaxH3Image');
  });
});

describe('ideogram.handler', () => {
  // The fork is on the version id: 4.5 is a fal API model.
  it('4.5 routes to fal with its own resolution and quality', async () => {
    const v45 = await dispatch({
      workflow: 'txt2img',
      ecosystem: 'Ideogram',
      prompt: 'a cat',
      seed: 42,
      model: 3375798,
      aspectRatio: '16:9',
      quality: 'high',
    });
    expect(firstInput(v45)).toMatchObject({
      engine: 'fal',
      model: 'ideogram45',
      operation: 'createImage',
      width: 2560,
      height: 1440,
      quality: 'high',
      enhancePrompt: false,
    });
  });

  it('4.6 routes to fal with very_low quality', async () => {
    const v46 = await dispatch({
      workflow: 'txt2img',
      ecosystem: 'Ideogram',
      prompt: 'a cat',
      seed: 42,
      model: 3480351,
      aspectRatio: '1:1',
      quality: 'very_low',
    });
    expect(firstInput(v46)).toMatchObject({
      engine: 'fal',
      model: 'ideogram46',
      operation: 'createImage',
      width: 2048,
      height: 2048,
      quality: 'very_low',
    });
  });

  it('4.6 transparent sends a transparent background with png output', async () => {
    const v46 = await dispatch({
      workflow: 'txt2img',
      ecosystem: 'Ideogram',
      prompt: 'a logo',
      seed: 42,
      model: 3480351,
      outputFormat: 'png',
      transparent: true,
    });
    expect(firstInput(v46)).toMatchObject({ background: 'transparent', outputFormat: 'png' });
  });

  it('4.6 drops transparent on jpeg output', async () => {
    const v46 = await dispatch({
      workflow: 'txt2img',
      ecosystem: 'Ideogram',
      prompt: 'a logo',
      seed: 42,
      model: 3480351,
      outputFormat: 'jpeg',
      transparent: true,
    });
    const input = firstInput(v46);
    expect(input).toMatchObject({ outputFormat: 'jpeg' });
    expect(input).not.toHaveProperty('background');
  });

  // ideogram46 rejects a background on high-precision edits.
  it('4.6 high-precision edit sends editPrecision and drops transparent', async () => {
    const edit = await dispatch({
      workflow: 'img2img:edit',
      ecosystem: 'Ideogram',
      prompt: 'a cat',
      seed: 42,
      model: 3480351,
      images: [IMAGE],
      editPrecision: 'high',
      transparent: true,
    });
    const input = firstInput(edit);
    expect(input).toMatchObject({ model: 'ideogram46', editPrecision: 'high' });
    expect(input).not.toHaveProperty('background');
  });

  // ideogram45 rejects very_low; a 4.6 pick carried onto 4.5 must not reach fal.
  it('corrects very_low to medium on 4.5', async () => {
    const v45 = await dispatch({
      workflow: 'txt2img',
      ecosystem: 'Ideogram',
      prompt: 'a cat',
      seed: 42,
      model: 3375798,
      quality: 'very_low',
    });
    expect(firstInput(v45)).toMatchObject({ model: 'ideogram45', quality: 'medium' });
  });

  // 4.0 generation is off and out of the locked version list, so a 4.0 request (a remix) is moved
  // to the default, 4.6, rather than sent to comfy.
  it('moves a 4.0 request to 4.6 on fal', async () => {
    const v40 = await dispatch({
      workflow: 'txt2img',
      ecosystem: 'Ideogram',
      prompt: 'a cat',
      seed: 42,
      model: 3246186,
    });
    expect(firstInput(v40)).toMatchObject({ engine: 'fal', model: 'ideogram46' });
  });

  it('edit sends imageSize auto and keeps image order', async () => {
    const edit = await dispatch({
      workflow: 'img2img:edit',
      ecosystem: 'Ideogram',
      prompt: 'a cat',
      seed: 42,
      images: [IMAGE, IMAGE2],
    });
    expect(firstInput(edit)).toMatchObject({
      engine: 'fal',
      operation: 'editImage',
      imageSize: 'auto',
      images: [IMAGE.url, IMAGE2.url],
    });
  });
});

describe('seedance.handler', () => {
  it('v2.5 flash sends its model and keeps a 30 s duration', async () => {
    const flash = await dispatch({
      workflow: 'txt2vid',
      ecosystem: 'Seedance',
      prompt: 'a fox in snow',
      seed: 42,
      model: 3480344,
      resolution: '480p',
      duration: 30,
    });
    expect(firstInput(flash)).toMatchObject({
      engine: 'seedance',
      model: 'v2.5-flash',
      resolution: '480p',
      duration: 30,
    });
  });
});

describe('hunyuan.handler', () => {
  // Unnamed, the orchestrator ran its own default build, so coverage on the site's default
  // decided nothing: every submit failed once that build lost coverage.
  it('names the ecosystem default model', async () => {
    const steps = await dispatch({ workflow: 'txt2vid', ecosystem: 'HyV1', prompt: 'a cat' });
    expect(firstInput(steps)).toMatchObject({
      engine: 'hunyuan',
      checkpointModel: 'urn:air:test:1313562',
    });
  });

  it('a saved fp8 selection still submits the default', async () => {
    const steps = await dispatch({
      workflow: 'txt2vid',
      ecosystem: 'HyV1',
      prompt: 'a cat',
      model: 1314512,
    });
    expect(firstInput(steps)).toMatchObject({ checkpointModel: 'urn:air:test:1313562' });
  });
});

describe('hi-dream-o1.handler', () => {
  // The orchestrator refuses any side past 2048.
  it('every preset, at every resolution, keeps each side within 64-2048 on a /64 grid', () => {
    const presets = Object.entries(hiDreamO1AspectRatiosByResolution).flatMap(([res, options]) =>
      options.map((o) => ({ res, ...o }))
    );
    expect(presets.length).toBeGreaterThan(0);
    for (const { res, label, width, height } of presets) {
      for (const side of [width, height]) {
        expect(side, `${res} ${label}`).toBeGreaterThanOrEqual(64);
        expect(side, `${res} ${label}`).toBeLessThanOrEqual(2048);
        expect(side % 64, `${res} ${label}`).toBe(0);
      }
    }
  });

  it('submits 2K 16:9 at 2048 × 1152', async () => {
    const steps = await dispatch({
      workflow: 'txt2img',
      ecosystem: 'HiDream-O1',
      prompt: 'a cat',
      resolution: '2K',
      aspectRatio: '16:9',
    });
    expect(firstInput(steps)).toMatchObject({ width: 2048, height: 1152 });
  });

  it('txt2img 1K is unchanged', async () => {
    const steps = await dispatch({
      workflow: 'txt2img',
      ecosystem: 'HiDream-O1',
      prompt: 'a cat',
      resolution: '1K',
      aspectRatio: '16:9',
    });
    expect(firstInput(steps)).toMatchObject({ width: 1408, height: 768 });
  });

  // A stale client still sending 1K is clamped to 2K, not refused.
  it('edit never submits 1K', async () => {
    const steps = await dispatch({
      workflow: 'img2img:edit',
      ecosystem: 'HiDream-O1',
      prompt: 'a cat',
      resolution: '1K',
      aspectRatio: '16:9',
      images: [IMAGE],
    });
    expect(firstInput(steps)).toMatchObject({
      operation: 'editImage',
      width: 2048,
      height: 1152,
    });
  });

  it('a saved 1K comes back on returning from edit to txt2img', () => {
    const store = generationHub.createStore({ ext: BASE });
    store.set(
      normalizeSelection({ workflow: 'txt2img', ecosystem: 'HiDream-O1', prompt: 'a cat' })
    );
    store.set({ resolution: '1K' });
    const resolution = () => (store.getSnapshot().state as { resolution?: string }).resolution;

    store.set({ workflow: 'img2img:edit' });
    expect(resolution()).toBe('2K');

    store.set({ workflow: 'txt2img' });
    expect(resolution()).toBe('1K');
  });
});

describe('wan.handler v2.1', () => {
  // Unnamed, text-to-video ran the orchestrator's 1.3B default, which is not enabled, so every
  // submit was refused; image-to-video's unnamed default only happened to be enabled.
  it('names the 14B text-to-video model', async () => {
    const steps = await dispatch({
      workflow: 'txt2vid',
      ecosystem: 'WanVideo14B_T2V',
      prompt: 'a cat',
    });
    expect(firstInput(steps)).toMatchObject({
      engine: 'wan',
      version: 'v2.1',
      diffusionModel: 'urn:air:test:1707796',
    });
  });

  it('names the 720p image-to-video model', async () => {
    const steps = await dispatch({
      workflow: 'img2vid',
      ecosystem: 'WanVideo14B_I2V_720p',
      prompt: 'a cat',
      resolution: '720p',
      images: [IMAGE],
    });
    expect(firstInput(steps)).toMatchObject({ diffusionModel: 'urn:air:test:1501344' });
  });

  it('names the 480p image-to-video model', async () => {
    const steps = await dispatch({
      workflow: 'img2vid',
      ecosystem: 'WanVideo14B_I2V_480p',
      prompt: 'a cat',
      resolution: '480p',
      images: [IMAGE],
    });
    expect(firstInput(steps)).toMatchObject({ diffusionModel: 'urn:air:test:1501125' });
  });
});

describe('wan-image.handler', () => {
  // The input has no aspect ratio field: an unmapped pick lands on its square default.
  it('sends the picked aspect ratio as a fal size preset', async () => {
    const steps = await dispatch({
      workflow: 'txt2img',
      ecosystem: 'WanImage27',
      prompt: 'a cat',
      aspectRatio: '16:9',
    });
    expect(firstInput(steps)).toMatchObject({
      engine: 'wan',
      version: 'v2.7',
      operation: 'createImage',
      imageSize: 'landscape_16_9',
    });
  });

  it('edit sends no size, since the ratio picker is hidden there', async () => {
    const steps = await dispatch({
      workflow: 'img2img:edit',
      ecosystem: 'WanImage27',
      prompt: 'a cat',
      images: [IMAGE],
    });
    const input = firstInput(steps) as Record<string, unknown>;
    expect(input).toMatchObject({ operation: 'editImage', images: [IMAGE.url] });
    expect(input.imageSize).toBeUndefined();
  });
});

describe('flux3-klein.handler', () => {
  it('the distilled model sends no steps, cfg or negative prompt', async () => {
    const steps = await dispatch({
      workflow: 'txt2img',
      ecosystem: 'Flux3Klein',
      prompt: 'a cat',
      negativePrompt: 'blurry',
    });
    const input = firstInput(steps) as Record<string, unknown>;
    expect(input).toMatchObject({
      engine: 'fal',
      model: 'flux3Klein',
      modelVersion: 'distilled',
      operation: 'createImage',
    });
    expect(input.steps).toBeUndefined();
    expect(input.cfgScale).toBeUndefined();
    expect(input.negativePrompt).toBeUndefined();
    expect(input.images).toBeUndefined();
  });

  it('base sends its steps, cfg and negative prompt', async () => {
    const steps = await dispatch({
      workflow: 'txt2img',
      ecosystem: 'Flux3Klein_base',
      prompt: 'a cat',
      negativePrompt: 'blurry',
      steps: 40,
      cfgScale: 4,
    });
    expect(firstInput(steps)).toMatchObject({
      modelVersion: 'base',
      steps: 40,
      cfgScale: 4,
      negativePrompt: 'blurry',
    });
  });

  it('reference images make it an edit', async () => {
    const steps = await dispatch({
      workflow: 'img2img:edit',
      ecosystem: 'Flux3Klein',
      prompt: 'a cat',
      images: [IMAGE, IMAGE2],
    });
    expect(firstInput(steps)).toMatchObject({
      operation: 'editImage',
      images: [IMAGE.url, IMAGE2.url],
    });
  });
});

describe('flux2-klein.handler', () => {
  it('9B runs on fal: 8 steps, no sampler, scheduler or negative prompt', async () => {
    const steps = await dispatch({
      workflow: 'txt2img',
      ecosystem: 'Flux2Klein_9B',
      prompt: 'a cat',
      negativePrompt: 'blurry',
    });
    const input = firstInput(steps) as Record<string, unknown>;
    expect(input).toMatchObject({ engine: 'flux2', model: 'klein', modelVersion: '9b', steps: 8 });
    expect(input.sampleMethod).toBeUndefined();
    expect(input.schedule).toBeUndefined();
    expect(input.negativePrompt).toBeUndefined();
  });

  it('9B sends the steps picked on its slider', async () => {
    const steps = await dispatch({
      workflow: 'txt2img',
      ecosystem: 'Flux2Klein_9B',
      prompt: 'a cat',
      steps: 6,
    });
    expect(firstInput(steps)).toMatchObject({ modelVersion: '9b', steps: 6 });
  });

  it('9B Base runs on fal: no sampler or scheduler, but its negative prompt and steps', async () => {
    const steps = await dispatch({
      workflow: 'txt2img',
      ecosystem: 'Flux2Klein_9B_base',
      prompt: 'a cat',
      negativePrompt: 'blurry',
      steps: 40,
    });
    const input = firstInput(steps) as Record<string, unknown>;
    expect(input).toMatchObject({ modelVersion: '9b-base', negativePrompt: 'blurry', steps: 40 });
    expect(input.sampleMethod).toBeUndefined();
    expect(input.schedule).toBeUndefined();
  });

  it('4B Base keeps its sd.cpp sampler and negative prompt', async () => {
    const steps = await dispatch({
      workflow: 'txt2img',
      ecosystem: 'Flux2Klein_4B_base',
      prompt: 'a cat',
      negativePrompt: 'blurry',
    });
    expect(firstInput(steps)).toMatchObject({
      modelVersion: '4b-base',
      sampleMethod: 'euler',
      schedule: 'simple',
      negativePrompt: 'blurry',
    });
  });
});

describe('moss-image.handler', () => {
  it('SFT pins its whole imageGen payload', async () => {
    const steps = await dispatch({
      workflow: 'txt2img',
      ecosystem: 'MossImage',
      prompt: 'a cat',
      negativePrompt: 'blurry',
      aspectRatio: '16:9',
      steps: 40,
      cfgScale: 4,
      sampler: 'dpmpp_2m',
      scheduler: 'sgm_uniform',
      seed: 42,
      quantity: 2,
      resources: [{ id: 111, baseModel: 'MOSS Image', model: { type: 'LORA' }, strength: 0.8 }],
    });
    expect(firstInput(steps)).toMatchObject({
      engine: 'comfy',
      ecosystem: 'mossImage',
      model: 'sft',
      operation: 'createImage',
      negativePrompt: 'blurry',
      width: 1344,
      height: 768,
      steps: 40,
      cfgScale: 4,
      sampler: 'dpmpp_2m',
      scheduler: 'sgm_uniform',
      seed: 42,
      quantity: 2,
    });
    expect((firstInput(steps) as { loras?: unknown }).loras).toEqual({ 'urn:air:test:111': 0.8 });
    expect(firstInput(steps)).toHaveProperty('diffusionModel', 'urn:air:test:3409867');
  });

  it('a creator checkpoint reaches the orchestrator as diffusionModel', async () => {
    const steps = await dispatch({
      workflow: 'txt2img',
      ecosystem: 'MossImage',
      prompt: 'a cat',
      model: { id: 424242, baseModel: 'MOSS Image', model: { type: 'Checkpoint' } },
    });
    expect(firstInput(steps)).toMatchObject({
      ecosystem: 'mossImage',
      model: 'sft',
      diffusionModel: 'urn:air:test:424242',
    });
  });

  // Turbo (DMD) LoRAs run at 8 steps, CFG 1; the floor sits below that for 4-step distills.
  it.each([8, 4])('SFT with a turbo LoRA reaches the orchestrator at %i steps', async (n) => {
    const steps = await dispatch({
      workflow: 'txt2img',
      ecosystem: 'MossImage',
      prompt: 'a cat',
      steps: n,
      cfgScale: 1,
      resources: [{ id: 111, baseModel: 'MOSS Image', model: { type: 'LORA' }, strength: 1 }],
    });
    expect(firstInput(steps)).toMatchObject({ model: 'sft', steps: n, cfgScale: 1 });
  });

  it('the Base version selects the base model and keeps the graph defaults', async () => {
    const steps = await dispatch({
      workflow: 'txt2img',
      ecosystem: 'MossImage',
      model: { id: 3409868, baseModel: 'MOSS Image' },
      prompt: 'a cat',
    });
    expect(firstInput(steps)).toMatchObject({
      ecosystem: 'mossImage',
      model: 'base',
      steps: 40,
      cfgScale: 3,
    });
    expect(firstInput(steps)).toHaveProperty('diffusionModel', 'urn:air:test:3409868');
  });

  // The user picked another file of the official version (docs/features/paid-model-loading.md,
  // "The user's pick"); `model` alone would load the default weights.
  it('the Base version pinned to another file sends that file as diffusionModel', async () => {
    const pinned = 'urn:air:mossimage:diffusionmodel:civitai:3005406@3409868+3301907';
    const steps = await dispatch({
      workflow: 'txt2img',
      ecosystem: 'MossImage',
      model: { id: 3409868, baseModel: 'MOSS Image' },
      prompt: 'a cat',
      airs: airMap(() => pinned),
    });
    expect(firstInput(steps)).toMatchObject({ model: 'base', diffusionModel: pinned });
  });
});

describe('the dispatcher itself', () => {
  // A new family added without a case arm must not fall through to whatever the switch
  // ends on. This string is the only thing standing between that and a silent mis-route.
  it('an unknown surface is a loud error, not a silent fallthrough', async () => {
    await expect(
      createFormGraphStepInput(
        {
          workflow: 'txt2img',
          surface: 'NotASurface',
          prompt: 'a cat',
          seed: 42,
        } as unknown as GenerationData,
        ctx
      )
    ).rejects.toThrow(/no handler for surface "NotASurface"/);
  });
});

/**
 * Payload assertions ported from the same deleted suite. Engine SELECTION is already covered
 * by `orchestrator/__tests__/form-graph-step-input.test.ts`; what that file does not pin is
 * what each handler actually puts in the step — the mapped literals, the lora shape, which
 * keys are deliberately absent. Those were the absolute half of the differential and they
 * outlive it.
 */
describe('the imageGen handlers pin their payloads, not just their engine', () => {
  it('flux ultra carries its aspect-ratio label and raw flag', async () => {
    const steps = await dispatch({
      workflow: 'txt2img',
      ecosystem: 'Flux1',
      prompt: 'a cat',
      seed: 42,
      model: 1088507,
      aspectRatio: '21:9',
      fluxUltraRaw: true,
    });
    expect(firstInput(steps)).toMatchObject({ model: 'ultra', aspectRatio: '21:9', raw: true });
  });

  it('the sdcpp route carries textual inversions as embeddings', async () => {
    const steps = await dispatch({
      workflow: 'txt2img',
      ecosystem: 'SD1',
      prompt: 'a cat',
      seed: 42,
      resources: [
        { id: 111, baseModel: 'SD 1.5', model: { type: 'LORA' }, strength: 0.8 },
        { id: 222, baseModel: 'SD 1.5', model: { type: 'TextualInversion' }, strength: 1 },
      ],
    });
    expect(firstInput(steps)).toMatchObject({
      engine: 'sdcpp',
      embeddings: ['urn:air:test:222'],
      loras: { 'urn:air:test:111': 0.8 },
    });
  });

  it('chroma pins its whole imageGen payload', async () => {
    const steps = await dispatch({
      workflow: 'txt2img',
      ecosystem: 'Chroma',
      prompt: 'a cat',
      seed: 42,
      quantity: 2,
      resources: [{ id: 111, baseModel: 'Chroma', model: { type: 'LORA' }, strength: 0.8 }],
    });
    expect(firstInput(steps)).toMatchObject({
      engine: 'comfy',
      ecosystem: 'chroma',
      operation: 'createImage',
      // the graph always supplies these, so the handler's own fallbacks never fire
      steps: 25,
      cfgScale: 3.5,
      quantity: 2,
    });
    // toEqual, not toMatchObject: a subset match would not see an extra key appear here
    expect((firstInput(steps) as { loras?: unknown }).loras).toEqual({ 'urn:air:test:111': 0.8 });
  });

  it('chroma drops a textual inversion rather than sending it as a lora', async () => {
    const steps = await dispatch({
      workflow: 'txt2img',
      ecosystem: 'Chroma',
      prompt: 'a cat',
      seed: 42,
      resources: [
        { id: 111, baseModel: 'Chroma', model: { type: 'LORA' }, strength: 0.8 },
        { id: 222, baseModel: 'Chroma', model: { type: 'TextualInversion' }, strength: 1 },
      ],
    });
    expect((firstInput(steps) as { loras?: unknown }).loras).toEqual({ 'urn:air:test:111': 0.8 });
    expect(firstInput(steps)).not.toHaveProperty('embeddings');
  });

  it('hidream sends its loras', async () => {
    const steps = await dispatch({
      workflow: 'txt2img',
      ecosystem: 'HiDream',
      prompt: 'a cat',
      seed: 42,
      model: 1772448,
      resources: [{ id: 321, baseModel: 'HiDream', model: { type: 'LORA' }, strength: 0.9 }],
    });
    expect((firstInput(steps) as { loras?: unknown }).loras).toEqual({ 'urn:air:test:321': 0.9 });
  });

  it('hidream sends variant and precision instead of a checkpoint AIR', async () => {
    const steps = await dispatch({
      workflow: 'txt2img',
      ecosystem: 'HiDream',
      prompt: 'a cat',
      seed: 42,
      model: 1768731,
    });
    expect(firstInput(steps)).toMatchObject({ variant: 'fast', precision: 'fp16' });
    expect(firstInput(steps)).not.toHaveProperty('model');
  });

  it('sdxl carries clipSkip', async () => {
    const steps = await dispatch({
      workflow: 'txt2img',
      ecosystem: 'SDXL',
      prompt: 'a cat',
      seed: 42,
      clipSkip: 3,
    });
    expect(firstInput(steps)).toMatchObject({ ecosystem: 'sdxl', clipSkip: 3 });
  });

  it('a textual inversion rides the comfy route, which carries embeddings', async () => {
    const steps = await dispatch({
      workflow: 'txt2img',
      ecosystem: 'SDXL',
      prompt: 'a cat',
      seed: 42,
      enhancedCompatibility: true,
      resources: [
        { id: 222, baseModel: 'SDXL 1.0', model: { type: 'TextualInversion' }, strength: 1 },
      ],
    });
    expect(firstInput(steps)).toMatchObject({
      engine: 'comfy',
      embeddings: ['urn:air:test:222'],
    });
  });

  // The surviving dispatcher suite covers the ControlNet case with enhancedCompatibility ON.
  // A controlnet has to force comfy with the flag OFF too, or it silently runs on a route
  // that cannot apply it.
  it('a controlnet forces the comfy engine even with enhancedCompatibility off', async () => {
    const steps = await dispatch({
      workflow: 'txt2img',
      ecosystem: 'SD1',
      prompt: 'a cat',
      seed: 42,
      controlNets: [{ preprocessor: 'canny', image: { url: 'https://example.com/cn.png' } }],
    });
    const gen = (steps as Array<{ $type: string; input: unknown }>).filter(
      (step) => step.$type === 'imageGen'
    );
    expect(gen).toHaveLength(1);
    expect(gen[0]!.input).toMatchObject({ engine: 'comfy' });
    expect(gen[0]!.input).toHaveProperty('controlNets');
  });

  it('nano banana standard is swapped for pro when editing', async () => {
    const steps = await dispatch({
      workflow: 'img2img:edit',
      ecosystem: 'NanoBanana',
      prompt: 'a cat',
      seed: 42,
      model: nanoBananaVersionIds.standard,
      images: [IMAGE],
    });
    expect(firstInput(steps)).toMatchObject({ engine: 'google', model: 'nano-banana-pro' });
  });

  it.each(['txt2img', 'img2img:edit'])('nano banana defaults to pro on %s', async (workflow) => {
    const steps = await dispatch({
      workflow,
      ecosystem: 'NanoBanana',
      prompt: 'a cat',
      seed: 42,
      ...(workflow === 'txt2img' ? {} : { images: [IMAGE] }),
    });
    expect(firstInput(steps)).toMatchObject({ engine: 'google', model: 'nano-banana-pro' });
  });

  it('nano banana standard still creates on txt2img', async () => {
    const steps = await dispatch({
      workflow: 'txt2img',
      ecosystem: 'NanoBanana',
      prompt: 'a cat',
      seed: 42,
      model: nanoBananaVersionIds.standard,
    });
    expect(firstInput(steps)).toMatchObject({
      engine: 'gemini',
      model: '2.5-flash',
      operation: 'createImage',
    });
  });

  describe('sd chained workflows', () => {
    type Step = { $type: string; input: Record<string, unknown>; metadata?: unknown };
    const SOURCE = { url: 'https://example.com/src.png', width: 1024, height: 1024 };
    const sdDispatch = async (input: Record<string, unknown>) =>
      (await dispatch({
        ecosystem: 'SDXL',
        prompt: 'a cat',
        seed: 42,
        model: 1,
        ...input,
      })) as Step[];

    it.each([
      ['txt2img:face-fix', { aspectRatio: '1:1' }],
      ['img2img:face-fix', { images: [SOURCE] }],
      ['img2img:hires-fix', { images: [SOURCE] }],
      ['img2img', { images: [SOURCE] }],
    ])(
      '%s sends the checkpoint, prompt and resources to every diffusion step',
      async (workflow, input) => {
        const steps = await sdDispatch({
          workflow,
          ...input,
          negativePrompt: 'blurry',
          sampler: 'Euler a',
          clipSkip: 3,
          denoise: 0.45,
          vae: { id: 333, baseModel: 'SDXL 1.0', model: { type: 'VAE' } },
          resources: [
            { id: 111, baseModel: 'SDXL 1.0', model: { type: 'LORA' }, strength: 0.8 },
            { id: 222, baseModel: 'SDXL 1.0', model: { type: 'TextualInversion' }, strength: 1 },
          ],
        });
        const diffusion = steps.filter((s) => s.$type !== 'imageUpscaler');
        expect(diffusion.length).toBeGreaterThan(0);
        for (const step of diffusion) {
          expect(step.input).toMatchObject({
            checkpointModel: 'urn:air:test:1',
            vaeModel: 'urn:air:test:333',
            prompt: 'a cat',
            negativePrompt: 'blurry',
            sampler: 'euler_ancestral',
            scheduler: 'normal',
            clipSkip: 3,
            embeddings: ['urn:air:test:222'],
          });
          // Exact: an embedding or a stray resource must not ride along as a LoRA.
          expect(step.input.loras).toEqual({ 'urn:air:test:111': 0.8 });
          if (step.$type === 'imageFaceFix' || step.input.operation === 'createVariant')
            expect(step.input.strength).toBe(0.45);
        }
      }
    );

    it('img2img is one createVariant at the source size', async () => {
      const steps = await sdDispatch({ workflow: 'img2img', images: [SOURCE], denoise: 0.6 });
      expect(steps).toHaveLength(1);
      expect(steps[0]).toMatchObject({
        $type: 'imageGen',
        input: {
          engine: 'comfy',
          ecosystem: 'sdxl',
          operation: 'createVariant',
          image: SOURCE.url,
          width: 1024,
          height: 1024,
          strength: 0.6,
        },
      });
    });

    it('face fix on an image is one imageFaceFix step carrying denoise as strength', async () => {
      const steps = await sdDispatch({
        workflow: 'img2img:face-fix',
        images: [SOURCE],
        denoise: 0.4,
        quantity: 2,
      });
      expect(steps).toHaveLength(1);
      expect(steps[0]).toMatchObject({
        $type: 'imageFaceFix',
        input: { image: SOURCE.url, strength: 0.4, quantity: 2, seed: 42 },
      });
    });

    // Each requested image returns its base and its fixed image, as the Comfy templates did (#11640 hid the base).
    it('txt2img face fix shows the generated images and fixes each from its own output', async () => {
      const steps = await sdDispatch({
        workflow: 'txt2img:face-fix',
        aspectRatio: '1:1',
        quantity: 2,
      });
      expect(steps.map((s) => s.$type)).toEqual(['imageGen', 'imageFaceFix', 'imageFaceFix']);
      expect(steps[0]).toMatchObject({ input: { operation: 'createImage', quantity: 2 } });
      expect(steps[0]!.metadata).toBeUndefined();
      expect(steps[1]!.input).toMatchObject({
        image: { $ref: '$0', path: 'output.images[0].url' },
        seed: 42,
        quantity: 1,
      });
      expect(steps[2]!.input).toMatchObject({
        image: { $ref: '$0', path: 'output.images[1].url' },
        seed: 43,
      });
    });

    it('hires upscales then re-diffuses at the upscaled size, hiding the upscale', async () => {
      const steps = await sdDispatch({ workflow: 'img2img:hires-fix', images: [SOURCE] });
      expect(steps.map((s) => s.$type)).toEqual(['imageUpscaler', 'imageGen']);
      expect(steps[0]).toMatchObject({
        input: { engine: 'comfy', image: SOURCE.url, scale: 1.5 },
        metadata: { suppressOutput: true },
      });
      expect(steps[1]!.input).toMatchObject({
        operation: 'createVariant',
        image: { $ref: '$0', path: 'output.blob.url' },
        width: 1536,
        height: 1536,
      });
    });

    it('hires keeps a non-square source in proportion', async () => {
      const wide = { url: SOURCE.url, width: 1024, height: 768 };
      const steps = await sdDispatch({ workflow: 'img2img:hires-fix', images: [wide] });
      expect(steps[0]!.input).toMatchObject({ scale: 1.5 });
      expect(steps[1]!.input).toMatchObject({ width: 1536, height: 1152 });
    });

    it('txt2img hires shows the generated images, then upscales and re-diffuses each', async () => {
      const steps = await sdDispatch({
        workflow: 'txt2img:hires-fix',
        aspectRatio: '1:1',
        quantity: 2,
      });
      expect(steps.map((s) => s.$type)).toEqual([
        'imageGen',
        'imageUpscaler',
        'imageGen',
        'imageUpscaler',
        'imageGen',
      ]);
      expect(steps[0]!.metadata).toBeUndefined();
      expect(steps[0]!.input).toMatchObject({ width: 1024, height: 1024 });
      expect(steps[3]).toMatchObject({
        input: { image: { $ref: '$0', path: 'output.images[1].url' }, scale: 1.5 },
        metadata: { suppressOutput: true },
      });
      expect(steps[4]!.input).toMatchObject({
        operation: 'createVariant',
        image: { $ref: '$3', path: 'output.blob.url' },
        width: 1536,
        height: 1536,
        seed: 43,
        quantity: 1,
      });
    });

    it.each([
      ['txt2img:hires-fix', { aspectRatio: '1:1' }],
      ['img2img:hires-fix', { images: [SOURCE] }],
    ])(
      '%s sends a non-member the chosen format only on the steps not marked suppressOutput',
      async (workflow, input) => {
        const steps = await sdDispatch({ workflow, ...input, quantity: 2, outputFormat: 'png' });
        const isHidden = (step: Step) =>
          (step.metadata as { suppressOutput?: boolean })?.suppressOutput === true;
        for (const step of steps)
          expect(step.input.outputFormat).toBe(isHidden(step) ? 'jpeg' : 'png');
        expect(steps.some(isHidden)).toBe(true);
        expect(steps.some((s) => s.input.outputFormat === 'png')).toBe(true);
      }
    );

    it('a member keeps the chosen format on every hires step, hidden ones included', async () => {
      const steps = await sdDispatch({
        workflow: 'txt2img:hires-fix',
        aspectRatio: '1:1',
        quantity: 2,
        outputFormat: 'png',
        isMember: true,
      });
      expect(steps.map((s) => s.input.outputFormat)).toEqual(['png', 'png', 'png', 'png', 'png']);
    });

    // The orchestrator refuses a createVariant size that is not a multiple of 16.
    it.each([
      ['img2img', 1008, 752],
      ['img2img:hires-fix', 1504, 1120],
    ])('%s on a 1000x750 source asks createVariant for multiples of 16', async (workflow, w, h) => {
      const odd = { url: SOURCE.url, width: 1000, height: 750 };
      const steps = await sdDispatch({ workflow, images: [odd] });
      expect(steps.at(-1)!.input).toMatchObject({
        operation: 'createVariant',
        width: w,
        height: h,
      });
    });

    it('hires never asks createVariant for more than 3840 per side', async () => {
      const big = { url: SOURCE.url, width: 3600, height: 2400 };
      const steps = await sdDispatch({ workflow: 'img2img:hires-fix', images: [big] });
      const { width, height } = steps[1]!.input as { width: number; height: number };
      expect(Math.max(width, height)).toBeLessThanOrEqual(3840);
    });
  });

  // The emitted model literal, not just the engine: a version-id-to-model mapping both
  // lanes got wrong would have passed the old differential.
  it.each([
    { versionId: openaiVersionIds['v2.5-flare'], model: 'gpt-image-2.5-flare' },
    { versionId: openaiVersionIds['v2.5-sunburst'], model: 'gpt-image-2.5-sunburst' },
  ])('openai $model resolves from its version id', async ({ versionId, model }) => {
    const steps = await dispatch({
      workflow: 'txt2img',
      ecosystem: 'OpenAI',
      prompt: 'a cat',
      seed: 42,
      model: versionId,
    });
    expect(steps).toHaveLength(1);
    expect(firstInput(steps)).toMatchObject({
      engine: 'openai',
      model,
      operation: 'createImage',
    });
  });

  // Retired versions (gpt-image-1, 1.5 and 2) fall back to the default build.
  it.each([1733399, 2512167, 2880272])(
    'a request carrying retired version %i is sent as gpt-image-2.5-flare',
    async (model) => {
      const steps = await dispatch({
        workflow: 'txt2img',
        ecosystem: 'OpenAI',
        prompt: 'a cat',
        seed: 42,
        model,
        transparent: true,
      });
      const input = firstInput(steps);
      expect(input).toMatchObject({
        engine: 'openai',
        model: 'gpt-image-2.5-flare',
        operation: 'createImage',
      });
      expect(input).not.toHaveProperty('background');
    }
  );
});

describe('qwen 2.1', () => {
  it('creates 2K images through comfy with release-specific LoRAs', async () => {
    const steps = await dispatch({
      workflow: 'txt2img',
      ecosystem: 'Qwen21',
      prompt: 'a teapot',
      seed: 42,
      resolution: '2K',
      aspectRatio: '16:9',
      cfgScale: 2.5,
      steps: 37,
      outputFormat: 'png',
      images: [IMAGE],
      resources: [{ id: 135, baseModel: 'Qwen 2.1', model: { type: 'LORA' }, strength: 0.6 }],
    });
    expect(steps).toHaveLength(1);
    expect(firstInput(steps)).toMatchObject({
      engine: 'comfy',
      ecosystem: 'qwen',
      model: '2.1',
      operation: 'createImage',
      width: 2048,
      height: 1152,
      cfgScale: 2.5,
      steps: 37,
      sampler: 'euler',
      scheduler: 'simple',
      outputFormat: 'png',
      loras: { 'urn:air:test:135': 0.6 },
    });
    expect(firstInput(steps)).not.toHaveProperty('images');
    expect(firstInput(steps)).not.toHaveProperty('resolution');
    // The hosted default is what `model: '2.1'` already means to the orchestrator.
    expect(firstInput(steps)).toHaveProperty('diffusionModel', 'urn:air:test:3352534');
  });

  it('sends ten references and resolution without read-only edit dimensions', async () => {
    const images = Array.from({ length: 10 }, (_, i) => ({
      ...IMAGE,
      url: `https://example.com/${i}.png`,
    }));
    const steps = await dispatch({
      workflow: 'img2img:edit',
      ecosystem: 'Qwen21',
      prompt: 'a teapot',
      seed: 42,
      resolution: '2K',
      aspectRatio: '16:9',
      images,
    });
    expect(steps).toHaveLength(1);
    expect(firstInput(steps)).toMatchObject({
      engine: 'comfy',
      ecosystem: 'qwen',
      model: '2.1',
      operation: 'editImage',
      resolution: 2048,
      cfgScale: 1,
      steps: 25,
      images: images.map((image) => image.url),
    });
    expect(firstInput(steps)).not.toHaveProperty('width');
    expect(firstInput(steps)).not.toHaveProperty('height');
    expect(firstInput(steps)).toHaveProperty('diffusionModel', 'urn:air:test:3352534');
  });

  // Fed straight to the dispatcher, bypassing `parse`: the picker is model-locked, so the
  // graph substitutes any other checkpoint back to the default and no parsed input can reach
  // this branch. Without it the suite cannot tell "omitted for the default" from "never sent".
  it('names a non-default checkpoint as diffusionModel', async () => {
    const data = {
      workflow: 'txt2img',
      surface: 'Qwen21',
      baseModel: 'Qwen 2.1',
      prompt: 'a teapot',
      seed: 42,
      resolution: '1K',
      aspectRatio: { value: '1:1', width: 1024, height: 1024 },
      model: { id: 424242, baseModel: 'Qwen 2.1', model: { type: 'Checkpoint' } },
    } as unknown as GenerationData;

    const steps = await createFormGraphStepInput(data, ctx);
    expect(firstInput(steps)).toMatchObject({ diffusionModel: 'urn:air:test:424242' });
  });

  it.each(['txt2img', 'img2img:edit'])(
    'runs Qwen 2.1 Turbo as the 2.1-turbo build, with its checkpoint, for %s',
    async (workflow) => {
      const steps = await dispatch({
        workflow,
        baseModel: 'Qwen 2.1 Turbo',
        prompt: 'a teapot',
        seed: 42,
        aspectRatio: '1:1',
        images: [IMAGE],
        cfgScale: 1.5,
      });
      expect(firstInput(steps)).toMatchObject({
        engine: 'comfy',
        ecosystem: 'qwen',
        model: '2.1-turbo',
        cfgScale: 1.5,
        diffusionModel: expect.stringMatching(/^urn:air:/),
      });
    }
  );
});

describe('wan v2.2', () => {
  it('emits videoGen + interpolation on the multi-step path', async () => {
    wan22MultiStep = true;
    try {
      const steps = await dispatch({
        workflow: 'txt2vid',
        ecosystem: 'WanVideo-22-T2V-A14B',
        prompt: 'a cat',
        seed: 42,
        shift: 10,
      });
      expect((steps as Array<{ $type: string }>).map((step) => step.$type)).toEqual([
        'videoGen',
        'videoInterpolation',
      ]);
      // main's FAL migration pinned these alongside the step shape: the move was ONTO
      // comfy at a reduced frame rate, with interpolation making up the difference.
      expect(firstInput(steps)).toMatchObject({ provider: 'comfy', fps: 12 });
    } finally {
      wan22MultiStep = false;
    }
  });
});

// A picked file (a pinned `+<fileId>` AIR) goes out as diffusionModel on handlers that otherwise
// name a hosted build; with no pick they send none (docs/features/paid-model-loading.md, "The user's pick").
describe('a picked file on a build-naming handler', () => {
  const pinned = airMap((id) => `urn:air:test:checkpoint:civitai:1@${id}+77`);
  const unpinned = airMap((id) => `urn:air:test:checkpoint:civitai:1@${id}`);
  const ar = { value: '1:1', width: 1024, height: 1024 };

  it.each([
    [
      'Krea 2 official',
      {
        workflow: 'txt2img',
        ecosystem: 'Krea2',
        prompt: 'a cat',
        model: { id: 3072332, baseModel: 'Krea 2 Turbo' },
      },
    ],
    [
      'Qwen 2.1 default',
      {
        workflow: 'txt2img',
        ecosystem: 'Qwen21',
        prompt: 'a cat',
        resolution: '1K',
        aspectRatio: ar,
      },
    ],
    ['Boogu', { workflow: 'txt2img', ecosystem: 'Boogu', prompt: 'a cat' }],
    ['Ernie', { workflow: 'txt2img', ecosystem: 'Ernie', prompt: 'a cat', aspectRatio: ar }],
    ['Lens', { workflow: 'txt2img', ecosystem: 'Lens', prompt: 'a cat', aspectRatio: ar }],
    ['LTXV 2.3', { workflow: 'txt2vid', ecosystem: 'LTXV23', prompt: 'a cat' }],
    ['LTXV 2.5', { workflow: 'txt2vid', ecosystem: 'LTXV25', prompt: 'a cat' }],
    [
      'LTXV 2.5 first-last frame',
      {
        workflow: 'img2vid:first-last',
        ecosystem: 'LTXV25',
        prompt: 'a cat',
        images: [IMAGE, IMAGE2],
      },
    ],
  ])('%s sends the checkpoint, picked file or not', async (_, input) => {
    const withPick = await dispatch({ ...input, airs: pinned });
    expect(firstInput(withPick)).toMatchObject({ diffusionModel: expect.stringMatching(/\+77$/) });

    const withoutPick = await dispatch({ ...input, airs: unpinned });
    expect(firstInput(withoutPick)).toMatchObject({
      diffusionModel: expect.stringMatching(/@\d+$/),
    });
  });
});

describe('versionIdsInStepInputs, on what each handler sends', () => {
  // A pick applies only where a step input names the checkpoint; elsewhere the version names a
  // build or a provider model, and nothing on the wire would carry the picked file.
  async function usesCheckpoint(input: Record<string, unknown>) {
    const selection = normalizeSelection(input);
    const parsed = generationHub.parse(selection, BASE);
    if (!parsed.success) throw new Error(`parse failed: ${JSON.stringify(parsed.errors)}`);
    const data = parsed.data as GenerationData & { surface?: string; model?: { id: number } };
    expect(data.surface).toBe(getSurfaceKeyFor(selection.baseModel as string | undefined));
    if (input.model) expect(data.model?.id).toBe((input.model as { id: number }).id);
    // Every version resolves to a civitai AIR, as the orchestrator echoes the step input back.
    const air = (id: number) => `urn:air:sdxl:checkpoint:civitai:1@${id}`;
    const steps = await createFormGraphStepInput(data, {
      ...ctx,
      airs: airMap(air),
    } as unknown as GenerationHandlerCtx);
    return versionIdsInStepInputs(steps).has(data.model?.id ?? 0);
  }

  it.each([
    ['SDXL', { workflow: 'txt2img', ecosystem: 'SDXL' }],
    ['Flux.1', { workflow: 'txt2img', ecosystem: 'Flux1' }],
    ['Qwen 2.1', { workflow: 'txt2img', ecosystem: 'Qwen21' }],
    ['Wan 2.1', { workflow: 'txt2vid', ecosystem: 'WanVideo14B_T2V' }],
    ['MiniMax H3 comfy', { workflow: 'txt2vid', ecosystem: 'MiniMaxH3' }],
  ])('applies on %s, whose job loads the checkpoint', async (_, input) => {
    expect(await usesCheckpoint({ prompt: 'a cat', ...input })).toBe(true);
  });

  it.each([
    ['Qwen', { workflow: 'txt2img', ecosystem: 'Qwen' }],
    ['Flux.2 Klein 9B', { workflow: 'txt2img', ecosystem: 'Flux2Klein_9B' }],
    ['Flux.3 Klein', { workflow: 'txt2img', ecosystem: 'Flux3Klein' }],
    ['LTXV2', { workflow: 'txt2vid', ecosystem: 'LTXV2' }],
    ['Ideogram', { workflow: 'txt2img', ecosystem: 'Ideogram' }],
    ['YuE2', { workflow: 'txt2music', ecosystem: 'YuE2' }],
    ['MiniMax Music 3', { workflow: 'txt2music', ecosystem: 'MiniMaxMusic3' }],
    ['MiniMax H3 api', { workflow: 'txt2vid', ecosystem: 'MiniMaxH3', model: { id: 3183239 } }],
  ])('does not apply on %s, whose job never loads the checkpoint', async (_, input) => {
    expect(await usesCheckpoint({ prompt: 'a cat', ...input })).toBe(false);
  });
});

// dbMock is imported for its module-level effect (the Prisma stub); reference it so the
// import survives organize-imports.
void dbMock;
