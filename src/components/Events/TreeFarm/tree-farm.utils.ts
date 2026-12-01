import type { TreeFarmMilestone, TreeFarmTree } from './tree-farm.types';
import { TREE_CAPACITY } from './tree-farm.types';

export const treeFill = (tree: Pick<TreeFarmTree, 'ornaments'>) =>
  Math.min(1, Math.max(0, tree.ornaments / TREE_CAPACITY));

/** Whole seconds until `shipsAt`, never negative; null with no ship time or before the clock mounts. */
export function secondsUntil(shipsAt: Date | null, now: Date | null): number | null {
  if (!shipsAt || !now) return null;
  return Math.max(0, Math.ceil((shipsAt.getTime() - now.getTime()) / 1000));
}

export const formatCountdown = (seconds: number) =>
  `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;

/**
 * Rungs are spaced evenly because the milestone ladder is steeply nonlinear; the fill moves between
 * neighbouring rungs in proportion to trees shipped.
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

/**
 * What the sticker tray reads as a tree's placement space: nothing to pay, nothing free to claim,
 * default ceilings. The server's own space for the tree post is `off`, so a tree the client has not
 * marked would show "not accepting stickers" instead.
 */
export const TREE_PLACEMENT_SPACE = {
  mode: 'auto',
  price: 0,
  settings: {},
  freeSlotsRemaining: 0,
} as const;

/** The viewer's owned ornaments for the tray: which to list, and which are spent for today. */
export function ornamentTray(mine: { ornaments: { cosmeticId: number; hungToday: boolean }[] }) {
  return {
    ids: new Set(mine.ornaments.map((o) => o.cosmeticId)),
    hungToday: new Set(mine.ornaments.filter((o) => o.hungToday).map((o) => o.cosmeticId)),
  };
}

/** Where a freshly hung ornament lands before the player moves it (fractions of the tree). */
export const DEFAULT_SPOT = { x: 0.5, y: 0.55 };

/** The ornament "Hang" drops: the starter first, else any other not yet hung today. */
export function nextOrnament(mine: {
  starterCosmeticId: number | null;
  ornaments: { cosmeticId: number; hungToday: boolean }[];
}): number | null {
  const ready = mine.ornaments.filter((o) => !o.hungToday);
  return (
    (ready.find((o) => o.cosmeticId === mine.starterCosmeticId) ?? ready[0])?.cosmeticId ?? null
  );
}

/** The server sends a url only inside the domain ceiling; the viewer's own band is a mark to apply. */
export const canShowTreeImage = (image: { viewable: boolean; withinViewerLevel?: boolean }) =>
  image.viewable && image.withinViewerLevel === true;

export const firstOpenTree = (trees: TreeFarmTree[]) => trees.find((t) => t.status === 'line');
