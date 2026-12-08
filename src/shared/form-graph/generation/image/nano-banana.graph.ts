import { z } from 'zod';
import { branch, defFamily, defineGraph } from 'form-graph';
import { checkpointDef } from '../checkpoint';
import {
  optionFallback,
  img2imgImages,
  SEED,
  aspectRatioDef,
  boolDef,
  enumDef,
  transparentDef,
  type AspectRatioOption,
} from '../defs';
import { versionModeOf, familyScope, makeTextBlock, type FamilyExt } from '../shared';

/**
 * Nano Banana (standard / pro / v2 / v2 lite). Modes by version id: standard is
 * seed-only, pro adds
 * negative prompt + resolution tiers, v2 swaps the negative prompt for a
 * web-search toggle, v2 lite is aspect ratio + seed at 1K. v2.1 keeps the
 * resolution tiers, takes no seed or web search, and adds the extreme ratios.
 * v3 adds 8K, up to 14 images, a transparent background and a thinking level,
 * and drops 9:21.
 */

export type NanoBananaMode = 'standard' | 'pro' | 'v2' | 'v2lite' | 'v21' | 'v3';

export const nanoBananaVersionIds = {
  standard: 2154472,
  pro: 2436219,
  v2: 2725610,
  v2lite: 3086021,
  v21: 3390330,
  v3: 3507276,
} as const;

/** One lookup for the graph AND the handler — the lanes cannot drift. */
export const nanoBananaModeOf = versionModeOf(nanoBananaVersionIds, 'standard');

const nanoBananaModeVersionOptions = [
  { label: 'Standard', value: nanoBananaVersionIds.standard },
  { label: 'Pro', value: nanoBananaVersionIds.pro },
  { label: 'V2', value: nanoBananaVersionIds.v2 },
  { label: 'V2 Lite', value: nanoBananaVersionIds.v2lite },
  { label: 'V2.1', value: nanoBananaVersionIds.v21 },
  { label: 'V3', value: nanoBananaVersionIds.v3 },
];

/** The 1K sizes. */
export const nanoBananaBaseAspectRatios: AspectRatioOption[] = [
  { label: '21:9', value: '21:9', width: 2520, height: 1080 },
  { label: '16:9', value: '16:9', width: 1920, height: 1080 },
  { label: '3:2', value: '3:2', width: 1620, height: 1080 },
  { label: '4:3', value: '4:3', width: 1440, height: 1080 },
  { label: '5:4', value: '5:4', width: 1350, height: 1080 },
  { label: '1:1', value: '1:1', width: 1024, height: 1024 },
  { label: '4:5', value: '4:5', width: 1080, height: 1350 },
  { label: '3:4', value: '3:4', width: 1080, height: 1440 },
  { label: '2:3', value: '2:3', width: 1080, height: 1620 },
  { label: '9:16', value: '9:16', width: 1080, height: 1920 },
];

/** v2.1 adds the extreme ratios at either end, on the same 1080 short side. */
const nanoBanana21AspectRatios: AspectRatioOption[] = [
  { label: '8:1', value: '8:1', width: 8640, height: 1080 },
  { label: '4:1', value: '4:1', width: 4320, height: 1080 },
  ...nanoBananaBaseAspectRatios,
  { label: '9:21', value: '9:21', width: 1080, height: 2520 },
  { label: '1:4', value: '1:4', width: 1080, height: 4320 },
  { label: '1:8', value: '1:8', width: 1080, height: 8640 },
];

const nanoBanana3AspectRatios = nanoBanana21AspectRatios.filter((ar) => ar.value !== '9:21');

const nanoBananaPriorityRatios = ['16:9', '4:3', '1:1', '3:4', '9:16'];

const resolutionOptions = ['1K', '2K', '4K'] as const;

const resolution3Options = ['1K', '2K', '4K', '8K'] as const;

const resolutionMultiplier: Record<string, number> = { '1K': 1, '2K': 2, '4K': 4, '8K': 8 };

function getNanoBananaAspectRatios(
  resolution: string,
  base: AspectRatioOption[] = nanoBananaBaseAspectRatios
): AspectRatioOption[] {
  const multiplier = resolutionMultiplier[resolution] ?? 1;
  return base.map((ar) => ({
    ...ar,
    width: ar.width * multiplier,
    height: ar.height * multiplier,
  }));
}

type NanoBananaModeExt = FamilyExt & { model?: unknown; outputFormat?: string };

const RESOLUTION = {
  input: z.enum(resolutionOptions).optional(),
  output: z.enum(resolutionOptions),
  default: '1K' as (typeof resolutionOptions)[number],
  correct: optionFallback(resolutionOptions, '1K' as (typeof resolutionOptions)[number]),
  meta: { options: resolutionOptions.map((r) => ({ label: r, value: r })) },
};

const RESOLUTION3 = {
  input: z.enum(resolution3Options).optional(),
  output: z.enum(resolution3Options),
  default: '1K' as (typeof resolution3Options)[number],
  correct: optionFallback(resolution3Options, '1K' as (typeof resolution3Options)[number]),
  meta: { options: resolution3Options.map((r) => ({ label: r, value: r })) },
};

/** `high` matches Google's own default. */
const THINKING_LEVEL = enumDef({
  options: [
    { label: 'Minimal', value: 'minimal' },
    { label: 'Medium', value: 'medium' },
    { label: 'High', value: 'high' },
  ],
  default: 'high',
});

/** Aspect-ratio dims scale with the resolution tier; memoize per key. */
const AR = defFamily((resolution: string) =>
  aspectRatioDef({
    options: getNanoBananaAspectRatios(resolution),
    default: '1:1',
    priorityOptions: nanoBananaPriorityRatios,
  })
);

const AR21 = defFamily((resolution: string) =>
  aspectRatioDef({
    options: getNanoBananaAspectRatios(resolution, nanoBanana21AspectRatios),
    default: '1:1',
    priorityOptions: nanoBananaPriorityRatios,
  })
);

const AR3 = defFamily((resolution: string) =>
  aspectRatioDef({
    options: getNanoBananaAspectRatios(resolution, nanoBanana3AspectRatios),
    default: '1:1',
    priorityOptions: nanoBananaPriorityRatios,
  })
);

const standard = defineGraph<NanoBananaModeExt>().field('seed', SEED);

const pro = defineGraph<NanoBananaModeExt>()
  .field('resolution', RESOLUTION)
  .field('aspectRatio', ({ resolution }) => AR(resolution))
  .field('seed', SEED);

const v2 = defineGraph<NanoBananaModeExt>()
  .field('resolution', RESOLUTION)
  .field('aspectRatio', ({ resolution }) => AR(resolution))
  .field('enableWebSearch', boolDef(false))
  .field('seed', SEED);

const v2lite = defineGraph<NanoBananaModeExt>()
  .field(
    'aspectRatio',
    aspectRatioDef({
      options: nanoBananaBaseAspectRatios,
      default: '1:1',
      priorityOptions: nanoBananaPriorityRatios,
    })
  )
  .field('seed', SEED);

const v21 = defineGraph<NanoBananaModeExt>()
  .field('resolution', RESOLUTION)
  .field('aspectRatio', ({ resolution }) => AR21(resolution));

const v3 = defineGraph<NanoBananaModeExt>()
  .field('resolution', RESOLUTION3)
  .field('aspectRatio', ({ resolution }) => AR3(resolution))
  .field('transparent', transparentDef)
  .field('thinkingMode', THINKING_LEVEL);

/** Tagged: the picked key is stamped into state as `nanoBananaMode`. */
const modes = branch('nanoBananaMode', (ext: NanoBananaModeExt) => nanoBananaModeOf(ext.model), {
  standard,
  pro,
  v2,
  v2lite,
  v21,
  v3,
});

export const nanoBanana = defineGraph<FamilyExt>({ scope: familyScope })
  .field('model', ({ _ext }) => {
    // Standard (Gemini 2.5 Flash) only creates; the orchestrator retired its edit operation.
    const edits = !_ext.workflow.startsWith('txt');
    return checkpointDef({
      ecosystem: _ext.ecosystem,
      workflow: _ext.workflow,
      ext: _ext,
      versions: {
        options: edits
          ? nanoBananaModeVersionOptions.filter((o) => o.value !== nanoBananaVersionIds.standard)
          : nanoBananaModeVersionOptions,
      },
    });
  })
  .field('images', (bag) =>
    img2imgImages({ max: nanoBananaModeOf(bag.model) === 'v3' ? 14 : 7 })(bag)
  )
  .use(modes)
  // negativePrompt exists only in pro mode; its in-branch snippet
  // registration never fires
  .use(
    makeTextBlock({
      negativePrompt: (ext) => nanoBananaModeOf(ext.model) === 'pro',
      negativePromptRegistersTarget: false,
    })
  );

export { nanoBananaModeVersionOptions };
