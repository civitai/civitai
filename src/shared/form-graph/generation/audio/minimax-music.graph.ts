import { branch, defineGraph } from 'form-graph';
import { checkpointDef } from '../checkpoint';
import { INT32_SEED, sliderDef } from '../defs';
import { familyScope, type FamilyExt } from '../shared';
import {
  audioLyricsDef,
  audioPromptDef,
  coverImageDef,
  customMusicPromptMeta,
  generateCoverDef,
  musicModeDef,
} from './audio-fields';

/**
 * MiniMax Music 3. Simple mode is a
 * single prompt (the handler drafts caption + lyrics via chatCompletion);
 * custom mode writes both directly — the step input requires BOTH, so unlike
 * ACE the lyrics are required. cfg/steps/topK deliberately absent (the
 * orchestrator's defaults stand).
 */

export const minimaxMusicVersionIds = {
  'v3.0': 3225593,
} as const;

const MINIMAX_MUSIC_MIN_DURATION = 30;
const MINIMAX_MUSIC_MAX_DURATION = 300;
const MINIMAX_MUSIC_DEFAULT_DURATION = 60;

const MAX_CAPTION_LENGTH = 2000;

const simple = defineGraph<FamilyExt>().field('prompt', audioPromptDef());

const custom = defineGraph<FamilyExt>()
  .field('prompt', audioPromptDef({ maxLength: MAX_CAPTION_LENGTH, meta: customMusicPromptMeta }))
  .field('lyrics', audioLyricsDef({ required: true }));

/** Keyed on the `musicMode` field, declared before the dispatch. */
const modes = branch('musicMode', [
  [['simple'], simple],
  [['custom'], custom],
] as const);

export const minimaxMusic = defineGraph<FamilyExt>({ scope: familyScope })
  .field('model', ({ _ext }) =>
    checkpointDef({
      baseModel: _ext.baseModel,
      workflow: _ext.workflow,
      ext: _ext,
      versions: { options: [{ label: 'v3.0', value: minimaxMusicVersionIds['v3.0'] }] },
      defaultModelId: minimaxMusicVersionIds['v3.0'],
    })
  )
  .field('generateCover', generateCoverDef)
  .field('images', coverImageDef)
  .field('seed', INT32_SEED)
  // a cap, not a target — clamps (sliderDef) so a duration carried over from a
  // video ecosystem can't fail validation with nothing on screen to say why
  .field(
    'duration',
    sliderDef({
      min: MINIMAX_MUSIC_MIN_DURATION,
      max: MINIMAX_MUSIC_MAX_DURATION,
      step: 10,
      default: MINIMAX_MUSIC_DEFAULT_DURATION,
    })
  )
  .field('musicMode', musicModeDef)
  .use(modes);

export { MINIMAX_MUSIC_MIN_DURATION, MINIMAX_MUSIC_MAX_DURATION, MINIMAX_MUSIC_DEFAULT_DURATION };
