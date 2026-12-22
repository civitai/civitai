/**
 * ACE Audio handler for the form-graph lane — up to three steps: an optional
 * flux2-klein cover imageGen, a drafting step (simple mode: caption, lyrics,
 * bpm, key; custom mode with an Auto key: the key), and the aceStepAudio step that $refs them.
 */

import type { AceStepAudioInputWritable } from '@civitai/orchestration-client';
import { removeEmpty } from '~/utils/object-helpers';
import {
  ACE_AUDIO_MAX_BPM,
  ACE_AUDIO_MIN_BPM,
} from '~/shared/form-graph/generation/audio/ace.graph';
import { defineHandler } from '../handlers/handler-factory';
import { ACE_KEY_AUTO, ACE_KEYS } from '~/shared/form-graph/generation/audio/ace-keys';
import { conceptRef, createKeyDraftStep, createMusicConceptStep } from '../music-concept';
import { songCoverMetadata, songCoverSteps } from '../music-cover';
import type { StepInput } from '../handlers';
import type { SurfaceData } from './types';

export const createAceAudioInput = defineHandler<SurfaceData<'Ace'>, StepInput[]>((data, ctx) => {
  const diffusionModel = data.model ? ctx.airs.getOrThrow(data.model.id) : undefined;

  const steps = songCoverSteps(data);

  const draft = ctx.baseStepIndex + steps.length;
  if (data.musicMode === 'simple') {
    steps.push(
      createMusicConceptStep(data.prompt, data.duration, {
        caption: 'brief',
        bpm: { min: ACE_AUDIO_MIN_BPM, max: ACE_AUDIO_MAX_BPM },
        keys: ACE_KEYS,
      })
    );
  }
  const draftKey = data.musicMode === 'custom' && data.key === ACE_KEY_AUTO;
  if (draftKey) steps.push(createKeyDraftStep(data.prompt, data.lyrics, ACE_KEYS));

  const aceInput = removeEmpty({
    duration: data.duration,
    seed: data.seed,
    diffusionModel,
    ...(data.musicMode === 'simple'
      ? {
          prompt: conceptRef(draft, 'caption'),
          lyrics: conceptRef(draft, 'lyrics'),
          bpm: conceptRef(draft, 'bpm'),
          key: conceptRef(draft, 'key'),
        }
      : {
          prompt: data.prompt,
          lyrics: data.lyrics,
          bpm: data.bpm,
          key: draftKey ? conceptRef(draft, 'key') : data.key,
          instrumentalWeight: data.instrumentalWeight,
          vocalWeight: data.vocalWeight,
          steps: data.steps,
          cfgScale: data.cfgScale,
        }),
  });

  steps.push({
    $type: 'aceStepAudio',
    input: aceInput as AceStepAudioInputWritable,
    ...songCoverMetadata(data),
  });
  return steps;
});
