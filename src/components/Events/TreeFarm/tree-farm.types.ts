import type { ComponentProps } from 'react';
import type { UserAvatar } from '~/components/UserAvatar/UserAvatar';

type UserAvatarProps = ComponentProps<typeof UserAvatar>;

export const TREE_FARM_EVENT = 'treefarm2026';
export const TREE_CAPACITY = 20;

export type TreeFarmTree = {
  treeId: number;
  slot: 0 | 1 | 2;
  imageId: number;
  postId: number;
  image: { url: string; width: number; height: number; nsfwLevel: number; type: 'image' };
  ornaments: number;
  status: 'line' | 'full';
  shipsAt: Date | null;
};

export type TreeFarmLine = {
  capacity: typeof TREE_CAPACITY;
  treesShipped: number;
  trees: TreeFarmTree[];
};

export type TreeFarmMine = {
  starterCosmeticId: number | null;
  ornaments: { cosmeticId: number; hungToday: boolean }[];
  readyToday: number;
  nextResetAt: Date;
};

export type TreeFarmStarter = { id: number; name: string; type: string; data: unknown };

export type TreeFarmMilestone = {
  id: string;
  at: number;
  reached: boolean;
  cosmetic: { id: number; name: string; type: string; data: unknown } | null;
  claimUrl: string | null;
};

export type TreeFarmGoal = {
  treesShipped: number;
  claimsCloseAt: Date;
  milestones: TreeFarmMilestone[];
};
export type TreeFarmMyMilestone = {
  id: string;
  cosmeticId: number | null;
  claimable: boolean;
  claimed: boolean;
};

export type TreeFarmBoard = 'ornaments' | 'trees';
export type TreeFarmLeaderboard = {
  rows: { rank: number; count: number; user: NonNullable<UserAvatarProps['user']> }[];
  updatedAt: Date | null;
};
export type TreeFarmMyRanks = Record<TreeFarmBoard, { rank: number | null; count: number }>;

/** Key art on the image CDN (direction C, "Shipping day"). */
export const TREE_FARM_ART = {
  hero: 'bcbf8217-9cd7-4961-8067-30c7ce91f6bb',
  home: 'ad87f140-179c-4771-914c-89fcfae4bc47',
  og: '12edfa87-5b44-401d-99ac-e510d2878c9f',
} as const;
