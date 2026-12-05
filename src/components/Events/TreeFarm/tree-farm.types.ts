import type { QueueImage } from '~/server/utils/queue-image';
import type { TreeFarmMilestoneReason } from '~/shared/constants/treefarm2026.constants';
import type { SkyBand } from '~/shared/utils/north-pole-time';
import type { ComponentProps } from 'react';
import type { UserAvatar } from '~/components/UserAvatar/UserAvatar';

type UserAvatarProps = ComponentProps<typeof UserAvatar>;

export const TREE_FARM_EVENT = 'treefarm2026';
import { TREE_CAPACITY } from '~/shared/constants/treefarm2026.constants';
import type { TreeOrnamentScale } from '~/shared/constants/treefarm2026.constants';

export { TREE_CAPACITY };

export type TreeFarmTree = {
  treeId: number;
  slot: number;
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
  hungToday: boolean;
};

export type TreeFarmMine = {
  starterCosmeticId: number | null;
  ornaments: TreeFarmMyOrnament[];
  readyToday: number;
  nextResetAt: Date;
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

/** Key art on the image CDN. */
export const TREE_FARM_ART = {
  hero: 'bcbf8217-9cd7-4961-8067-30c7ce91f6bb',
  home: 'ad87f140-179c-4771-914c-89fcfae4bc47',
  /** Home slice scene; not a sky band, so it stays out of the crossfade. */
  homeSlice: '0f51c61f-8fdd-4b5f-8766-af13851b89b9',
  og: '12edfa87-5b44-401d-99ac-e510d2878c9f',
  starter: '3c8af7c3-d271-4257-954a-005285b98ff4',
} as const;

/** Header and banner art per band, pixel-aligned so a crossfade only changes the light. */
export const SKY_ART: Record<SkyBand, { hero: string; home: string }> = {
  night: { hero: TREE_FARM_ART.hero, home: TREE_FARM_ART.home },
  dawn: {
    hero: '8b7d873d-be39-4404-b269-6513fd645d31',
    home: '8411204c-e57c-457e-a83a-d588409a96af',
  },
  day: {
    hero: 'c01569c0-fa79-44d7-ae33-e0cea2e2172a',
    home: '8e9cd7b1-5a08-497e-939e-fb290296de28',
  },
  dusk: {
    hero: 'f6ef768d-a309-4960-b81b-02cb60398e77',
    home: '0d51afb2-0d31-4a4d-9426-f6f0de86d850',
  },
};
