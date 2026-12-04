import { allBrowsingLevelsFlag } from '~/shared/constants/browsingLevel.constants';
import { Flags } from '~/shared/utils/flags';

/** Whether an image's rating is one a held level allows; any rating when nothing holds it. */
export const passesHold = (level: number | undefined, nsfwLevel: number) =>
  level === undefined || Flags.intersects(level, nsfwLevel);

/** The level every one of the held levels allows. */
export const intersectLevels = (levels: Iterable<number>) => {
  let level = allBrowsingLevelsFlag;
  for (const held of levels) level = Flags.intersection(level, held);
  return level;
};

/**
 * Whether a model's hold on a post (`getHeldLevelsByPost`) leaves one of its images at `nsfwLevel`
 * to `viewerId`: there is no hold, the viewer owns the holding model, or the level is within the
 * hold. Pass `viewerId` only for a sign-in that may act as that owner.
 */
export const holdLeavesImage = (
  hold: { level: number; ownerId?: number } | undefined,
  viewerId: number | undefined,
  nsfwLevel: number
) => !hold || (viewerId != null && hold.ownerId === viewerId) || passesHold(hold.level, nsfwLevel);
