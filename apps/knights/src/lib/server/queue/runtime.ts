import { legacyExpMirror } from '../progression/legacy-exp';
import { getSysRedis } from '../redis';
import { applyConsensusToMainApp } from './main-app';
import type { QueueDeps } from './queue.service';
import { limitsSource } from '../vote-limits/runtime';
import { skillChecks } from '../skill-check/runtime';

export const queueDeps: QueueDeps = {
  applyConsensus: applyConsensusToMainApp,
  now: () => new Date(),
  mirrorXp: legacyExpMirror(getSysRedis),
  inquisitorQueue: async () => (await skillChecks()).enabled,
  // Waited for, so a pod that has not read the live limits yet does not pace on the built-in ones (the Redis gate,
  // which would have read them first, is skipped while Redis is down).
  get voteLimits() {
    return limitsSource.load();
  },
};
