import type { StatusFilter } from '~/components/CreatorShop/Submit/review-queue-query';
import type { StickerPlacementRating } from '~/shared/constants/cosmetic-flags.constants';
import { CosmeticShopItemStatus, CosmeticType } from '~/shared/utils/prisma/enums';
import { getDisplayName } from '~/utils/string-helpers';
import type { RouterOutput } from '~/types/router';

export type ReviewQueueItem = RouterOutput['creatorShop']['getReviewQueue']['items'][number];

export const statusTabs: { label: string; value: StatusFilter }[] = [
  { label: 'Pending', value: CosmeticShopItemStatus.PendingReview },
  { label: 'Changes requested', value: CosmeticShopItemStatus.RequestedChanges },
  { label: 'Published', value: CosmeticShopItemStatus.Published },
  { label: 'Rejected', value: CosmeticShopItemStatus.Rejected },
  { label: 'Archived', value: CosmeticShopItemStatus.Archived },
  { label: 'All', value: 'all' },
];

export function statusMeta(status: CosmeticShopItemStatus): { label: string; color: string } {
  switch (status) {
    case CosmeticShopItemStatus.PendingReview:
      return { label: 'Pending', color: 'yellow' };
    case CosmeticShopItemStatus.RequestedChanges:
      return { label: 'Changes requested', color: 'orange' };
    case CosmeticShopItemStatus.Published:
      return { label: 'Published', color: 'green' };
    case CosmeticShopItemStatus.Rejected:
      return { label: 'Rejected', color: 'red' };
    case CosmeticShopItemStatus.Archived:
      return { label: 'Archived', color: 'gray' };
    default:
      return { label: getDisplayName(status), color: 'gray' };
  }
}

export type ReviewKind =
  | 'badge'
  | 'frame'
  | 'profileBackground'
  | 'sidebarBackground'
  | 'sticker'
  | 'pack'
  | 'mysteryPack'
  | 'other';

export function reviewKindOf(item: {
  cosmetic?: { type: CosmeticType } | null;
  itemDefinitionId?: number | null;
}): ReviewKind {
  if (item.itemDefinitionId != null) return 'mysteryPack';
  if (!item.cosmetic) return 'pack';
  switch (item.cosmetic.type) {
    case CosmeticType.Badge:
      return 'badge';
    case CosmeticType.ProfileDecoration:
      return 'frame';
    case CosmeticType.ProfileBackground:
      return 'profileBackground';
    case CosmeticType.SidebarBackground:
      return 'sidebarBackground';
    case CosmeticType.Sticker:
      return 'sticker';
    default:
      return 'other';
  }
}

export function itemTypeLabel(item: {
  cosmetic?: { type: CosmeticType } | null;
  itemDefinitionId?: number | null;
}) {
  const kind = reviewKindOf(item);
  if (kind === 'frame') return 'Avatar frame';
  if (kind === 'pack') return 'Pack';
  if (kind === 'mysteryPack') return 'Mystery pack';
  return item.cosmetic ? getDisplayName(item.cosmetic.type) : 'Item';
}

export const placementRatingDescriptions: Record<StickerPlacementRating, string> = {
  any: 'Can be placed on any image.',
  sfwOnly:
    'Blocks placing it on R, X or XXX images, and hides it where it is already placed on one.',
  nsfwOnly:
    'Blocks placing it on PG or PG-13 images, and hides it where it is already placed on one.',
};
