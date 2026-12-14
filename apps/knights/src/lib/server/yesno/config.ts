import {
  KNIGHTS_GAME_SETTINGS as GAME,
  KNIGHTS_YESNO_DEFAULT_SHARE,
} from '@civitai/shared/new-order';
import type { StoredSettings } from '../settings/stored';

export type YesNoSettings = {
  /** 0 switches yes/no questions off. Any other value leaves them on; how often they come is the burst cadence (`cadence.ts`). */
  share: number;
  /** Questions of one axis in a row before the next axis starts. */
  stretch: number;
  /** An answered question nobody has answered for this many days is closed with no outcome. */
  maxAgeDays: number;
  /** The moderator tag review source: created, served and written back only when the Config page switched it on. */
  tagReview: boolean;
  /** Whether a player who never set the questions switch in Knights settings is served yes/no questions. */
  playerDefault: boolean;
  /** Distinct players who must report a question before it stops being served to anyone (`report.ts`). */
  reportThreshold: number;
};

/** `share`, `playerDefault` and `tagReview` apply while the moderator Config page stores none; the rest are fixed. */
export const DEFAULT_YESNO: YesNoSettings = {
  share: KNIGHTS_YESNO_DEFAULT_SHARE,
  stretch: 8,
  maxAgeDays: 14,
  tagReview: false,
  playerDefault: GAME.yesNoPlayerDefault.default,
  reportThreshold: 5,
};

/** `share`, `playerDefault` and `tagReview` come from the moderator Config page (`stored`); the rest are fixed. */
export function yesNoSettings(stored: StoredSettings = {}): YesNoSettings {
  return {
    ...DEFAULT_YESNO,
    share: stored.yesNoShare ?? DEFAULT_YESNO.share,
    tagReview: stored.modTagReview === true,
    playerDefault: stored.yesNoPlayerDefault ?? DEFAULT_YESNO.playerDefault,
  };
}
