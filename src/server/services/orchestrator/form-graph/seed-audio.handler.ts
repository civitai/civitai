import type { SeedAudioGenerateInputWritable } from '@civitai/orchestration-client';
import {
  SEED_AUDIO_LYRICS_HEADER,
  SEED_AUDIO_MAX_PROMPT_LENGTH,
} from '~/shared/constants/seed-audio.constants';
import { conceptRef, createMusicConceptStep } from '../music-concept';
import { songCoverMetadata, songCoverSteps } from '../music-cover';
import { defineHandler } from '../handlers/handler-factory';
import type { StepInput } from '../handlers';
import type { SurfaceData } from './types';

type SeedAudioData = SurfaceData<'SeedAudio'>;
const SONG_OPENING = 'A song.';

/** Seed Audio takes one prompt, so every field but the length is joined into it here. */
function seedAudioPrompt({ workflow, prompt, lyrics, speechText, instrumental }: SeedAudioData) {
  switch (workflow) {
    case 'txt2music':
      if (instrumental) return `An instrumental piece with no vocals. ${prompt}`;
      return `${SONG_OPENING} ${prompt}${lyrics ? `\n\n${SEED_AUDIO_LYRICS_HEADER}${lyrics}` : ''}`;
    case 'txt2speech':
      // quoted: the orchestrator's input doc asks for spoken lines in quotes
      return `${prompt} The speaker says exactly: "${speechText}"`;
    case 'txt2sfx':
      return `A sound effect with no speech or music: ${prompt}`;
    default:
      throw new Error(`Seed Audio has no ${workflow} workflow`);
  }
}

export const createSeedAudioInput = defineHandler<SeedAudioData, StepInput[]>((data, ctx) => {
  const cover = songCoverSteps(data);
  if (data.workflow !== 'txt2music' || data.musicMode !== 'simple')
    return [...cover, seedAudioStep(seedAudioPrompt(data), data.duration, songCoverMetadata(data))];

  // Simple mode: the drafting step writes the lyrics and joins the prompt the way seedAudioPrompt does.
  const draft = createMusicConceptStep(data.prompt, data.duration, {
    caption: 'brief',
    singlePrompt: {
      opening: SONG_OPENING,
      lyricsHeader: SEED_AUDIO_LYRICS_HEADER.trim(),
      maxLength: SEED_AUDIO_MAX_PROMPT_LENGTH,
    },
  });
  const prompt = conceptRef(ctx.baseStepIndex + cover.length, 'prompt');
  return [...cover, draft, seedAudioStep(prompt, data.duration, songCoverMetadata(data))];
});

/**
 * The orchestrator adds `suggestedDuration` to the prompt, so the handler never writes the length
 * itself. Seed Audio treats it as a target, not a limit; the quote is for it and the charge never
 * exceeds it.
 */
function seedAudioStep(
  prompt: string,
  suggestedDuration: number,
  cover: ReturnType<typeof songCoverMetadata>
): StepInput {
  const input: SeedAudioGenerateInputWritable = {
    operation: 'generate',
    prompt,
    suggestedDuration,
  };
  return { $type: 'seedAudioGen', input, ...cover };
}
