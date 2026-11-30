import type { TreeFarmMilestone, TreeFarmTree } from './tree-farm.types';
import { TREE_CAPACITY } from './tree-farm.types';

export const treeFill = (tree: Pick<TreeFarmTree, 'ornaments'>) =>
  Math.min(1, Math.max(0, tree.ornaments / TREE_CAPACITY));

/** Whole seconds until `shipsAt`, never negative; null when the tree is not loading. */
export function secondsUntil(shipsAt: Date | null, now: Date | null): number | null {
  if (!shipsAt || !now) return null;
  return Math.max(0, Math.ceil((shipsAt.getTime() - now.getTime()) / 1000));
}

export const formatCountdown = (seconds: number) =>
  `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;

/**
 * Rungs are spaced evenly along the bar, since the ladder is steeply nonlinear (50 to 5,000); the
 * fill moves between neighbouring rungs in proportion to trees shipped.
 */
export function goalProgress(
  treesShipped: number,
  milestones: Pick<TreeFarmMilestone, 'at' | 'cosmetic'>[]
) {
  const sorted = [...milestones].sort((a, b) => a.at - b.at);
  const next = sorted.find((m) => m.at > treesShipped) ?? null;
  const reached = sorted.filter((m) => m.at <= treesShipped).length;
  const prevAt = reached ? sorted[reached - 1].at : 0;
  const span = next ? (treesShipped - prevAt) / (next.at - prevAt) : 0;
  const fraction = sorted.length ? Math.min(1, (reached + span) / sorted.length) : 0;
  return { next, fraction, remaining: next ? next.at - treesShipped : 0 };
}
