import { storedSettings } from '../settings/runtime';
import { hiddenCheckSettings, type HiddenCheckSettings } from './config';

export const hiddenSettings = async (): Promise<HiddenCheckSettings> =>
  hiddenCheckSettings(await storedSettings());
