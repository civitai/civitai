import type {
  SoniloAudioGenStepTemplate,
  SoniloMusicInput,
  SoniloSoundEffectInput,
} from '@civitai/orchestration-client';
import { defineHandler } from '../handlers/handler-factory';
import type { StepInput } from '../handlers';
import { songCoverMetadata, songCoverSteps } from '../music-cover';
import type { SurfaceData } from './types';

export const createSoniloInput = defineHandler<SurfaceData<'Sonilo'>, StepInput[]>((data) => {
  const input: SoniloMusicInput | SoniloSoundEffectInput = {
    operation: data.soniloOperation,
    prompt: data.prompt,
    duration: data.duration,
  };
  const song: SoniloAudioGenStepTemplate = {
    $type: 'soniloAudioGen',
    input,
    ...songCoverMetadata(data),
  };
  return [...songCoverSteps(data), song];
});
