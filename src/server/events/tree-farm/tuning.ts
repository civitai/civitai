import { dbKV } from '~/server/db/db-helpers';
import { logToAxiom } from '~/server/logging/client';
import { createTtlMemo } from '~/server/utils/ttl-memoize';
import {
  TREE_LINE_SLOTS,
  TREE_LINE_SLOTS_KEY,
  TREE_LINE_SLOTS_MAX,
} from '~/shared/constants/treefarm2026.constants';

/** The row is hand-editable JSON: anything but a whole number in range falls back to the default. */
export function resolveLineSlots(value: unknown) {
  return typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= TREE_LINE_SLOTS_MAX
    ? value
    : TREE_LINE_SLOTS;
}

// Per pod for a minute: the line job stages every few seconds, and a size change can wait that long.
const lineSlotsMemo = createTtlMemo(
  async () => resolveLineSlots(await dbKV.get<unknown>(TREE_LINE_SLOTS_KEY)),
  60_000
);

/** The compiled size when the row cannot be read: the line keeps staging on a failed config read. */
export const getLineSlots = () => lineSlotsMemo().catch(() => TREE_LINE_SLOTS);

/**
 * Moderator tuning without a deploy. Other pods pick a change up within a minute. Lowering the line
 * size never pulls a tree: trees in the dropped slots stay until they ship, and the slots are not refilled.
 */
export async function setTreeFarmTuning({
  lineSlots,
  moderatorId,
}: {
  lineSlots?: number;
  moderatorId: number;
}) {
  if (lineSlots !== undefined) {
    const previous = resolveLineSlots(await dbKV.get<unknown>(TREE_LINE_SLOTS_KEY));
    await dbKV.set(TREE_LINE_SLOTS_KEY, lineSlots);
    lineSlotsMemo.clear();
    logToAxiom({
      type: 'info',
      name: 'tree-farm-tuning-set',
      payload: { key: TREE_LINE_SLOTS_KEY, value: lineSlots, previous, moderatorId },
    });
  }
  return { lineSlots: await getLineSlots() };
}
