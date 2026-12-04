import { storedSettings } from '../settings/runtime';
import { hiddenCheckSettings, type HiddenCheckSettings } from './config';

/** The moderators' saved values are read at most every 30s. */
export const hiddenSettings = async (): Promise<HiddenCheckSettings> =>
  hiddenCheckSettings(await storedSettings());
