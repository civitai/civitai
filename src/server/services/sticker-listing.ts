import { CosmeticShopItemStatus } from '~/shared/utils/prisma/enums';

/**
 * The listings that sell a sticker's top-ups: a published listing of the sticker itself, or of a
 * pack it is in.
 */
export const stickerListingWhere = (cosmeticId: number) => ({
  status: CosmeticShopItemStatus.Published,
  OR: [{ cosmeticId }, { members: { some: { cosmeticId } } }],
});
