import { branch, defineGraph } from 'form-graph';
import { baseModelDef, surfaceDef, type RootCtx } from '../shared';

import { ace } from './ace.graph';
import { minimaxMusic } from './minimax-music.graph';
import { yue2 } from './yue2.graph';
import { sonilo } from './sonilo.graph';
import { seedAudio } from './seed-audio.graph';

/**
 * The AUDIO hub: base model selection scoped to audio output, then the family
 * dispatch — a keyed branch whose table types each arm's `surface` as its
 * literal. No quantity/priority/outputFormat — those are image and video
 * concerns only. Workflow and the output/input computeds live
 * on the root (`../hub.graph.ts`).
 */

export const audioHub = defineGraph<RootCtx>()
  .field('baseModel', ({ _ext }) => baseModelDef(_ext, 'audio'))
  .field('surface', surfaceDef)
  .use(
    branch('surface', [
      [['Ace'], ace],
      [['MiniMaxMusic3'], minimaxMusic],
      [['YuE2'], yue2],
      [['Sonilo'], sonilo],
      [['SeedAudio'], seedAudio],
    ] as const)
  );

export type AudioState = ReturnType<typeof audioHub.resolve>;
