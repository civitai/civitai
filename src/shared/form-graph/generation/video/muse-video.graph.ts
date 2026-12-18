import { z } from 'zod';
import { defineGraph } from 'form-graph';
import { videoValueSchema } from '~/shared/generation/media-schemas';
import {
  getAspectRatioOptions,
  type GenerationAspectRatio,
} from '~/shared/constants/generation.constants';
import { checkpointDef } from '../checkpoint';
import { VIDEO, aspectRatioDef, imagesDef, sliderDef, workflowScoped } from '../defs';
import { familyScope, promptOnlyTextBlock, type FamilyExt } from '../shared';

/**
 * Muse Video 2 (Meta, via fal). Every output is 720p with sound, so there is no resolution or
 * audio control; no seed either. The prompt names inputs as @Image1 and @Video1, in the order sent.
 */

const museVideoVersionId = 3521841;

const MUSE_VIDEO_REFERENCE_IMAGES_LIMIT = 20;

const museVideoAspectRatios: GenerationAspectRatio[] = [
  '21:9',
  '16:9',
  '4:3',
  '1:1',
  '3:4',
  '9:16',
];

const AR = aspectRatioDef({
  options: getAspectRatioOptions('720p', museVideoAspectRatios),
  default: '16:9',
  priorityOptions: ['16:9', '4:3', '1:1', '3:4', '9:16'],
});

const FIRST_FRAME = imagesDef({
  slots: [{ label: 'First Frame', required: true }],
  warnOnMissingAiMetadata: true,
});
const REFERENCES = imagesDef({
  max: MUSE_VIDEO_REFERENCE_IMAGES_LIMIT,
  warnOnMissingAiMetadata: true,
});
const VIDEO_REFERENCES = imagesDef({ min: 0, max: MUSE_VIDEO_REFERENCE_IMAGES_LIMIT });
const DURATION = sliderDef({ min: 4, max: 30, default: 5 });

/** The 4s and 30s limits are the API's; a video with no metadata passes. */
const sourceVideo = (maxSeconds = Infinity) => ({
  ...VIDEO,
  output: z
    .object(videoValueSchema.shape, { message: 'A video is required' })
    .refine((v) => !v.metadata || v.metadata.duration >= 4, {
      message: 'The video must be at least 4 seconds long',
    })
    .refine((v) => !v.metadata || v.metadata.duration <= maxSeconds, {
      message: `The video must be at most ${maxSeconds} seconds long`,
    }),
});
const EXTEND_SOURCE = sourceVideo();
const EDIT_SOURCE = sourceVideo(30);

const isVideoWorkflow = (workflow: string) =>
  workflow === 'vid2vid:edit' || workflow === 'vid2vid:extend';

/** Duration is the length of the new video in every mode, edit and extend included. */
export const museVideo = defineGraph<FamilyExt>({ scope: familyScope })
  .field('model', ({ _ext }) =>
    checkpointDef({
      ecosystem: _ext.ecosystem,
      workflow: _ext.workflow,
      ext: _ext,
      modelLocked: true,
      defaultModelId: museVideoVersionId,
    })
  )
  .field(
    'images',
    workflowScoped(({ _ext }) => {
      if (_ext.workflow === 'img2vid:ref2vid') return REFERENCES;
      if (isVideoWorkflow(_ext.workflow)) return VIDEO_REFERENCES;
      if (_ext.workflow === 'img2vid') return FIRST_FRAME;
      return null;
    })
  )
  .field(
    'video',
    workflowScoped(({ _ext }) => {
      if (_ext.workflow === 'vid2vid:edit') return EDIT_SOURCE;
      if (_ext.workflow === 'vid2vid:extend') return EXTEND_SOURCE;
      return null;
    })
  )
  .field('aspectRatio', ({ _ext }) =>
    _ext.workflow === 'txt2vid' || _ext.workflow === 'img2vid:ref2vid' ? AR : null
  )
  .field('duration', DURATION)
  .use(promptOnlyTextBlock);
