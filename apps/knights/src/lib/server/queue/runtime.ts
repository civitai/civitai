import { legacyExpMirror } from '../progression/legacy-exp';
import { getSysRedis } from '../redis';
import { applyConsensusToMainApp } from './main-app';
import type { QueueDeps } from './queue.service';
import { limitsSource } from '../vote-limits/runtime';
import { skillChecks } from '../skill-check/runtime';
import { storedSettings } from '../settings/runtime';
import { KNIGHTS_GAME_SETTINGS as GAME } from '@civitai/shared/new-order';

export const queueDeps: QueueDeps = {
  applyConsensus: applyConsensusToMainApp,
  now: () => new Date(),
  mirrorXp: legacyExpMirror(getSysRedis),
  inquisitorQueue: async () => (await skillChecks()).enabled,
  restrictDownRating: async () =>
    (await storedSettings()).restrictDownRating ?? GAME.restrictDownRating.default,
  // Waited for, so a pod that has not read the live limits yet does not pace on the built-in ones (the Redis gate,
  // which would have read them first, is skipped while Redis is down).
  get voteLimits() {
    return limitsSource.load();
  },
};
