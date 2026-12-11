export type ShippedTreeLabel = { treeId: number; number: number | null };

// A busy hour ships a tree every few seconds; one celebration per window keeps it a moment.
export const SHIP_CELEBRATION_COOLDOWN_MS = 20_000;
// Ships this close together share one banner.
export const SHIP_CELEBRATION_GATHER_MS = 1_000;

/**
 * Collects shipped trees and plays them as one celebration: after the gather window, and never
 * sooner than the cooldown after the last one. Ships during the cooldown wait and play together.
 */
export function createShipCelebrationQueue(
  play: (trees: ShippedTreeLabel[]) => void,
  { cooldownMs = SHIP_CELEBRATION_COOLDOWN_MS, gatherMs = SHIP_CELEBRATION_GATHER_MS } = {}
) {
  let lastPlayAt = -Infinity;
  let pending: ShippedTreeLabel[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;

  const flush = () => {
    timer = null;
    lastPlayAt = Date.now();
    const trees = pending;
    pending = [];
    play(trees);
  };

  return {
    add(trees: ShippedTreeLabel[]) {
      const fresh = trees.filter((t) => !pending.some((p) => p.treeId === t.treeId));
      if (!fresh.length) return;
      pending.push(...fresh);
      if (timer) return;
      timer = setTimeout(flush, Math.max(gatherMs, lastPlayAt + cooldownMs - Date.now()));
    },
    dispose() {
      if (timer) clearTimeout(timer);
      timer = null;
      pending = [];
    },
  };
}

export function shipBannerText(trees: ShippedTreeLabel[]) {
  if (trees.length > 1) return `${trees.length} trees just shipped!`;
  const number = trees[0]?.number;
  return number != null ? `Tree #${number} just shipped!` : 'A tree just shipped!';
}
