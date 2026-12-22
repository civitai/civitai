import { z } from 'zod';
import { branch, defFamily, defineGraph } from 'form-graph';
import { isWorkflowOrVariant } from '~/shared/generation/config/workflows';
import {
  getAspectRatioOptions,
  type GenerationAspectRatio,
} from '~/shared/constants/generation.constants';
import { flux3VideoVersionIds } from '~/shared/generation/version-ids';
import { checkpointDef } from '../checkpoint';
import {
  aspectRatioDef,
  boolDef,
  enumDef,
  imageEntryListDef,
  imagesDef,
  SEED,
  sliderDef,
  workflowScoped,
  type ImageEntryValue,
  type ResourceData,
} from '../defs';
import { familyScope, promptOnlyTextBlock, versionModeOf, type FamilyExt } from '../shared';

export { flux3VideoVersionIds };

export const FLUX3_KEYFRAMES_WORKFLOW = 'img2vid:keyframes';
export const FLUX3_KEYFRAMES_LIMIT = 10;
export const FLUX3_VIDEO_FPS = 24;

const FLUX31_REFERENCES_LIMIT = 8;

export type Flux3VideoVersion = 'v3' | 'max' | 'v31';

export const flux3VideoVersionOf = versionModeOf<Flux3VideoVersion>(
  {
    v3: flux3VideoVersionIds['v3.0'],
    max: flux3VideoVersionIds['v3.0-max'],
    v31: flux3VideoVersionIds['v3.1'],
  },
  'v3'
);

const V3_OPTION = { label: 'v3.0', value: flux3VideoVersionIds['v3.0'] };
const MAX_OPTION = { label: 'v3.0 Max', value: flux3VideoVersionIds['v3.0-max'] };
const V31_OPTION = { label: 'v3.1', value: flux3VideoVersionIds['v3.1'] };

/**
 * Enforced, not just a filter: the locked picker swaps any version outside the list for
 * `defaultModelId`, or for the ecosystem default when that one is gated, which the handler refuses.
 */
function flux3VideoVersionsFor(workflow: string) {
  if (workflow === FLUX3_KEYFRAMES_WORKFLOW)
    return { options: [MAX_OPTION], defaultModelId: MAX_OPTION.value };
  if (workflow === 'img2vid:ref2vid')
    return { options: [V31_OPTION], defaultModelId: V31_OPTION.value };
  if (workflow === 'img2vid:first-last')
    return { options: [V3_OPTION, MAX_OPTION], defaultModelId: V3_OPTION.value };
  return { options: [V3_OPTION, MAX_OPTION, V31_OPTION], defaultModelId: V3_OPTION.value };
}

const flux3VideoAspectRatioList: GenerationAspectRatio[] = [
  '21:9',
  '16:9',
  '4:3',
  '1:1',
  '3:4',
  '9:16',
];

const flux3VideoResolutions = [
  { label: '720p', value: '720p' },
  { label: '1080p', value: '1080p' },
] as const;

const flux31Resolutions = [
  ...flux3VideoResolutions,
  { label: '1440p', value: '1440p' },
  { label: '2160p', value: '2160p' },
] as const;

const flux3MaxReasoningLevels = [
  { label: 'Low', value: 'low' },
  { label: 'High', value: 'high' },
] as const;

const AR = defFamily((resolution: string) =>
  aspectRatioDef({
    options: getAspectRatioOptions(resolution, flux3VideoAspectRatioList),
    default: '16:9',
  })
);

const firstLastFrames = () =>
  imagesDef({
    slots: [{ label: 'First Frame', required: true }, { label: 'Last Frame (optional)' }],
    warnOnMissingAiMetadata: true,
  });

export type Flux3KeyframeEntry = ImageEntryValue<{ frameIndex: z.ZodNumber }>;

const keyframesBase = imageEntryListDef({
  fields: { frameIndex: z.number().int().min(0) },
  defaults: { frameIndex: 0 },
  limit: FLUX3_KEYFRAMES_LIMIT,
  min: 1,
  noun: { one: 'keyframe', many: 'keyframes' },
  refinements: [
    [
      (entries) => new Set(entries.map((e) => e.frameIndex)).size === entries.length,
      'Each keyframe needs its own frame',
    ],
  ],
  meta: { fps: FLUX3_VIDEO_FPS },
});

/**
 * Spread from `keyframesBase` so the schemas keep one identity across passes (the store reports a
 * field that mints new ones). A clamp that lands on a taken frame is left to the uniqueness check,
 * whose error the input renders.
 */
const keyframesDef = (maxFrame: number) => ({
  ...keyframesBase,
  correct: (value: Flux3KeyframeEntry[] | undefined) => {
    const capped = keyframesBase.correct(value);
    const entries = capped?.value ?? value;
    if (!entries) return undefined;
    const clamped = entries.map((e) =>
      e.frameIndex > maxFrame ? { ...e, frameIndex: maxFrame } : e
    );
    if (clamped.some((e, i) => e !== entries[i]))
      return { value: clamped, reason: capped?.reason ?? 'frame_out_of_range' };
    return capped;
  },
  meta: { ...keyframesBase.meta, maxFrame },
});

type Flux3VideoExt = FamilyExt & { model?: ResourceData };

const v3 = defineGraph<Flux3VideoExt>()
  .field(
    'images',
    workflowScoped(({ _ext }) =>
      isWorkflowOrVariant(_ext.workflow, 'img2vid') ? firstLastFrames() : null
    )
  )
  .field('draft', boolDef(false))
  .field('resolution', enumDef({ options: flux3VideoResolutions, default: '720p' }))
  .field('aspectRatio', ({ resolution, _ext }) =>
    _ext.workflow === 'txt2vid' ? AR(resolution ?? '720p') : null
  )
  .field('duration', sliderDef({ min: 4, max: 20, default: 5 }))
  .field('generateAudio', { ...boolDef(false), scope: 'v3' })
  .use(promptOnlyTextBlock);

const max = defineGraph<Flux3VideoExt>()
  .field(
    'images',
    workflowScoped(({ _ext }) =>
      isWorkflowOrVariant(_ext.workflow, 'img2vid') ? firstLastFrames() : null
    )
  )
  .field('resolution', enumDef({ options: flux3VideoResolutions, default: '720p' }))
  .field('aspectRatio', ({ resolution, _ext }) =>
    _ext.workflow === 'txt2vid' ? AR(resolution ?? '720p') : null
  )
  .field('duration', sliderDef({ min: 5, max: 20, default: 5 }))
  .field(
    'keyframes',
    workflowScoped(({ duration, _ext }) =>
      _ext.workflow === FLUX3_KEYFRAMES_WORKFLOW
        ? keyframesDef((duration ?? 5) * FLUX3_VIDEO_FPS)
        : null
    )
  )
  .field('generateAudio', { ...boolDef(true), scope: 'max' })
  .field('reasoningLevel', enumDef({ options: flux3MaxReasoningLevels, default: 'high' }))
  .field('seed', SEED)
  .use(promptOnlyTextBlock);

const v31 = defineGraph<Flux3VideoExt>()
  .field(
    'images',
    workflowScoped(({ _ext }) => {
      if (_ext.workflow === 'img2vid:ref2vid')
        return imagesDef({ max: FLUX31_REFERENCES_LIMIT, warnOnMissingAiMetadata: true });
      if (_ext.workflow === 'img2vid')
        return imagesDef({
          slots: [{ label: 'First Frame', required: true }],
          warnOnMissingAiMetadata: true,
        });
      return null;
    })
  )
  .field('resolution', {
    ...enumDef({ options: flux31Resolutions, default: '720p' }),
    scope: 'v31',
  })
  .field('aspectRatio', ({ resolution, _ext }) =>
    _ext.workflow === 'txt2vid' || _ext.workflow === 'img2vid:ref2vid'
      ? AR(resolution ?? '720p')
      : null
  )
  .field('duration', sliderDef({ min: 5, max: 20, default: 5 }))
  .field('turbo', boolDef(false))
  .use(promptOnlyTextBlock);

/** Stamps the picked key into state as `flux3VideoVersion` (the handler narrows on it). */
const versions = branch(
  'flux3VideoVersion',
  (ext: Flux3VideoExt): Flux3VideoVersion => flux3VideoVersionOf(ext.model),
  { v3, max, v31 }
);

export const flux3Video = defineGraph<FamilyExt>({ scope: familyScope })
  .field('model', ({ _ext }) => {
    const { options, defaultModelId } = flux3VideoVersionsFor(_ext.workflow);
    return checkpointDef({
      baseModel: _ext.baseModel,
      workflow: _ext.workflow,
      ext: _ext,
      versions: { options },
      defaultModelId,
    });
  })
  .use(versions);

export { flux3VideoAspectRatioList, flux3VideoResolutions };
