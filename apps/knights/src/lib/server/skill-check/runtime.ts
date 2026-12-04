import { storedSettings } from '../settings/runtime';
import { skillCheckSettings, type SkillCheckSettings } from './config';

export const skillChecks = async (): Promise<SkillCheckSettings> =>
  skillCheckSettings(await storedSettings());
