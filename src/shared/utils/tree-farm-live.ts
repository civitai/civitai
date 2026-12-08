import type { PlacedSticker } from '~/components/Sticker/placement.util';
import { SignalTopic } from '~/server/common/enums';
import { isStickerPlacementData } from '~/shared/utils/sticker-placement';

// One topic for everyone on the line. Its id comes from getLine: public once launched,
// server-keyed before (see lineTopicId).
export const LIVE_LINE_TOPIC_ID = 'line';
export const treeFarmLineTopic = (event: string, topicId: string) =>
  topicId === LIVE_LINE_TOPIC_ID
    ? (`${SignalTopic.TreeFarm}:${event}:line` as const)
    : (`${SignalTopic.TreeFarm}:${event}:line:${topicId}` as const);

/** One ornament just hung. The note, placer name and ornament art are not in the push; clients read them on demand. */
export type TreeFarmHungPush = {
  event: string;
  treeId: number;
  /** The tree's ornament count after this hang, and whether that filled it. */
  ornaments: number;
  full: boolean;
  /** ISO time the tree leaves the line, once full. */
  shipsAt: string | null;
  placement: PlacedSticker;
};

/** The hangs of one window, sent as one push when there was more than one. */
export type TreeFarmHungBatchPush = { event: string; hangs: TreeFarmHungPush[] };

/** Trees shipped off the line or staged onto it: the line's set of trees changed. */
export type TreeFarmLinePush = { event: string };

const isId = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0;

/** A hung push for this event, or null for anything else. */
export function readHungPush(raw: unknown, event: string): TreeFarmHungPush | null {
  const push = (raw ?? {}) as Partial<TreeFarmHungPush>;
  const p = (push.placement ?? {}) as Partial<PlacedSticker>;
  if (
    push.event !== event ||
    !isId(push.treeId) ||
    !isId(push.ornaments) ||
    typeof push.full !== 'boolean' ||
    !(push.shipsAt === null || typeof push.shipsAt === 'string') ||
    !isId(p.id) ||
    !isId(p.imageId) ||
    !isId(p.placerId) ||
    p.status !== 'approved' ||
    !isStickerPlacementData(p.data)
  )
    return null;
  return push as TreeFarmHungPush;
}

/** A line push for this event, or null for anything else. */
export function readLinePush(raw: unknown, event: string): TreeFarmLinePush | null {
  const push = (raw ?? {}) as Partial<TreeFarmLinePush>;
  return push.event === event ? { event } : null;
}

/**
 * The hangs in a hung push, single or batched, as the raw items to read with readHungPush; none
 * when a batch is not this event's.
 */
export function hungPushItems(raw: unknown, event: string): unknown[] {
  if (typeof raw !== 'object' || raw === null || !('hangs' in raw)) return [raw];
  const batch = raw as Partial<TreeFarmHungBatchPush>;
  return batch.event === event && Array.isArray(batch.hangs) ? batch.hangs : [];
}
