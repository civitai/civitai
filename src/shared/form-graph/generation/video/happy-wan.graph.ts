import { defFamily, defineGraph } from 'form-graph';
import {
  getAspectRatioOptions,
  type GenerationAspectRatio,
} from '~/shared/constants/generation.constants';
import { isWorkflowOrVariant } from '~/shared/generation/config/workflows';
import { checkpointDef } from '../checkpoint';
import {
  SEED,
  VIDEO,
  aspectRatioDef,
  boolDef,
  enumDef,
  imagesDef,
  sliderDef,
  workflowScoped,
} from '../defs';
import { familyScope, promptOnlyTextBlock, type FamilyExt } from '../shared';

export const happyWanVersionId = 3507254;

/** The API's per-request cap on reference images; videos and audio have caps of their own. */
export const HAPPYWAN_REFERENCE_IMAGES_LIMIT = 50;

const happyWanAspectRatios: GenerationAspectRatio[] = ['21:9', '16:9', '4:3', '1:1', '3:4', '9:16'];
const happyWanPriorityRatios = ['16:9', '4:3', '1:1', '3:4', '9:16'];

const happyWanResolutions = [
  { label: '480p', value: '480p' },
  { label: '720p', value: '720p' },
  { label: '1080p', value: '1080p' },
] as const;

const AR = defFamily((resolution: string) =>
  aspectRatioDef({
    options: getAspectRatioOptions(resolution, happyWanAspectRatios),
    default: '16:9',
    priorityOptions: happyWanPriorityRatios,
  })
);

const FRAMES = imagesDef({
  slots: [{ label: 'First Frame', required: true }, { label: 'Last Frame (optional)' }],
  warnOnMissingAiMetadata: true,
});
const REFERENCES = imagesDef({
  max: HAPPYWAN_REFERENCE_IMAGES_LIMIT,
  warnOnMissingAiMetadata: true,
});
const EDIT_REFERENCES = imagesDef({ min: 0, max: HAPPYWAN_REFERENCE_IMAGES_LIMIT });
const DURATION = sliderDef({ min: 2, max: 45, default: 5 });

const isVideoWorkflow = (workflow: string) =>
  workflow === 'vid2vid:edit' || workflow === 'vid2vid:extend';

/**
 * Image to video takes its aspect ratio from the frames, and edit and extend work on the source
 * video (an edit also keeps its length), so those workflows omit the aspect ratio or duration.
 */
export const happyWan = defineGraph<FamilyExt>({ scope: familyScope })
  .field('model', ({ _ext }) =>
    checkpointDef({
      baseModel: _ext.baseModel,
      workflow: _ext.workflow,
      ext: _ext,
      defaultModelId: happyWanVersionId,
    })
  )
  .field(
    'images',
    workflowScoped(({ _ext }) => {
      if (_ext.workflow === 'img2vid:ref2vid') return REFERENCES;
      if (_ext.workflow === 'vid2vid:edit') return EDIT_REFERENCES;
      if (isWorkflowOrVariant(_ext.workflow, 'img2vid')) return FRAMES;
      return null;
    })
  )
  .field(
    'video',
    workflowScoped(({ _ext }) => (isVideoWorkflow(_ext.workflow) ? VIDEO : null))
  )
  .field('resolution', enumDef({ options: happyWanResolutions, default: '720p' }))
  .field('aspectRatio', ({ resolution, _ext }) =>
    _ext.workflow === 'txt2vid' || _ext.workflow === 'img2vid:ref2vid' ? AR(resolution) : null
  )
  .field('duration', ({ _ext }) => (_ext.workflow === 'vid2vid:edit' ? null : DURATION))
  .field('generateAudio', boolDef(true))
  .field('enablePromptEnhancer', boolDef(true))
  .field('usePrime', boolDef(false))
  .field('seed', SEED)
  .use(promptOnlyTextBlock);
