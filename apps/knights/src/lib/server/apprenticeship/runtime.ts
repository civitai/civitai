import { legacyExpMirror } from '../progression/legacy-exp';
import { getSysRedis } from '../redis';
import { storedSettings } from '../settings/runtime';
import { resetDeps } from '../smites/runtime';
import type { ApprenticeDeps } from './apprenticeship.service';
import { apprenticeSettings } from './config';

export const apprenticeDeps: ApprenticeDeps = {
  now: () => new Date(),
  mirrorXp: legacyExpMirror(getSysRedis),
  resetPlayer: resetDeps.resetPlayer,
  settings: async () => apprenticeSettings(await storedSettings()),
};
