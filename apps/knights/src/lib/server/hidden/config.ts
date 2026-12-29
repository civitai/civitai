import { KNIGHTS_GAME_SETTINGS as GAME } from '@civitai/shared/new-order';
import { DAY_MS } from '../daily/days';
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
  /** A skill check hard-failed by more than this share of Knights' first graded answers is retired: players split on it. */
  skillCheckRetireFailureRate: number;
  /** First graded answers, close ones included, a skill check needs before its miss rate can retire it. */
  skillCheckRetireMissMinAnswers: number;
  /** A skill check missed (failed or one level off) by more than this share of first graded answers is retired: it is borderline. */
  skillCheckRetireMissRate: number;
  /** Share (0 to 1) of served checks drawn from the probation pool; 0 serves none. */
  probationShare: number;
};

/** Least time between a player's answers to the same skill check. */
export const REPEAT_FLOOR_MS = 2 * DAY_MS;

/** `rate`, `probationShare` and the two skill-check retire rates apply while the moderator Config page stores none; the rest are fixed. */
export const DEFAULT_HIDDEN_CHECKS: HiddenCheckSettings = {
  rate: GAME.hiddenCheckRate.default,
  failureWindowHours: 24,
  severeDistance: 2,
  settleDelayMinutes: 30,
  retireMinAnswers: 20,
  retireFailureRate: 0.5,
  skillCheckRetireFailureRate: GAME.skillCheckRetireFailureRate.default,
  skillCheckRetireMissMinAnswers: 30,
  skillCheckRetireMissRate: GAME.skillCheckRetireMissRate.default,
  probationShare: GAME.hiddenCheckProbationShare.default,
};

/** `rate`, `probationShare` and the skill-check retire rates come from the moderator Config page (`stored`), else the default. */
export function hiddenCheckSettings(stored: StoredSettings = {}): HiddenCheckSettings {
  return {
    ...DEFAULT_HIDDEN_CHECKS,
    rate: stored.hiddenCheckRate ?? DEFAULT_HIDDEN_CHECKS.rate,
    probationShare: stored.hiddenCheckProbationShare ?? DEFAULT_HIDDEN_CHECKS.probationShare,
    skillCheckRetireFailureRate:
      stored.skillCheckRetireFailureRate ?? DEFAULT_HIDDEN_CHECKS.skillCheckRetireFailureRate,
    skillCheckRetireMissRate:
      stored.skillCheckRetireMissRate ?? DEFAULT_HIDDEN_CHECKS.skillCheckRetireMissRate,
  };
}
