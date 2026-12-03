import { SignalMessages } from '~/server/common/enums';
import { previewTopicId } from '~/server/events/points/keys';
import { logToAxiom } from '~/server/logging/client';
import { isFliptPublic } from '~/server/flipt/tester-segment';
import { getFeatureFliptKey } from '~/server/services/feature-flags.service';
import { TREE_FARM_2026_EVENT } from '~/shared/constants/treefarm2026.constants';
import type { TreeFarmHungPush, TreeFarmLinePush } from '~/shared/utils/tree-farm-live';
import { LIVE_LINE_TOPIC_ID, treeFarmLineTopic } from '~/shared/utils/tree-farm-live';
import { signalClient } from '~/utils/signal-client';

const EVENT = TREE_FARM_2026_EVENT;

/** treeFarm2026 is on for everyone, not only testers: the event is launched. */
export async function isTreeFarmLaunched() {
  const fliptKey = getFeatureFliptKey('treeFarm2026');
  return !!fliptKey && (await isFliptPublic(fliptKey));
}

/**
 * The line topic's id. Until launch only testers may read the line, so its topic is keyed with the
 * server secret and handed out by getLine, which is gated; once launched it is public. Keyed by
 * launch, not by the start time, so a launch held past the start keeps it keyed.
 */
export const lineTopicId = async (launched: () => Promise<boolean> = isTreeFarmLaunched) =>
  (await launched()) ? LIVE_LINE_TOPIC_ID : previewTopicId(EVENT, 'tree-farm:line');

// One send per change, never awaited by the caller: a slow or down signals service costs the hang
// nothing, and a dropped push is caught up by the line's poll.
function send(target: SignalMessages, data: TreeFarmHungPush | TreeFarmLinePush) {
  // previewTopicId throws without a server secret: no preview push, never a failed hang.
  void lineTopicId()
    .then((topicId) =>
      signalClient.topicSend({ topic: treeFarmLineTopic(EVENT, topicId), target, data })
    )
    .catch((error) => logSendError(target, error));
}

const logSendError = (target: SignalMessages, error: unknown) =>
  logToAxiom({
    name: 'treefarm.live',
    type: 'warning',
    message: (error as Error).message,
    payload: { target },
  });

/** `placement` is the sticker listing's own view of the row, so the push shows what the listing does. */
export function hungPush(hang: {
  treeId: number;
  ornaments: number;
  full: boolean;
  shipsAt: Date | null;
  placement: TreeFarmHungPush['placement'];
}): TreeFarmHungPush {
  return {
    event: EVENT,
    treeId: hang.treeId,
    ornaments: hang.ornaments,
    full: hang.full,
    shipsAt: hang.shipsAt?.toISOString() ?? null,
    placement: hang.placement,
  };
}

export const sendOrnamentHung = (hang: Parameters<typeof hungPush>[0]) =>
  send(SignalMessages.TreeFarmHung, hungPush(hang));

/** The line's set of trees changed (a ship, a stage, a reset): viewers re-read it. */
export const sendLineChanged = () => send(SignalMessages.TreeFarmLine, { event: EVENT });
