import { z } from 'zod';
import { defineGraph } from 'form-graph';
import { checkpointDef } from '../checkpoint';
import { optionFallback, img2imgImages, SEED, aspectRatioDef } from '../defs';
import { familyScope, promptOnlyTextBlock, type FamilyExt } from '../shared';

export const openaiVersionIds = {
  v2: 2880272,
  'v2.5-flare': 3311434,
  'v2.5-sunburst': 3311436,
} as const;

const openaiModeVersionOptions = [
  { label: 'v2', value: openaiVersionIds.v2 },
  { label: 'v2.5 Flare', value: openaiVersionIds['v2.5-flare'] },
  { label: 'v2.5 Sunburst', value: openaiVersionIds['v2.5-sunburst'] },
];

const defaultOpenaiVersionId = openaiVersionIds.v2;

export const openaiGpt2AspectRatios = [
  { label: '21:9', value: '21:9', width: 1680, height: 720 },
  { label: '16:9', value: '16:9', width: 1536, height: 864 },
  { label: '3:2', value: '3:2', width: 1536, height: 1024 },
  { label: '4:3', value: '4:3', width: 1344, height: 1008 },
  { label: '5:4', value: '5:4', width: 1280, height: 1024 },
  { label: '1:1', value: '1:1', width: 1024, height: 1024 },
  { label: '4:5', value: '4:5', width: 1024, height: 1280 },
  { label: '3:4', value: '3:4', width: 1008, height: 1344 },
  { label: '2:3', value: '2:3', width: 1024, height: 1536 },
  { label: '9:16', value: '9:16', width: 864, height: 1536 },
  { label: '9:21', value: '9:21', width: 720, height: 1680 },
];

export const qualityOptions = ['high', 'medium', 'low'] as const;
type OpenAIQuality = (typeof qualityOptions)[number];

const QUALITY = {
  input: z.enum(qualityOptions).optional(),
  output: z.enum(qualityOptions),
  default: 'high' as OpenAIQuality,
  correct: optionFallback(qualityOptions, 'high' as OpenAIQuality),
  meta: {
    options: qualityOptions.map((q) => ({
      label: q.charAt(0).toUpperCase() + q.slice(1),
      value: q,
    })),
  },
};

export const openai = defineGraph<FamilyExt>({ scope: familyScope })
  .field('images', img2imgImages({ max: 7 }))
  .field('model', ({ _ext }) =>
    checkpointDef({
      ecosystem: _ext.ecosystem,
      workflow: _ext.workflow,
      ext: _ext,
      versions: { options: openaiModeVersionOptions },
      defaultModelId: defaultOpenaiVersionId,
    })
  )
  // No build uses seed; it stays so the family ctx union keeps one shape.
  .field('seed', SEED)
  .field(
    'aspectRatio',
    aspectRatioDef({
      options: openaiGpt2AspectRatios,
      default: '1:1',
      priorityOptions: ['16:9', '3:2', '1:1', '2:3', '9:16'],
    })
  )
  .field('quality', QUALITY)
  .use(promptOnlyTextBlock);

export { openaiModeVersionOptions };
