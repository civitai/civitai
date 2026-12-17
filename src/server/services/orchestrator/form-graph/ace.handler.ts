/**
 * ACE Audio handler for the form-graph lane — up to three steps: an optional
 * flux2-klein cover imageGen, a drafting step (simple mode: caption, lyrics,
 * bpm, key; custom mode with an Auto key: the key), and the aceStepAudio step that $refs them.
 */

import type {
  AceStepAudioInputWritable,
  ImageGenStepTemplateWritable,
} from '@civitai/orchestration-client';
import { removeEmpty } from '~/utils/object-helpers';
import {
  ACE_AUDIO_MAX_BPM,
  ACE_AUDIO_MIN_BPM,
} from '~/shared/form-graph/generation/audio/ace.graph';
import { defineHandler } from '../handlers/handler-factory';
import { ACE_KEY_AUTO, ACE_KEYS } from '~/shared/form-graph/generation/audio/ace-keys';
import { conceptRef, createKeyDraftStep, createMusicConceptStep } from '../music-concept';
import type { StepInput } from '../handlers';
import type { EcosystemData } from './types';

export const createAceAudioInput = defineHandler<EcosystemData<'Ace'>, StepInput[]>((data, ctx) => {
  const diffusionModel = data.model ? ctx.airs.getOrThrow(data.model.id) : undefined;

  const steps: StepInput[] = [];

  let coverRef: string | undefined;
  if (data.generateCover) {
    coverRef = `$${steps.length}`;
    const coverStep: ImageGenStepTemplateWritable & { metadata: { suppressOutput: true } } = {
      $type: 'imageGen',
      input: {
        engine: 'flux2',
        model: 'klein',
        operation: 'createImage',
        modelVersion: '4b',
        steps: 8,
        prompt: `Generate an album cover for a song with the following description (dont include text): ${data.prompt}`,
      },
      metadata: { suppressOutput: true },
    };
    steps.push(coverStep);
  }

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

  // With a `cover` input ACE muxes the song into an MP4 over the image. A `music` flag holder gets
  // no `cover`: the song stays an MP3 the song scan can read, and posting links the cover as its own
  // image (the generated one from the imageGen step, an uploaded one from this step's metadata).
  // Anyone else can't post a song, so they get the MP4, which posts as a video.
  const muxCover = !ctx.canUseMusic;
  const uploadedCover = !coverRef && data.images?.length ? data.images[0] : undefined;
  const cover = !muxCover
    ? undefined
    : coverRef
    ? { imageUrl: { $ref: coverRef, path: 'output.images[0].url' } as unknown as string }
    : uploadedCover
    ? { imageUrl: uploadedCover.url }
    : undefined;

  const aceInput = removeEmpty({
    duration: data.duration,
    seed: data.seed,
    diffusionModel,
    cover,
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
    ...(uploadedCover &&
      !muxCover && {
        metadata: {
          coverImage: {
            url: uploadedCover.url,
            width: uploadedCover.width,
            height: uploadedCover.height,
          },
        },
      }),
  });
  return steps;
});
