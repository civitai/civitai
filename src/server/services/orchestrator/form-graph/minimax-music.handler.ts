/**
 * MiniMax Music 3 handler for the form-graph lane — a simple-mode
 * chatCompletion drafting caption + lyrics, then the miniMaxMusic3 step that
 * $refs (or carries) them.
 */

import type { MiniMaxMusic3InputWritable } from '@civitai/orchestration-client';
import { conceptRef, createMusicConceptStep } from '../music-concept';
import { removeEmpty } from '~/utils/object-helpers';
import { defineHandler } from '../handlers/handler-factory';
import type { StepInput } from '../handlers';
import type { SurfaceData } from './types';

type MiniMaxMusicData = SurfaceData<'MiniMaxMusic3'>;

export const createMiniMaxMusicInput = defineHandler<MiniMaxMusicData, StepInput[]>((data, ctx) => {
  const steps: StepInput[] = [];

  const draft = ctx.baseStepIndex;
  if (data.musicMode === 'simple') {
    steps.push(
      createMusicConceptStep(data.prompt, data.duration, {
        caption: 'structured',
        // MiniMax stops hard at maxDuration, mid-phrase, so the default line budget is too long
        secondsPerLine: 8,
      })
    );
  }

  const musicInput = removeEmpty({
    seed: data.seed,
    maxDuration: data.duration,
    ...(data.musicMode === 'simple'
      ? { prompt: conceptRef(draft, 'caption'), lyrics: conceptRef(draft, 'lyrics') }
      : {
          prompt: data.prompt,
          lyrics: data.lyrics,
        }),
  });

  steps.push({ $type: 'miniMaxMusic3', input: musicInput as MiniMaxMusic3InputWritable });
  return steps;
});
