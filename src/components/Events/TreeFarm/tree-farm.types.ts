import type { QueueImage } from '~/server/utils/queue-image';
import type { TreeFarmMilestoneReason } from '~/shared/constants/treefarm2026.constants';
import type { SkyBand } from '~/shared/utils/north-pole-time';
import type { ComponentProps } from 'react';
import type { UserAvatar } from '~/components/UserAvatar/UserAvatar';

type UserAvatarProps = ComponentProps<typeof UserAvatar>;

export const TREE_FARM_EVENT = 'treefarm2026';
/**
 * `event.getAccess`'s input for the Tree Farm. The home page's server prefetch and
 * `useTreeFarmAccess` both send this one object, so the prefetched answer is the one the hook reads.
 * Frozen: it is shared across server requests.
 */
export const TREE_FARM_ACCESS_INPUT = Object.freeze({ event: TREE_FARM_EVENT });
import { TREE_CAPACITY } from '~/shared/constants/treefarm2026.constants';
import type { TreeOrnamentScale } from '~/shared/constants/treefarm2026.constants';

export { TREE_CAPACITY };

export type TreeFarmTree = {
  treeId: number;
  slot: number;
  /** Tree N as the line shows it: a running count, not the slot. */
  number: number;
  imageId: number;
  postId: number;
  image: QueueImage<{
    id: number;
    url: string;
    width: number | null;
    height: number | null;
    nsfwLevel: number;
    type: string;
  }> | null;
  ornaments: number;
  status: 'line' | 'full';
  shipsAt: Date | null;
};

export type TreeFarmLine = {
  capacity: typeof TREE_CAPACITY;
  /** Signals topic for live hangs and ships; null when the preview topic cannot be keyed. */
  liveTopic: string | null;
  treesShipped: number;
  trees: TreeFarmTree[];
  ornamentScale: TreeOrnamentScale;
};

export type TreeFarmMyOrnament = {
  cosmeticId: number;
  name: string;
  url: string | null;
  shape: string | null;
  color: string | null;
  tier: string | null;
  /** Recharging: hung, and its readyAt is still ahead. */
  hungToday: boolean;
  /** When a recharging ornament can hang again; null when ready. */
  readyAt: Date | null;
};

/** Civchan's state for the viewer; null while her UI flag is off for them, unless they have her on. */
export type TreeFarmAutoHang = {
  on: boolean;
  eligible: boolean;
  member: boolean;
  ornaments: number;
  hungByCivchanToday: number;
  optedOut: number[];
};

export type TreeFarmMine = {
  starterCosmeticId: number | null;
  ornaments: TreeFarmMyOrnament[];
  readyToday: number;
  /** The soonest a recharging ornament is ready; null when none is recharging. */
  nextReadyAt: Date | null;
  autoHang?: TreeFarmAutoHang | null;
};

export type TreeFarmStarter = { id: number; name: string; type: string; data: unknown };

export type TreeFarmMilestone = {
  id: string;
  /** Null on the next rung until its target is picked. */
  at: number | null;
  reached: boolean;
  cosmetic: { id: number; name: string; type: string; data: unknown } | null;
  claimUrl: string | null;
  claimsCloseAt: Date;
};

/** A rung past the next one: shown by name with a placeholder shaped by its cosmetic `type`. */
export type TreeFarmLockedMilestone = { id: string; name: string; type: string | null };

export type TreeFarmGoal = {
  treesShipped: number;
  /** Trees shipped over the trailing `hours`, as of `asOf`; null until a board run has counted it. */
  pace?: { trees: number; hours: number; asOf: Date } | null;
  claimsCloseAt: Date;
  milestones: TreeFarmMilestone[];
  lockedMilestones: TreeFarmLockedMilestone[];
};
export type TreeFarmMyMilestone = {
  id: string;
  cosmeticId: number | null;
  claimable: boolean;
  claimed: boolean;
  reason: TreeFarmMilestoneReason;
};

export type TreeFarmBoard = 'ornaments' | 'trees';
export type TreeFarmLeaderboard = {
  rows: {
    rank: number;
    count: number;
    user: NonNullable<UserAvatarProps['user']> | null;
    /** The ornament they picked to show off, while they hold it and it may be shown; else null. */
    ornament: { cosmeticId: number; name: string; url: string } | null;
  }[];
  updatedAt: Date | null;
};
export type TreeFarmMyRanks = Record<TreeFarmBoard, { rank: number | null; count: number }>;

export type { SkyBand };
/** The shape of the backend's skyBlendAt(): draw `from`, then `to` over it at opacity `blend`. */
export type SkyBlend = { from: SkyBand; to: SkyBand; blend: number };

/** The ornament tile colour, shared by the shop shelf and owned cards so a tier dresses the same. */
export const TREE_FARM_TIER_COLOR = 'var(--mantine-color-red-5)';

/** Key art on the image CDN. */
export const TREE_FARM_ART = {
  hero: '96fff4a0-08cf-4a2d-a638-9ea6df43c7cf',
  home: '16df2856-ce7c-4f30-aac1-6378d1196a70',
  /** Home slice scene; not a sky band, so it stays out of the crossfade. */
  homeSlice: 'af773273-d094-4d26-a33a-5301852d72c3',
  og: '12edfa87-5b44-401d-99ac-e510d2878c9f',
  starter: '3c8af7c3-d271-4257-954a-005285b98ff4',
  shippedEmpty: 'bc963d6b-cefb-406e-8636-527c7fa4057b',
  /** Transparent: request it with `optimized`, or the CDN serves a JPEG with no alpha. */
  civchan: '6ca13275-1eb2-4f43-84e7-9e8fcde63adc',
} as const;

export const TREE_FARM_FALLBACK_NAME = 'A tree farmer';

/** Invitation banner image id on the image CDN; the card renders without a banner when null. */
export const TREE_FARM_CELEBRATION_ART: string | null = '44a93277-1c22-4461-9c64-492c4f38ae47';

/** The music video the hero's Watch button opens; `duration` is the file's own length in seconds. */
export const TREE_FARM_HERO_VIDEO = {
  id: '4f81d678-ecba-441d-a2f1-b26189b6a61c',
  title: 'Holiday Tree Farm',
  duration: 35.029,
};

/** Header and banner art per band, pixel-aligned so a crossfade only changes the light. */
export const SKY_ART: Record<SkyBand, { hero: string; home: string }> = {
  night: { hero: TREE_FARM_ART.hero, home: TREE_FARM_ART.home },
  dawn: {
    hero: 'a4183d3d-ac42-42ed-ac4b-c3180b4df5c4',
    home: '4839473a-0e66-4876-9010-88af91f32496',
  },
  day: {
    hero: '67313b0d-e455-488b-85b9-28a30d2a4baa',
    home: '6b7c5a34-5446-4b1c-9220-c5ce67c72f21',
  },
  dusk: {
    hero: '5283eb17-c64f-4878-b61b-f8c3f8b270b7',
    home: '09468b12-7907-4037-86c3-4d03ab1d5f53',
  },
};
