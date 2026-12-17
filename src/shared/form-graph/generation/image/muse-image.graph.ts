import { defineGraph } from 'form-graph';
import { checkpointDef } from '../checkpoint';
import { aspectRatioDef, imagesDef, workflowScoped } from '../defs';
import { familyScope, modelIdOf, promptOnlyTextBlock, type FamilyExt } from '../shared';

/**
 * Muse Image 1 and 2 (Meta, fal engine). No LoRAs, negative prompt, cfg, steps, or seed — the
 * orchestrator input types accept none of them.
 */

export const museImageVersionIds = {
  v1: 3291238,
  v2: 3521840,
} as const;

const museImageVersionOptions = [
  { label: 'v1', value: museImageVersionIds.v1 },
  { label: 'v2', value: museImageVersionIds.v2 },
];

export const isMuseImage2 = (modelId: number | undefined) => modelId === museImageVersionIds.v2;

/**
 * MuseImageFalImageGenInput.aspectRatio minus 'auto' (the handler reserves it
 * for editing). Long edge fixed at 2048 to match fal's documented 16:9 output.
 */
const museImageAspectRatios = [
  { label: '21:9', value: '21:9', width: 2048, height: 878 },
  { label: '16:9', value: '16:9', width: 2048, height: 1152 },
  { label: '3:2', value: '3:2', width: 2048, height: 1365 },
  { label: '4:3', value: '4:3', width: 2048, height: 1536 },
  { label: '1:1', value: '1:1', width: 2048, height: 2048 },
  { label: '3:4', value: '3:4', width: 1536, height: 2048 },
  { label: '2:3', value: '2:3', width: 1365, height: 2048 },
  { label: '9:16', value: '9:16', width: 1152, height: 2048 },
  { label: '9:21', value: '9:21', width: 878, height: 2048 },
];

/** v2 takes any ratio from 1:4 to 4:1 and renders it at a fixed pixel count. */
const museImage2AspectRatios = [
  { label: '21:9', value: '21:9', width: 2368, height: 1008 },
  { label: '16:9', value: '16:9', width: 2064, height: 1168 },
  { label: '3:2', value: '3:2', width: 1904, height: 1264 },
  { label: '4:3', value: '4:3', width: 1792, height: 1344 },
  { label: '5:4', value: '5:4', width: 1728, height: 1392 },
  { label: '1:1', value: '1:1', width: 1552, height: 1552 },
  { label: '4:5', value: '4:5', width: 1392, height: 1728 },
  { label: '3:4', value: '3:4', width: 1344, height: 1792 },
  { label: '2:3', value: '2:3', width: 1264, height: 1904 },
  { label: '9:16', value: '9:16', width: 1168, height: 2064 },
  { label: '9:21', value: '9:21', width: 1008, height: 2368 },
];

const museImagePriorityRatios = ['16:9', '4:3', '1:1', '3:4', '9:16'];

const MUSE_IMAGE_AR = aspectRatioDef({
  options: museImageAspectRatios,
  default: '1:1',
  priorityOptions: museImagePriorityRatios,
});
const MUSE_IMAGE2_AR = aspectRatioDef({
  options: museImage2AspectRatios,
  default: '1:1',
  priorityOptions: museImagePriorityRatios,
});

const MUSE_IMAGE_EDIT_IMAGES = imagesDef({ min: 1, max: 4 });
const MUSE_IMAGE2_EDIT_IMAGES = imagesDef({ min: 1, max: 10 });

export const museImage = defineGraph<FamilyExt>({ scope: familyScope })
  .field('model', ({ _ext }) =>
    checkpointDef({
      ecosystem: _ext.ecosystem,
      workflow: _ext.workflow,
      ext: _ext,
      modelLocked: true,
      versions: { options: museImageVersionOptions },
      defaultModelId: museImageVersionIds.v1,
    })
  )
  .use(promptOnlyTextBlock)
  .field('aspectRatio', ({ model, _ext }) => {
    if (!_ext.workflow.startsWith('txt')) return null;
    return isMuseImage2(modelIdOf(model)) ? MUSE_IMAGE2_AR : MUSE_IMAGE_AR;
  })
  .field(
    'images',
    workflowScoped(({ model, _ext }) => {
      if (_ext.workflow.startsWith('txt')) return null;
      return isMuseImage2(modelIdOf(model)) ? MUSE_IMAGE2_EDIT_IMAGES : MUSE_IMAGE_EDIT_IMAGES;
    })
  );
