import type {
  SoniloAudioGenStepTemplate,
  SoniloMusicInput,
  SoniloSoundEffectInput,
} from '@civitai/orchestration-client';
import { defineHandler } from '../handlers/handler-factory';
import type { SurfaceData } from './types';

export const createSoniloInput = defineHandler<SurfaceData<'Sonilo'>, [SoniloAudioGenStepTemplate]>(
  (data) => {
    const input: SoniloMusicInput | SoniloSoundEffectInput = {
      operation: data.soniloOperation,
      prompt: data.prompt,
      duration: data.duration,
    };
    return [{ $type: 'soniloAudioGen', input }];
  }
);
