import { dbRead, dbWrite } from '~/server/db/client';
import { throwBadRequestError } from '~/server/utils/errorHandling';
import { isOrnamentData } from '~/shared/utils/ornament';
import { CosmeticType } from '~/shared/utils/prisma/enums';
import { countStickerPlacements } from '~/shared/utils/sticker-token';

/**
 * For a surface where stickers are free but owned: refuses a sticker the save adds and its author
 * does not hold. One already in `previousContent` stays, so a later refund or a moderator's edit
 * cannot block the save.
 */
export async function assertOwnsNewStickers({
  userId,
  content,
  previousContent,
  kind,
}: {
  userId: number;
  content: string;
  previousContent?: string | null;
  kind: 'article' | 'model';
}) {
  const stored = countStickerPlacements(previousContent ?? '', 'span');
  const added = [...countStickerPlacements(content, 'span').keys()].filter((id) => !stored.has(id));
  if (!added.length) return;

  // primary: a sticker bought a moment ago must be usable.
  const holdings = await dbWrite.userCosmetic.findMany({
    where: { userId, cosmeticId: { in: added }, cosmetic: { type: CosmeticType.Sticker } },
    select: { cosmeticId: true, cosmetic: { select: { data: true } } },
  });
  if (holdings.some((holding) => isOrnamentData(holding.cosmetic.data)))
    throw throwBadRequestError('Ornaments go on Tree Farm trees only. Remove it to save.');
  const owned = new Set(holdings.map((holding) => holding.cosmeticId));
  const missing = added.filter((id) => !owned.has(id));
  if (!missing.length) return;

  // Named from the record: the content's own label is whatever the client sent.
  const stickers = await dbRead.cosmetic.findMany({
    where: { id: { in: missing }, type: CosmeticType.Sticker },
    select: { name: true },
  });
  throw throwBadRequestError(
    stickers.length
      ? `The ${kind}'s author doesn't own these stickers: ${stickers
          .map(({ name }) => name)
          .join(', ')}. Remove them to save.`
      : "One of the stickers you added doesn't exist. Remove it to save."
  );
}
