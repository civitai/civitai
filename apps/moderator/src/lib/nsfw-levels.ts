import {
  getBrowsingLevelLabel,
  onlySelectableLevels,
  validNsfwLevels,
  NsfwLevel,
} from '@civitai/shared';

/** A level a moderator may set. `Blocked` is included: it is how a rating queue removes an image.
 *  Front Page Audit deliberately excludes it and keeps its own narrower check. */
export const isRatingLevel = (n: number) => validNsfwLevels.has(n) || n === NsfwLevel.Blocked;

const DEPRECATED_NAMES: Record<number, 'None' | 'Soft' | 'Mature' | 'X' | 'Blocked'> = {
  [NsfwLevel.PG]: 'None',
  [NsfwLevel.PG13]: 'Soft',
  [NsfwLevel.R]: 'Mature',
  [NsfwLevel.X]: 'X',
  [NsfwLevel.XXX]: 'X',
  [NsfwLevel.Blocked]: 'Blocked',
};

/** The legacy level name ClickHouse `images.nsfw` stores on DeleteTOS rows. */
export const deprecatedNsfwName = (level: number) => DEPRECATED_NAMES[level] ?? 'None';

/**
 * A model or version's stored level, for a badge. Its Blocked bit is not a block: every mature-flagged
 * model stores the whole mature range including it, and older rows kept it from earlier rollups, so the
 * plain label would read "Blocked" for an ordinary mature model. The real block states (status, mode,
 * ToS violation, deleted) have their own badges. A level of exactly Blocked keeps its name.
 */
export function modelLevelBadge(level: number) {
  const shown = level === NsfwLevel.Blocked ? level : onlySelectableLevels(level);
  return { label: getBrowsingLevelLabel(shown), nsfw: shown > NsfwLevel.PG };
}
