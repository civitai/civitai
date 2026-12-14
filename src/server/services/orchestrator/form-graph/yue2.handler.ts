import type { YuE2StepTemplateWritable } from '@civitai/orchestration-client';
import { maxRandomSeed } from '~/server/common/constants';
import { yue2Steps } from '~/shared/constants/yue2.constants';
import { conceptRef, createMusicConceptStep } from '../music-concept';
import { defineHandler } from '../handlers/handler-factory';
import type { StepInput } from '../handlers';
import type { EcosystemData } from './types';

export const createYuE2Input = defineHandler<EcosystemData<'YuE2'>, StepInput[]>((data, ctx) => {
  const shared = {
    ...(data.instrumental ? { instrumental: true } : {}),
    maxDuration: data.duration,
    seed: data.seed ?? Math.floor(Math.random() * maxRandomSeed),
  };

  if (data.musicMode === 'simple') {
    const music: YuE2StepTemplateWritable = {
      $type: 'yuE2',
      input: {
        loras: {},
        ...shared,
        style: conceptRef(ctx.baseStepIndex, 'caption'),
        // Not left to the draft: an instrumental must never reach YuE2 with sung lyrics.
        lyrics: data.instrumental ? '' : conceptRef(ctx.baseStepIndex, 'lyrics'),
        steps: yue2Steps.default,
        mode: 'full',
      },
    };
    const concept = createMusicConceptStep(data.prompt, data.duration, {
      caption: 'structured',
      instrumental: data.instrumental,
    });
    return [concept, music];
  }

  return [
    {
      $type: 'yuE2',
      input: {
        loras: {},
        ...shared,
        style: data.prompt,
        lyrics: data.instrumental ? '' : data.lyrics ?? '',
        steps: data.steps,
        mode: data.yue2Mode,
        abc: data.yue2Mode !== 'off' ? data.yue2Abc?.trim() || undefined : undefined,
      },
    },
  ];
});
