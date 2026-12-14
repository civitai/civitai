import { KNIGHTS_GAME_SETTINGS as GAME } from '@civitai/shared/new-order';
import type { StoredSettings } from '../settings/stored';

export type SkillCheckSettings = {
  /**
   * The whole feature: reviews opening, moderators getting the queue on /play, and the pool being served. Off, nothing of
   * it runs (default).
   */
  enabled: boolean;
  /** Active mod-confirmed checks kept; a new one past it retires the oldest. */
  poolCap: number;
  /** Open inquisitor reviews kept; the tick expires the oldest unvoted ones past it. */
  maxOpen: number;
  /** Whether a player may be served a mod-confirmed check on an image they already saw (judged in the queue, or answered as an Acolyte). */
  serveJudged: boolean;
};

/** `enabled` and `serveJudged` apply while the moderator Config page stores none; the caps are fixed. */
export const DEFAULT_SKILL_CHECKS: SkillCheckSettings = {
  enabled: GAME.inquisitorQueue.default,
  poolCap: 500,
  maxOpen: 5000,
  serveJudged: GAME.skillCheckServeJudged.default,
};

/** `enabled` and `serveJudged` come from the moderator Config page (`stored`), else the default. */
export function skillCheckSettings(stored: StoredSettings = {}): SkillCheckSettings {
  return {
    ...DEFAULT_SKILL_CHECKS,
    enabled: stored.inquisitorQueue ?? DEFAULT_SKILL_CHECKS.enabled,
    serveJudged: stored.skillCheckServeJudged ?? DEFAULT_SKILL_CHECKS.serveJudged,
  };
}
