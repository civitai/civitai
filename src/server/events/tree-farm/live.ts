import { SignalMessages } from '~/server/common/enums';
import { previewTopicId } from '~/server/events/points/keys';
import { createHungPusher } from '~/server/events/tree-farm/hung-push';
import { logToAxiom } from '~/server/logging/client';
import { isFliptPublic } from '~/server/flipt/tester-segment';
import { getFeatureFliptKey } from '~/server/services/feature-flags.service';
import { TREE_FARM_2026_EVENT } from '~/shared/constants/treefarm2026.constants';
import type {
  TreeFarmHungBatchPush,
  TreeFarmHungPush,
  TreeFarmLinePush,
} from '~/shared/utils/tree-farm-live';
import { LIVE_LINE_TOPIC_ID, treeFarmLineTopic } from '~/shared/utils/tree-farm-live';
import { signalClient } from '~/utils/signal-client';

const EVENT = TREE_FARM_2026_EVENT;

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
// nothing, and a dropped push is caught up by the live polls of the line and the goal.
function send(target: SignalMessages, data: TreeFarmLinePush) {
  void sendToLine(target, data).catch((error) => logSendError(target, error));
}

// previewTopicId throws without a server secret: no preview push, never a failed hang.
const sendToLine = async (
  target: SignalMessages,
  data: TreeFarmHungPush | TreeFarmHungBatchPush | TreeFarmLinePush
) => signalClient.topicSend({ topic: treeFarmLineTopic(EVENT, await lineTopicId()), target, data });

const logSendError = (target: SignalMessages, error: unknown) =>
  logToAxiom({
    name: 'treefarm.live',
    type: 'warning',
    message: (error as Error).message,
    payload: { target },
  });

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

let hungPusher: ReturnType<typeof createHungPusher> | undefined;

/** Never awaited by the hang: queued, and sent with the window's other hangs. */
export const sendOrnamentHung = (hang: Parameters<typeof hungPush>[0]) => {
  hungPusher ??= createHungPusher({
    send: (data) => sendToLine(SignalMessages.TreeFarmHung, data),
  });
  hungPusher.add(hungPush(hang));
};

/**
 * The line's set of trees changed: viewers take the count and re-read the line. `shipped`: the trees
 * that left the line for the shipped list; null when the list changed some other way (a preview
 * reset, or a publish that did not finish), so viewers re-read it.
 */
export const sendLineChanged = (
  treesShipped: number | null,
  rungOpened = false,
  shipped: number[] | null = null
) => send(SignalMessages.TreeFarmLine, { event: EVENT, treesShipped, rungOpened, shipped });
