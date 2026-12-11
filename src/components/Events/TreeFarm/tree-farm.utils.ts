import type { CSSProperties } from 'react';
import { TREE_FARM_2026_ENDS_AT } from '~/shared/constants/treefarm2026.constants';
import type { TreeFarmGoal, TreeFarmMilestone, TreeFarmTree } from './tree-farm.types';
import { STICKER_MAX_SCALE_KEY } from '~/shared/utils/sticker-placement';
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
 * The goal response holds the opened rungs and the next one, in order. The fill runs from the last
 * opened rung's target to the next rung's.
 */
export function goalProgress(
  treesShipped: number,
  milestones: Pick<TreeFarmMilestone, 'at' | 'reached' | 'cosmetic'>[]
) {
  const next = milestones.find((m) => !m.reached) ?? null;
  // No rungs at all is the empty goal shown while loading, not a finished ladder.
  if (!next) return { next, fraction: milestones.length ? 1 : 0, remaining: 0 };
  // An empty bar, not a full one: full means every rung is open.
  if (next.at === null) return { next, fraction: 0, remaining: null };
  const prevAt = milestones.findLast((m) => m.reached && m.at !== null)?.at ?? 0;
  const fraction = Math.min(1, Math.max(0, (treesShipped - prevAt) / (next.at - prevAt)));
  return { next, fraction, remaining: Math.max(0, next.at - treesShipped) };
}

/**
 * When the next rung should open at the recent pace, or null with no target, nothing left to ship,
 * no ships in the window to project from, or a time at or after `endsAt`: trees stop shipping at the
 * end, so a later ETA promises an unlock that cannot happen.
 */
export function goalEta(
  remaining: number | null,
  pace: TreeFarmGoal['pace'],
  endsAt = TREE_FARM_2026_ENDS_AT
) {
  if (!pace || !remaining || pace.trees <= 0) return null;
  const hours = remaining / (pace.trees / pace.hours);
  const at = new Date(new Date(pace.asOf).getTime() + hours * 60 * 60 * 1000);
  return at < endsAt ? { hours, at } : null;
}

/** "Under an hour", "About 4 hours", "About 3 days". */
export function formatEtaDuration(hours: number) {
  if (hours < 1) return 'Under an hour';
  if (hours < 48) {
    const n = Math.round(hours);
    return `About ${n} hour${n === 1 ? '' : 's'}`;
  }
  return `About ${Math.round(hours / 24)} days`;
}

/**
 * What the sticker tray reads as a tree's placement space: nothing to pay, nothing free to claim,
 * and the ornament size ceiling the line reports. The server's own space for the tree post is
 * `off`, so a tree the client has not marked would show "not accepting stickers" instead.
 */
export const treePlacementSpace = (maxScale: number, open = true) =>
  ({
    mode: open ? 'auto' : 'off',
    price: 0,
    settings: { [STICKER_MAX_SCALE_KEY]: maxScale },
    freeSlotsRemaining: 0,
  } as const);

/** The viewer's owned ornaments for the tray: which to list, and which are spent for today. */
export function ornamentTray(mine: { ornaments: { cosmeticId: number; hungToday: boolean }[] }) {
  return {
    ids: new Set(mine.ornaments.map((o) => o.cosmeticId)),
    hungToday: new Set(mine.ornaments.filter((o) => o.hungToday).map((o) => o.cosmeticId)),
  };
}

/**
 * Where a freshly hung ornament lands before the player moves it (fractions of the tree): a
 * zig-zag down the tree, one step per ornament already on it, so a fuller tree starts lower.
 */
export function defaultSpot(hung: number) {
  const n = Math.max(0, Math.min(hung, TREE_CAPACITY - 1));
  const y = 0.2 + n * 0.03;
  const halfWidth = (0.34 * (y - 0.09)) / 0.83;
  const side = n % 2 === 0 ? -1 : 1;
  return { x: 0.5 + side * halfWidth * (0.3 + (n % 5) * 0.15), y };
}

/** Owned ornaments with the ones still hangable today first; each group keeps the server's order. */
export function orderOrnaments<T extends { hungToday: boolean }>(ornaments: T[]): T[] {
  return [...ornaments.filter((o) => !o.hungToday), ...ornaments.filter((o) => o.hungToday)];
}

/** The server sends a url only inside the domain ceiling; the viewer's own band is a mark to apply. */
export const canShowTreeImage = (image: { viewable: boolean; withinViewerLevel?: boolean }) =>
  image.viewable && image.withinViewerLevel === true;

export const firstOpenTree = (trees: TreeFarmTree[]) => trees.find((t) => t.status === 'line');

/** The ornament tiers, lowest first; the shelf lists them in this order. */
const ORNAMENT_TIERS = ['common', 'uncommon', 'rare', 'legendary'] as const;

/** A tier's place in ORNAMENT_TIERS, -1 for none or an unknown tier. */
const tierIndex = (tier: string | null | undefined) =>
  ORNAMENT_TIERS.indexOf(tier?.toLowerCase() as (typeof ORNAMENT_TIERS)[number]);

/**
 * An ornament tile's frame by tier, in the Mystery Box's rarity colours: uncommon a green border,
 * rare a blue border over a blue tint, legendary a gold foil border with a glow. Common is plain.
 */
export function ornamentFrameStyle(rank: number): CSSProperties | undefined {
  const tint = (c: string, pct: number) => `color-mix(in srgb, ${c} ${pct}%, var(--tile-bg))`;
  if (rank === 1)
    return {
      '--tier-border': 'color-mix(in srgb, #22c55e 60%, transparent)',
      '--tier-bg': 'var(--tile-bg)',
      '--tier-shadow': 'none',
    } as CSSProperties;
  if (rank === 2)
    return {
      '--tier-border': '#3b82f6',
      '--tier-bg': `linear-gradient(170deg, ${tint('#3b82f6', 16)}, var(--tile-bg) 70%)`,
      '--tier-shadow': '0 0 14px -6px #3b82f6',
    } as CSSProperties;
  if (rank >= 3)
    return {
      '--tier-border': 'transparent',
      '--tier-bg': `linear-gradient(160deg, ${tint(
        '#f59e0b',
        20
      )}, var(--tile-bg) 60%) padding-box, linear-gradient(135deg, #fde68a, #f59e0b, #b45309, #fde68a) border-box`,
      '--tier-shadow': '0 0 22px -4px #f59e0b',
    } as CSSProperties;
  return undefined;
}

/** An owned ornament's tier as the shelf's dress level; a starter has no tier and stays plain. */
export function ornamentTierRank(tier: string | null): number {
  return Math.max(0, tierIndex(tier));
}

/**
 * Items for sale grouped by the tier on their cosmetic, lowest tier first, each group cheapest
 * first. A tier outside the four, or none, goes last so an item is never hidden by a typo.
 */
export function groupByOrnamentTier<
  T extends { id: number; unitAmount: number; cosmetic?: { data: unknown } | null }
>(items: T[]): { tier: string; rank: number; items: T[] }[] {
  const tierOf = (item: T) => {
    const tier = (item.cosmetic?.data as { tier?: unknown } | null | undefined)?.tier;
    return typeof tier === 'string' ? tier.toLowerCase() : '';
  };
  const rank = (tier: string) => {
    const i = tierIndex(tier);
    return i === -1 ? ORNAMENT_TIERS.length : i;
  };
  const groups = new Map<string, T[]>();
  for (const item of items) groups.set(tierOf(item), [...(groups.get(tierOf(item)) ?? []), item]);
  return [...groups.entries()]
    .sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b))
    .map(([tier, list]) => ({
      tier,
      rank: rank(tier),
      items: [...list].sort((a, b) => a.unitAmount - b.unitAmount || a.id - b.id),
    }));
}

const REWARD_KINDS: Record<string, string> = {
  Badge: 'Badge',
  ProfileDecoration: 'Avatar Frame',
  ProfileBackground: 'Profile Background',
  NamePlate: 'Nameplate',
  ContentDecoration: 'Content Decoration',
  CardDecoration: 'Creator Card Glow',
};
const ANIMATED_SUFFIX = /\s*\(animated\)\s*$/i;

/** Rungs whose cosmetic is animated though its name has no "(Animated)". */
const ANIMATED_RUNGS = new Set(['nameplate']);

/** A milestone reward's title without "(Animated)", and its kind in Title Case: "Animated Badge". */
export function rewardLabel(name: string, type: string | null, rungId?: string) {
  const animated = ANIMATED_SUFFIX.test(name) || (!!rungId && ANIMATED_RUNGS.has(rungId));
  const kind = [animated && 'Animated', type && REWARD_KINDS[type]].filter(Boolean).join(' ');
  return { title: name.replace(ANIMATED_SUFFIX, ''), kind: kind || null };
}

/** A private tree's invite page; the code is the only thing that finds it. */
export const privateTreePath = (code: string) => `/events/treefarm2026/tree/${code}`;
