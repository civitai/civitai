import { KNIGHTS_GAME_SETTINGS as GAME } from '@civitai/shared/new-order';
import type { StoredSettings } from '../settings/stored';

export type HiddenCheckSettings = {
  rate: number;
  failureWindowHours: number;
  severeDistance: number;
  /** Minutes before the tick's sweep grades a check still pending (a check answered on /play is graded at once). */
  settleDelayMinutes: number;
  /** Answers a check needs before its failure rate can retire it. */
  retireMinAnswers: number;
  /** A check failed by more than this share of its answers is retired: its known answer is likely wrong or unclear. */
  retireFailureRate: number;
  /** A mod-confirmed check hard-failed by more than this share of its graded answers is retired: players split on it. */
  skillCheckRetireFailureRate: number;
  /** Answers, close ones included, a mod-confirmed check needs before its miss rate can retire it. */
  skillCheckRetireMissMinAnswers: number;
  /** A mod-confirmed check missed (failed or one level off) by more than this share of its answers is retired: it is borderline. */
  skillCheckRetireMissRate: number;
  /** Share (0 to 1) of served checks drawn from the probation pool; 0 serves none. */
  probationShare: number;
};

/** `rate` and `probationShare` apply while the moderator Config page stores none; the rest are fixed. */
export const DEFAULT_HIDDEN_CHECKS: HiddenCheckSettings = {
  rate: GAME.hiddenCheckRate.default,
  failureWindowHours: 24,
  severeDistance: 2,
  settleDelayMinutes: 30,
  retireMinAnswers: 20,
  retireFailureRate: 0.5,
  skillCheckRetireFailureRate: 0.15,
  skillCheckRetireMissMinAnswers: 30,
  skillCheckRetireMissRate: 0.5,
  probationShare: GAME.hiddenCheckProbationShare.default,
};

/** `rate` and `probationShare` come from the moderator Config page (`stored`), else the default. */
export function hiddenCheckSettings(stored: StoredSettings = {}): HiddenCheckSettings {
  return {
    ...DEFAULT_HIDDEN_CHECKS,
    rate: stored.hiddenCheckRate ?? DEFAULT_HIDDEN_CHECKS.rate,
    probationShare: stored.hiddenCheckProbationShare ?? DEFAULT_HIDDEN_CHECKS.probationShare,
  };
}
