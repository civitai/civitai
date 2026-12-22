import { defineGraph } from 'form-graph';
import {
  SEED_AUDIO_DESCRIPTION_MAX_LENGTH,
  SEED_AUDIO_FIELD_BUDGET,
  SEED_AUDIO_TEXT_MAX_LENGTH,
  seedAudioDurations,
} from '~/shared/constants/seed-audio.constants';
import { checkpointDef } from '../checkpoint';
import { sliderDef } from '../defs';
import { familyScope, type FamilyExt } from '../shared';
import {
  audioLyricsDef,
  audioPromptDef,
  audioSpeechTextDef,
  coverImageDef,
  generateCoverDef,
  instrumentalDef,
  musicModeDef,
  type MusicMode,
} from './audio-fields';

const seedAudioVersionIds = { '1.5': 3527294 } as const;

/** The workflow config offers Seed Audio on these three workflows only. */
type SeedAudioWorkflow = keyof typeof seedAudioDurations;
const workflowOf = (ext: FamilyExt) => ext.workflow as SeedAudioWorkflow;

const songPrompt = audioPromptDef({
  maxLength: SEED_AUDIO_FIELD_BUDGET,
  meta: {
    info: 'Describe the song. Lyrics are written for you.',
    placeholder: 'An upbeat jazz song about rainy days in the city',
  },
});
const musicPrompt = audioPromptDef({
  maxLength: SEED_AUDIO_DESCRIPTION_MAX_LENGTH,
  meta: {
    info: 'Describe the music: genre, mood, instruments and voice. Lyrics go below.',
    placeholder: 'Warm neo-soul with smooth Rhodes chords and a soft female voice',
  },
});
const voicePrompt = audioPromptDef({
  maxLength: SEED_AUDIO_DESCRIPTION_MAX_LENGTH,
  message: 'Voice description is required',
  meta: {
    label: 'Voice',
    info: 'Who is speaking and how: voice, accent, emotion, pace, and any background sound.',
    placeholder: 'A warm elderly British man, speaking slowly and gently',
  },
});
const soundPrompt = audioPromptDef({
  maxLength: SEED_AUDIO_FIELD_BUDGET,
  meta: {
    info: 'Describe the sound. The model is asked to leave out speech and music.',
    placeholder: 'A heavy wooden door creaks open slowly, then slams shut',
  },
});
const instrumentalPrompt = audioPromptDef({
  maxLength: SEED_AUDIO_FIELD_BUDGET,
  meta: {
    info: 'Describe the music: genre, mood and instruments.',
    placeholder: 'Mellow lo-fi hip hop with warm piano and a soft drum groove',
  },
});
const promptOf = (
  workflow: SeedAudioWorkflow,
  musicMode: MusicMode | undefined,
  instrumental: boolean | undefined
) =>
  ({
    txt2music: instrumental
      ? instrumentalPrompt
      : musicMode === 'custom'
      ? musicPrompt
      : songPrompt,
    txt2speech: voicePrompt,
    txt2sfx: soundPrompt,
  }[workflow]);

const lyrics = audioLyricsDef({ maxLength: SEED_AUDIO_TEXT_MAX_LENGTH });
const speechText = audioSpeechTextDef(SEED_AUDIO_TEXT_MAX_LENGTH);

/**
 * One family for music, voice and sound effects: each workflow shows its own fields, as the image
 * families do for theirs. No reference image: the API takes one, but it doesn't fit these uses.
 */
export const seedAudio = defineGraph<FamilyExt>({ scope: familyScope })
  .field('model', ({ _ext }) =>
    checkpointDef({
      baseModel: _ext.baseModel,
      workflow: _ext.workflow,
      ext: _ext,
      versions: { options: [{ label: '1.5', value: seedAudioVersionIds['1.5'] }] },
      defaultModelId: seedAudioVersionIds['1.5'],
    })
  )
  // each workflow keeps its own length, since their ranges differ
  .field('duration', ({ _ext }) => ({
    ...sliderDef(seedAudioDurations[workflowOf(_ext)]),
    scope: _ext.workflow,
  }))
  .field('generateCover', ({ _ext }) => (_ext.workflow === 'txt2music' ? generateCoverDef : null))
  .field('images', (bag) => (bag._ext.workflow === 'txt2music' ? coverImageDef(bag) : null))
  .field('instrumental', ({ _ext }) =>
    _ext.workflow === 'txt2music' ? instrumentalDef('Music with no vocals.') : null
  )
  .field('musicMode', (bag) =>
    bag._ext.workflow === 'txt2music' && !bag.instrumental ? musicModeDef(bag) : null
  )
  .field('prompt', (bag) => promptOf(workflowOf(bag._ext), bag.musicMode, bag.instrumental)(bag))
  .field('lyrics', (bag) =>
    bag._ext.workflow === 'txt2music' && bag.musicMode === 'custom' ? lyrics(bag) : null
  )
  .field('speechText', (bag) => (bag._ext.workflow === 'txt2speech' ? speechText(bag) : null));
