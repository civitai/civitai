import { CosmeticShopItemStatus } from '~/shared/utils/prisma/enums';

/**
 * The listings that sell a sticker's top-ups: a published listing of the sticker itself, or of a
 * pack it is in. A top-up is sold while one exists, and a withdrawn sticker's top-ups are refunded
 * only once none does.
 */
export const stickerListingWhere = (cosmeticId: number) => ({
  status: CosmeticShopItemStatus.Published,
  OR: [{ cosmeticId }, { members: { some: { cosmeticId } } }],
});
