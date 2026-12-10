import { Prisma } from '@prisma/client';
import { ImageSort } from '~/server/common/enums';
import { moderatorEditorCover, type EditorViewer } from '~/server/common/image-visibility';
import { strangerCoverPicker } from '~/server/services/collection-cover-visibility';
import { dbRead, dbWrite } from '~/server/db/client';
import { throwOnBlockedUserContent } from '~/server/services/blocklist.service';
import {
  expandBlurbs,
  getReferencedBlurbIds,
  reconcileBlurbReferences,
} from '~/server/services/blurb-materialize.service';
import { throwBadRequestError } from '~/server/utils/errorHandling';
import {
  assertEventShopItemPurchasable,
  createEventShopItemVisibility,
  isItemOfEvent,
  isEventShopItemData,
} from '~/server/events/event-shop-item';
import { cosmeticCache, refreshOwnedStickerCache } from '~/server/redis/caches';
import { dbReadFallbackCounter } from '~/server/prom/client';
import { logToAxiom } from '~/server/logging/client';
import { homeBlockCacheBust } from '~/server/services/home-block-cache.service';
import type { GetByIdInput } from '~/server/schema/base.schema';
import { TransactionType } from '~/shared/constants/buzz.constants';
import type {
  CosmeticPurchaseMeta,
  CosmeticShopItemHistoryChange,
  CosmeticShopItemMeta,
  CosmeticShopSectionMeta,
  GetAllCosmeticShopSections,
  GetPaginatedCosmeticShopItemInput,
  GetPreviewImagesInput,
  GetShopInput,
  PurchaseCosmeticShopItemInput,
  ToggleWishlistShopItemInput,
  UpdateCosmeticShopSectionsOrderInput,
  UpsertCosmeticInput,
  UpsertCosmeticShopItemInput,
  UpsertCosmeticShopSectionInput,
  SetShopItemEventTagsInput,
  ShopItemSectionInput,
} from '~/server/schema/cosmetic-shop.schema';
import {
  computeCreatorShopSplit,
  PACK_FILTER_VALUE,
  LIVE_SELLER_SHOP_ITEM_WHERE,
  PACK_SHOP_ITEM_WHERE,
} from '~/server/schema/creator-shop.schema';
import type { ImageMetaProps } from '~/server/schema/image.schema';
import { cosmeticShopItemSelect } from '~/server/selectors/cosmetic-shop.selector';
import {
  getSoldCounts,
  withSoldCount,
  withSoldCounts,
} from '~/server/services/cosmetic-shop-sold-count';
import { imageSelect } from '~/server/selectors/image.selector';
import {
  createBuzzTransaction,
  createMultiAccountBuzzTransaction,
  refundMultiAccountTransaction,
} from '~/server/services/buzz.service';
import type { FeatureAccess } from '~/server/services/feature-flags.service';
import { getBlockedPairIds } from '~/server/services/user-preferences.service';
import {
  createEntityImages,
  getAllImages,
  enqueueImageIngestion,
} from '~/server/services/image.service';
import { updateCosmetic, validateStickerCosmetic } from '~/server/services/cosmetic.service';
import {
  diffSectionItems,
  logSectionPlacements,
} from '~/server/services/cosmetic-shop-featured-log.service';
import type { Tracker } from '~/server/clickhouse/client';
import {
  excludeDeletedShopListing,
  SHOP_VERDICT_TRANSACTION,
} from '~/server/services/creator-shop-labels.service';
import { getPackMembers, purchaseCosmeticPack } from '~/server/services/cosmetic-pack.service';
import { delistPacksContaining } from '~/server/services/creator-shop-pack.service';
import { appendItemHistory, shopItemDisplayMeta } from '~/server/services/creator-shop.data';
import { lockShopItem } from '~/server/services/creator-shop-lock';
import { isOrnamentData } from '~/shared/utils/ornament';
import { stickerUsesFromCosmeticData } from '~/shared/utils/sticker-token';
import {
  getCosmeticArtworkUrl,
  queueCosmeticPerceptualHash,
} from '~/server/services/cosmetic-phash.service';
import {
  isPrismaLockTimeout,
  isPrismaUniqueViolation,
  throwNotFoundError,
  throwRateLimitError,
  withRetries,
} from '~/server/utils/errorHandling';
import {
  assertConfirmedPrice,
  beginShopPurchase,
  chargeForShopPurchase,
  chargeRetryOptions,
  claimShopPurchase,
  claimShopPurchaseUnderLock,
  countDailyBlueClaims,
  findShopPurchaseClaim,
  markClaimPaid,
  purchaseStateUnknown,
  refundCallOptions,
  refundClaimedCharge,
  resumeShopPurchase,
  runPurchaseChecks,
} from '~/server/services/shop-purchase-charge';
import {
  countShopItemSaleAfterGrant,
  setShopItemSaleCount,
} from '~/server/services/cosmetic-shop-sale-count';
import { ITEM_HOLDER_BUSY_MESSAGE, lockItemHolder } from '~/server/services/item-holder-lock';
import { purchaseMysteryBox } from '~/server/services/mystery-box.service';
import { DEFAULT_PAGE_SIZE, getPagination, getPagingData } from '~/server/utils/pagination-helpers';
import {
  CollectionType,
  CosmeticShopItemStatus,
  CosmeticType,
  HomeBlockType,
  MediaType,
  MetricTimeframe,
} from '~/shared/utils/prisma/enums';
import { syncEventRosterMember } from '~/server/events/points/roster-sync';
import type { BuzzSpendType } from '~/shared/constants/buzz.constants';

/**
 * 🔴 REFUSALS IN THIS FUNCTION ARE 400s, AND THAT IS LOAD-BEARING FOR MONEY.
 *
 * They used to be bare `Error`s, which tRPC wraps as INTERNAL_SERVER_ERROR — so
 * "you already own this" and "the database fell over" arrived at the client
 * identically. The sticker purchase flow has to decide whether a failed attempt
 * may have charged, and with no code to read it was matching on message TEXT,
 * which was wrong for seven of the ten sentences this file actually throws.
 *
 * The rule is now structural: a 4xx means nothing was charged and the next press
 * is a new intent; anything else — including no response at all — means it might
 * have, so the idempotency key is held rather than reissued.
 *
 * ⚠️ So a refusal here must NOT be raised for an ambiguous failure. An empty
 * `transactionCount` stays a 500, and so does any post-charge failure whose
 * money state is unknown (see shop-purchase-charge.ts). A grant failure whose
 * refund went through is a refusal: the money is back.
 */
export const getShopItemById = async ({ id }: GetByIdInput) => {
  const shopItemFindArgs = {
    where: {
      id,
    },
    select: cosmeticShopItemSelect,
  } as const;
  return dbRead.cosmeticShopItem
    .findUniqueOrThrow(shopItemFindArgs)
    .catch(() => {
      dbReadFallbackCounter.inc({ entity: 'cosmeticShopItem', caller: 'getShopItemById' });
      return dbWrite.cosmeticShopItem.findUniqueOrThrow(shopItemFindArgs);
    })
    .then(async (item) => (await withSoldCounts([item]))[0]);
};

export const getPaginatedCosmeticShopItems = async (input: GetPaginatedCosmeticShopItemInput) => {
  const { limit = DEFAULT_PAGE_SIZE, page } = input || {};
  const { take, skip } = getPagination(limit, page);

  // Mystery box listings have their own builder; here a NULL cosmetic would read as a pack.
  const where: Prisma.CosmeticShopItemFindManyArgs['where'] = { itemDefinitionId: null };
  const cosmeticWhere: Prisma.CosmeticFindManyArgs['where'] = {};

  if (input.name) {
    const term = input.name.trim();
    // INT4-bounded — an oversized pasted id would fail the whole query.
    const termId = /^\d+$/.test(term) && Number(term) <= 2147483647 ? Number(term) : undefined;
    // Match item title, cosmetic name, or the creator (username / raw id).
    where.OR = [
      { title: { contains: term, mode: 'insensitive' } },
      { cosmetic: { name: { contains: term, mode: 'insensitive' } } },
      { cosmetic: { creator: { username: { contains: term, mode: 'insensitive' } } } },
      ...(termId ? [{ cosmetic: { createdById: termId } }] : []),
    ];
  }
  if (input.ids?.length) where.id = { in: input.ids };
  if (input.types && input.types.length) cosmeticWhere.type = { in: input.types };
  if (input.archived === false) {
    // Archiving stamps `archivedAt` without reliably moving `status`, so
    // `archivedAt` is the load-bearing signal; the status guard is belt-and-
    // suspenders. Placed before the publishedCreatorOnly branch so its stricter
    // `status = Published` still wins when both are set.
    where.archivedAt = null;
    where.status = { not: CosmeticShopItemStatus.Archived };
  } else if (input.archived === true) {
    where.archivedAt = { not: null };
  }
  if (input.publishedCreatorOnly) {
    where.status = CosmeticShopItemStatus.Published;
    cosmeticWhere.createdById = { not: null };
  }

  if (Object.keys(cosmeticWhere).length > 0) where.cosmetic = cosmeticWhere;

  const items = await dbRead.cosmeticShopItem.findMany({
    where,
    take,
    skip,
    select: cosmeticShopItemSelect,
    // These are picked for featuring, where newly approved is what's fresh.
    orderBy: input.publishedCreatorOnly
      ? [{ reviewedAt: { sort: 'desc', nulls: 'last' } }, { createdAt: 'desc' }]
      : { createdAt: 'desc' },
  });

  const [withSold, count] = await Promise.all([
    withSoldCounts(items),
    dbRead.cosmeticShopItem.count({ where }),
  ]);

  return getPagingData({ items: withSold, count: (count as number) ?? 0 }, limit, page);
};

export const upsertCosmetic = async (
  input: UpsertCosmeticInput,
  deps?: Parameters<typeof updateCosmetic>[1]
) => {
  const { id, videoUrl, name, description, type, source, permanentUnlock, data, unsetData } = input;

  if (id)
    return updateCosmetic(
      {
        id,
        data: {
          videoUrl,
          name,
          description,
          type,
          source,
          permanentUnlock,
          data: data as Prisma.InputJsonValue | undefined,
        },
        unsetData,
      },
      deps
    );

  // Create — schema-level refinement guarantees these are present.
  if (!name || !type || !source) {
    throw new Error('name, type, and source are required to create a cosmetic');
  }

  await validateStickerCosmetic({ type, data });

  const cosmetic = await dbWrite.cosmetic.create({
    data: {
      name,
      description: description ?? null,
      type,
      source,
      permanentUnlock: permanentUnlock ?? false,
      data: (data ?? {}) as Prisma.InputJsonValue,
      videoUrl: videoUrl ?? null,
    },
  });

  const url = getCosmeticArtworkUrl(cosmetic.data);
  if (url) queueCosmeticPerceptualHash({ id: cosmetic.id, url });

  return cosmetic;
};

/**
 * Refuses a Trophy, or a creatorless cosmetic any Knights of New Order shop item (active or retired)
 * references. Returns the row it read.
 */
async function assertNotKnightsCosmetic(cosmeticId: number) {
  const cosmetic = await dbWrite.cosmetic.findUnique({
    where: { id: cosmeticId },
    select: { source: true, createdById: true },
  });
  const knightsExclusive =
    cosmetic?.source === 'Trophy' ||
    (cosmetic?.createdById == null &&
      !!(await dbWrite.knightsShopItem.findFirst({ where: { cosmeticId }, select: { id: true } })));
  if (knightsExclusive)
    throw new Error(
      'This cosmetic belongs to Knights of New Order and cannot be listed in the shop'
    );
  return cosmetic;
}

export const upsertCosmeticShopItem = async ({
  userId,
  isModerator,
  availableQuantity,
  availableTo,
  availableFrom,
  id,
  archived,
  videoUrl,
  meta: formMeta,
  ...cosmeticShopItem
}: UpsertCosmeticShopItemInput & { userId: number; isModerator?: boolean }) => {
  // Read on the writer: this row gates a write (the pack refusal and the
  // quantity check below), and a lagging replica returning nothing would skip
  // both while the update still ran against the primary.
  const existingItem = id
    ? await dbWrite.cosmeticShopItem.findUnique({
        where: { id },
        select: {
          id: true,
          cosmeticId: true,
          addedById: true,
          _count: {
            select: {
              purchases: true,
            },
          },
        },
      })
    : undefined;

  if (availableTo && availableFrom && availableTo < availableFrom) {
    throw new Error('Available to date cannot be before available from date');
  }

  if (
    existingItem &&
    availableQuantity &&
    availableQuantity !== null &&
    availableQuantity < existingItem?._count.purchases
  ) {
    throw new Error('Cannot set available quantity to less than the amount of purchases');
  }

  // A pack has no cosmetic and none of this form's economics — no price floor
  // over its members, no snapshot to re-take. Today a required `cosmeticId`
  // happens to reject it; that is an accident of the schema, and the moment
  // anyone widens that field this becomes a floor-bypassing pack price editor.
  if (id && !existingItem) throw new Error('Shop item not found');
  if (id && existingItem?.cosmeticId == null)
    throw new Error('Packs are edited through the pack editor');
  const cosmetic =
    cosmeticShopItem.cosmeticId !== existingItem?.cosmeticId
      ? await assertNotKnightsCosmetic(cosmeticShopItem.cosmeticId)
      : undefined;

  // Re-expanded from the owner's rows rather than trusted from the client, and before the write
  // so what is stored is what the blurb actually says. `addedById` is nullable and only ever
  // moderators, so it falls back to the actor rather than resolving nothing.
  const ownerId = existingItem?.addedById ?? userId;
  const restrictToBlurbIds =
    existingItem && ownerId !== userId
      ? () => getReferencedBlurbIds({ entityType: 'CosmeticShopItem', entityId: existingItem.id })
      : undefined;
  await throwOnBlockedUserContent([cosmeticShopItem.title, cosmeticShopItem.description], {
    isModerator,
    surface: 'cosmeticShop',
  });

  const expansion = await expandBlurbs({
    userId: ownerId,
    html: cosmeticShopItem.description ?? '',
    restrictToBlurbIds,
  });

  // The guard above saw the CLIENT's html. A creator's blurb body was spliced in since, so the
  // string about to be written is one it never checked — the same second call its four sibling
  // upserts make, and the reason this file's guard count is three rather than one.
  await throwOnBlockedUserContent(expansion.html, { isModerator, surface: 'cosmeticShop' });

  const data = {
    ...cosmeticShopItem,
    // Spread conditionally: `undefined` means "leave the column alone" to Prisma, and `null`
    // clears it — neither should be overwritten with the empty string expansion returns.
    ...(cosmeticShopItem.description != null && { description: expansion.html }),
    availableQuantity,
    availableTo,
    availableFrom,
    archivedAt: archived ? new Date() : null,
  };

  // From the locked row, not the form: the form loaded `meta` earlier and edits only its payees, so
  // its copy would erase a verdict, creator edit or refund entry committed since, and overwrite the
  // stored `purchases` counter with the count reads serve. Changes go in the history like any edit,
  // so a creator listing edited here moves the version a pending verdict is pinned to.
  const editedMeta = async (tx: Prisma.TransactionClient, itemId: number) => {
    const current = await lockShopItem(tx, itemId);
    const meta: CosmeticShopItemMeta = {
      ...((current.meta ?? {}) as CosmeticShopItemMeta),
      ...(formMeta?.paidToUserIds !== undefined ? { paidToUserIds: formMeta.paidToUserIds } : {}),
    };
    const changes: CosmeticShopItemHistoryChange[] = [];
    const recordChange = (
      field: string,
      from: string | number | null | undefined,
      to: string | number | null | undefined
    ) => {
      if ((from ?? null) !== (to ?? null)) changes.push({ field, from, to });
    };
    recordChange('name', current.title, data.title);
    if (data.description !== undefined)
      recordChange('description', current.description, data.description);
    recordChange('price', current.unitAmount, data.unitAmount);
    if (availableQuantity !== undefined)
      recordChange('quantity', current.availableQuantity, availableQuantity);
    if (formMeta?.paidToUserIds !== undefined) {
      const payees = (ids?: number[]) => (ids?.length ? ids.join(', ') : null);
      recordChange(
        'paidToUserIds',
        payees((current.meta as CosmeticShopItemMeta | null)?.paidToUserIds),
        payees(formMeta.paidToUserIds)
      );
    }
    return (
      changes.length
        ? appendItemHistory(meta, {
            at: new Date().toISOString(),
            userId,
            kind: 'edited',
            status: current.status,
            changes,
          })
        : meta
    ) as Prisma.InputJsonValue;
  };

  const item = await dbWrite.$transaction(
    async (tx) => {
      const saved = id
        ? await tx.cosmeticShopItem.update({
            where: { id },
            data: { ...data, meta: await editedMeta(tx, id) },
            select: cosmeticShopItemSelect,
          })
        : await tx.cosmeticShopItem.create({
            data: {
              ...data,
              // An official cosmetic (no creator) records no lister, so its card credits nobody and
              // it never joins the listing moderator's own creator shop.
              addedById: cosmetic?.createdById == null ? null : userId,
              meta: {
                ...(formMeta ?? {}),
                purchases: 0,
              },
            },
            select: cosmeticShopItemSelect,
          });

      if (expansion.evaluated)
        await reconcileBlurbReferences({
          entityType: 'CosmeticShopItem',
          entityId: saved.id,
          uses: expansion.uses,
          tx,
        });

      return saved;
    },
    { maxWait: 10000, timeout: 30000 }
  );

  // D14's fourth entry point. Archiving here stamps `archivedAt` without moving
  // `status`, and pack member resolution now excludes archived listings — so
  // without this a pack keeps its storefront slot until someone opens it and
  // finds it unbuyable.
  if (archived && item.cosmeticId != null) await delistPacksContaining(item.cosmeticId);

  if (videoUrl && item.cosmeticId != null) {
    // The shop item's own preview video: a write through the catalog route would be refused for a
    // creator's cosmetic after the item above has already saved.
    await dbWrite.cosmetic.update({ where: { id: item.cosmeticId }, data: { videoUrl } });
    await cosmeticCache.refresh([item.cosmeticId]);
  }

  return item;
};

/**
 * The one path for "a shop item's description changed", for a caller holding only new HTML —
 * the blurb fan-out. `upsertCosmeticShopItem` takes a whole form payload, so a partial call to
 * it would clear title, price, availability window and quantity rather than update a column.
 *
 * A column write and nothing else: there is no shared follow-up here for the interactive path to
 * route through, unlike the other surfaces.
 *
 * `CosmeticShopItem` has no `updatedAt` column, so this is a plain Prisma update rather than the
 * `$executeRaw` the other adapters need to keep a background rewrite out of "recently updated".
 */
export async function applyCosmeticShopItemContentChange({
  id,
  description,
  expectedDescription,
}: {
  id: number;
  description: string;
  /**
   * Compare-and-set: the body this caller READ before splicing. The fan-out does load → splice →
   * save with nothing held across it, so a creator saving in that window had their edit silently
   * reverted by the replay — no error, and the save it clobbered had already returned success.
   * Supplied, a mismatch writes nothing and returns false; the reference stays pending and the
   * next pass re-reads. Omitted, the write is unconditional as before.
   */
  expectedDescription?: string;
}) {
  // The blocklist can move after a blurb was saved, and this path has no user in the loop to
  // catch it — same reason `applyArticleContentChange` re-checks.
  //
  // The shop copy itself is moderator-authored, but THIS argument is not: it is the body after a
  // creator's blurb has been spliced into it, which is the whole reason the re-check is here. The
  // four sibling fan-out adapters run the same guard.
  await throwOnBlockedUserContent(description, { surface: 'cosmeticShop' });

  const updated = await dbWrite.cosmeticShopItem.updateMany({
    where: expectedDescription === undefined ? { id } : { id, description: expectedDescription },
    data: { description },
  });
  if (!updated.count) {
    if (expectedDescription !== undefined) return false;
    throw throwNotFoundError(`No cosmetic shop item with id ${id}`);
  }

  return true;
}

export const getShopSections = async (input: GetAllCosmeticShopSections, viewer: EditorViewer) => {
  const where: Prisma.CosmeticShopSectionFindManyArgs['where'] = {};

  if (input.title) {
    where.title = { contains: input.title, mode: 'insensitive' };
  }

  if (input.withItems) {
    where.items = {
      some: {},
    };
  }

  const sections = await dbRead.cosmeticShopSection.findMany({
    select: {
      id: true,
      title: true,
      description: true,
      placement: true,
      meta: true,
      published: true,
      image: {
        select: imageSelect,
      },
      _count: {
        select: {
          items: true,
        },
      },
    },
    orderBy: {
      placement: 'asc',
    },
  });

  return sections.map((section) => {
    const image = moderatorEditorCover(section.image, viewer);
    return {
      ...section,
      image: image
        ? {
            ...image,
            meta: image.meta as ImageMetaProps,
            metadata: image.metadata as MixedObject,
          }
        : image,
    };
  });
};

export const getSectionById = async ({ id }: GetByIdInput, viewer: EditorViewer) => {
  const sectionFindArgs = {
    where: { id },
    select: {
      id: true,
      title: true,
      description: true,
      placement: true,
      image: {
        select: imageSelect,
      },
      published: true,
      meta: true,
      items: {
        select: {
          shopItem: {
            select: cosmeticShopItemSelect,
          },
        },
      },
    },
  } as const;
  const section = await dbRead.cosmeticShopSection.findUniqueOrThrow(sectionFindArgs).catch(() => {
    dbReadFallbackCounter.inc({ entity: 'cosmeticShopSection', caller: 'getSectionById' });
    return dbWrite.cosmeticShopSection.findUniqueOrThrow(sectionFindArgs);
  });
  const sold = await getSoldCounts(section.items.map((i) => i.shopItem.id));
  const image = moderatorEditorCover(section.image, viewer);

  return {
    ...section,
    items: section.items.map((i) => ({
      ...i,
      shopItem: withSoldCount(i.shopItem, sold.get(i.shopItem.id) ?? 0),
    })),
    image: image
      ? {
          ...image,
          meta: image.meta as ImageMetaProps,
          metadata: image.metadata as MixedObject,
        }
      : image,
  };
};

// `sellableByOthers` is deliberately not checked: it governs other creators reselling an item.
// A sale through an official section is not a resale and pays the creator their full pool.
async function assertSectionPlaceable(items: number[]) {
  // The section renders a listing with no cosmetic as a pack, with none of a box's checks.
  const boxes = await dbWrite.cosmeticShopItem.count({
    where: { id: { in: items }, itemDefinitionId: { not: null } },
  });
  if (boxes) throw new Error('Mystery box listings cannot be placed in a shop section');

  const ineligible = await dbWrite.cosmeticShopItem.findMany({
    where: {
      id: { in: items },
      cosmetic: { createdById: { not: null } },
      status: { not: CosmeticShopItemStatus.Published },
    },
    select: { title: true },
  });
  if (ineligible.length)
    throw new Error(
      `These creator items are not published: ${ineligible.map((i) => i.title).join(', ')}`
    );
}

export const upsertCosmeticShopSection = async ({
  userId,
  asOwner,
  tracker,
  id,
  items,
  image, // TODO
  ...cosmeticShopSection
}: UpsertCosmeticShopSectionInput & { userId: number; asOwner: boolean; tracker?: Tracker }) => {
  if (items?.length) await assertSectionPlaceable(items);

  const shouldCreateImage = image && !image.id;
  const [imageRecord] = shouldCreateImage
    ? await createEntityImages({
        userId,
        images: [image],
      })
    : [];

  enqueueImageIngestion({
    images: imageRecord ? [imageRecord] : [],
    name: 'cosmetic-shop-image-ingest',
    userId,
  });

  if (!image && !id) {
    throw new Error('Image is required to create a new section');
  }

  if (id) {
    await dbWrite.cosmeticShopSection.update({
      where: { id },
      data: {
        ...cosmeticShopSection,
        imageId:
          image === null ? null : image === undefined ? undefined : image?.id ?? imageRecord?.id,
      },
    });
  } else {
    const section = await dbWrite.cosmeticShopSection.create({
      data: {
        ...cosmeticShopSection,
        imageId: image?.id ?? imageRecord?.id,
        placement: cosmeticShopSection.placement ?? 0,
      },
    });

    id = section.id;
  }

  if (items !== undefined && id) {
    const before = await dbWrite.cosmeticShopSectionItem.findMany({
      where: { shopSectionId: id },
      select: { shopItemId: true },
    });

    // Delete all items:
    await dbWrite.cosmeticShopSectionItem.deleteMany({
      where: {
        shopSectionId: id,
        shopItemId: items.length
          ? {
              notIn: items.map((itemId) => itemId),
            }
          : // Undefined deletes 'em all
            undefined,
      },
    });

    // Recreate them:
    if (items.length > 0 && !!id) {
      const data = items.map((itemId, index) => ({
        shopSectionId: id as number,
        shopItemId: itemId,
        index,
      }));

      await dbWrite.$executeRaw`
        INSERT INTO "CosmeticShopSectionItem" ("shopSectionId", "shopItemId", "index")
        VALUES ${Prisma.join(
          data.map(
            ({ shopSectionId, shopItemId, index }) =>
              Prisma.sql`(${shopSectionId}, ${shopItemId}, ${index})`
          )
        )}
        ON CONFLICT ("shopSectionId", "shopItemId") DO UPDATE SET "index" = EXCLUDED."index"
      `;
    }

    await logSectionPlacements({
      tracker,
      sectionId: id,
      ...diffSectionItems(
        before.map((r) => r.shopItemId),
        items
      ),
    });
  }

  return getSectionById({ id }, { userId, asOwner });
};

/** The sections a shop item is placed in, for the review drawer's section picker. */
export const getShopItemSections = async ({
  shopItemId,
}: Pick<ShopItemSectionInput, 'shopItemId'>) => {
  const rows = await dbWrite.cosmeticShopSectionItem.findMany({
    where: { shopItemId },
    select: { shopSection: { select: { id: true, title: true, published: true } } },
    orderBy: { shopSection: { placement: 'asc' } },
  });
  return rows.map((row) => row.shopSection);
};

/**
 * One item into one section, appended after what the section already holds so the curated order
 * is left alone. The same placement rules as the section editor, which replaces the whole list.
 */
export const addShopItemToSection = async ({
  shopItemId,
  sectionId,
  tracker,
}: ShopItemSectionInput & { tracker?: Tracker }) => {
  // The editor's rules only constrain creator cosmetics; a picker on the review queue also reaches
  // creator packs and items still in review, and neither is on sale.
  const item = await dbWrite.cosmeticShopItem.findUnique({
    where: { id: shopItemId },
    select: { status: true, archivedAt: true },
  });
  if (!item) throw throwNotFoundError(`No cosmetic shop item with id ${shopItemId}`);
  if (item.status !== CosmeticShopItemStatus.Published || item.archivedAt)
    throw new Error('Only published items can be placed in a shop section');
  await assertSectionPlaceable([shopItemId]);
  const inserted = await dbWrite.$executeRaw`
    INSERT INTO "CosmeticShopSectionItem" ("shopSectionId", "shopItemId", "index")
    SELECT ${sectionId}, ${shopItemId}, COALESCE(MAX("index") + 1, 0)
    FROM "CosmeticShopSectionItem"
    WHERE "shopSectionId" = ${sectionId}
    ON CONFLICT ("shopSectionId", "shopItemId") DO NOTHING
  `;
  if (inserted) await logSectionPlacements({ tracker, sectionId, added: [shopItemId] });
  return getShopItemSections({ shopItemId });
};

export const removeShopItemFromSection = async ({
  shopItemId,
  sectionId,
  tracker,
}: ShopItemSectionInput & { tracker?: Tracker }) => {
  const { count } = await dbWrite.cosmeticShopSectionItem.deleteMany({
    where: { shopSectionId: sectionId, shopItemId },
  });
  if (count) await logSectionPlacements({ tracker, sectionId, removed: [shopItemId] });
  return getShopItemSections({ shopItemId });
};

/** Moderator data: the event tags that put an item in tagged shop sections. */
export const getShopItemEventTags = async ({ shopItemId }: { shopItemId: number }) => {
  const item = await dbRead.cosmeticShopItem.findUnique({
    where: { id: shopItemId },
    select: { eventTags: true },
  });
  if (!item) throw throwNotFoundError(`No cosmetic shop item with id ${shopItemId}`);
  return item.eventTags;
};

/**
 * Moderator data: the event tags already in use, for one-click adds in the review drawer. Tags a
 * section sells come first, then the rest by how many items carry them.
 */
export const getEventTagSuggestions = async ({ limit = 30 }: { limit?: number } = {}) => {
  const rows = await dbRead.$queryRaw<{ tag: string }[]>`
    WITH tags AS (
      SELECT t AS tag, 0 AS sections, 1 AS items
      FROM "CosmeticShopItem", unnest("eventTags") t
      UNION ALL
      SELECT meta->>'eventTag', 1, 0
      FROM "CosmeticShopSection"
      WHERE meta->>'eventTag' IS NOT NULL
    )
    SELECT tag FROM tags
    GROUP BY tag
    ORDER BY sum(sections) DESC, sum(items) DESC, tag
    LIMIT ${limit}
  `;
  return rows.map((row) => row.tag);
};

export const setShopItemEventTags = async ({
  shopItemId,
  eventTags,
}: SetShopItemEventTagsInput) => {
  const before = await dbWrite.cosmeticShopItem.findUnique({
    where: { id: shopItemId },
    select: { eventTags: true },
  });
  if (!before) throw throwNotFoundError(`No cosmetic shop item with id ${shopItemId}`);
  const updated = await dbWrite.cosmeticShopItem.update({
    where: { id: shopItemId },
    data: { eventTags },
    select: { eventTags: true },
  });
  // The tags are saved by now, so a failed bust must not report the save as failed; the block's
  // own 3-minute TTL clears it.
  try {
    await bustEventTaggedHomeBlocks([...before.eventTags, ...updated.eventTags]);
  } catch (e) {
    logToAxiom({
      type: 'error',
      name: 'shop-item-event-tags-bust-failed',
      message: e instanceof Error ? e.message : String(e),
      shopItemId,
    });
  }
  return updated.eventTags;
};

/**
 * A CosmeticShop home block caches its section for 3 minutes, so without this a newly tagged item
 * would not reach the homepage until that expired. Entries are keyed by section, and the tags both
 * before and after the change matter: an untagged item has to leave as promptly as a tagged one
 * arrives.
 */
async function bustEventTaggedHomeBlocks(tags: string[]) {
  if (!tags.length) return;
  const changed = new Set(tags);
  const sectionTags = await getSectionEventTags();
  await Promise.all(
    [...sectionTags]
      .filter(([, tag]) => changed.has(tag))
      .map(([sectionId]) => homeBlockCacheBust(HomeBlockType.CosmeticShop, sectionId))
  );
}

export const deleteCosmeticShopItem = async ({ id }: GetByIdInput) => {
  const deleteItemFindArgs = {
    where: { id },
    select: {
      id: true,
      _count: {
        select: {
          purchases: true,
        },
      },
    },
  } as const;
  const item = await dbRead.cosmeticShopItem.findUniqueOrThrow(deleteItemFindArgs).catch(() => {
    dbReadFallbackCounter.inc({ entity: 'cosmeticShopItem', caller: 'deleteCosmeticShopItem' });
    return dbWrite.cosmeticShopItem.findUniqueOrThrow(deleteItemFindArgs);
  });

  if (item._count.purchases > 0) {
    throw new Error('Cannot delete item with purchases. Please mark it as archived instead.');
  }

  return dbWrite.$transaction(async (tx) => {
    const deleted = await tx.cosmeticShopItem.delete({ where: { id } });
    await excludeDeletedShopListing(tx, id);
    return deleted;
  }, SHOP_VERDICT_TRANSACTION);
};

export const deleteCosmeticShopSection = async ({
  id,
  tracker,
}: GetByIdInput & { tracker?: Tracker }) => {
  const items = await dbWrite.cosmeticShopSectionItem.findMany({
    where: { shopSectionId: id },
    select: { shopItemId: true },
  });
  const deleted = await dbWrite.cosmeticShopSection.delete({
    where: { id },
  });
  await logSectionPlacements({
    tracker,
    sectionId: id,
    removed: items.map((i) => i.shopItemId),
  });
  return deleted;
};

export const reorderCosmeticShopSections = async ({
  sortedSectionIds,
}: UpdateCosmeticShopSectionsOrderInput) => {
  await dbWrite.$queryRaw`
    UPDATE "CosmeticShopSection" AS "css"
    SET "placement" = "idx"
    FROM (SELECT "id", "idx" FROM UNNEST(${sortedSectionIds}) WITH ORDINALITY AS t("id", "idx")) AS "t"
    WHERE "css"."id" = "t"."id"
  `;

  return true;
};

/** How many tagged items one section takes. The homepage shows a handful; /shop shows them all. */
const EVENT_TAGGED_ITEMS_MAX = 200;

/** Published sections with a `meta.eventTag`, as section id to tag. */
async function getSectionEventTags(sectionId?: number) {
  const rows = await dbRead.cosmeticShopSection.findMany({
    where: { published: true, ...(sectionId ? { id: sectionId } : {}) },
    select: { id: true, meta: true },
  });
  const tags = new Map<number, string>();
  for (const row of rows) {
    const tag = (row.meta as CosmeticShopSectionMeta | null)?.eventTag;
    if (tag) tags.set(row.id, tag);
  }
  return tags;
}

/**
 * A tagged section's items are its placed items, in their order, then every shop item carrying the
 * tag that is on sale, newest first. Tagged items still pass every rule a placed item does for this
 * viewer (`shopItemWhere`).
 */
async function withEventTaggedItems<
  S extends {
    id: number;
    items: { createdAt: Date; shopItem: { id: number } & Record<string, unknown> }[];
  }
>(
  sections: S[],
  sectionTags: Map<number, string>,
  shopItemWhere: Prisma.CosmeticShopItemWhereInput
) {
  const tags = [
    ...new Set(sections.flatMap((s) => (sectionTags.has(s.id) ? [sectionTags.get(s.id)!] : []))),
  ];
  if (!tags.length) return sections;

  const byTag = new Map(
    await Promise.all(
      tags.map(
        async (tag) =>
          [
            tag,
            await dbRead.cosmeticShopItem.findMany({
              where: {
                AND: [
                  shopItemWhere,
                  {
                    eventTags: { has: tag },
                    // Moderators see placed items in any status; a tag adds only what is on sale.
                    status: CosmeticShopItemStatus.Published,
                    listed: true,
                    archivedAt: null,
                    // Mystery boxes sell only through their own surface.
                    itemDefinitionId: null,
                    OR: [{ availableTo: { gte: new Date() } }, { availableTo: null }],
                  },
                ],
              },
              select: cosmeticShopItemSelect,
              orderBy: { id: 'desc' },
              take: EVENT_TAGGED_ITEMS_MAX,
            }),
          ] as const
      )
    )
  );

  return sections.map((section) => {
    const tag = sectionTags.get(section.id);
    if (!tag) return section;
    const placed = new Set(section.items.map((item) => item.shopItem.id));
    const tagged = (byTag.get(tag) ?? [])
      .filter((shopItem) => !placed.has(shopItem.id))
      .map((shopItem) => ({ createdAt: shopItem.createdAt, shopItem }));
    return { ...section, items: [...section.items, ...tagged] as S['items'] };
  });
}

export const getShopSectionsWithItems = async ({
  isModerator,
  creatorShopEnabled,
  stickersEnabled,
  userId,
  cosmeticTypes,
  sectionId,
  event,
}: {
  isModerator?: boolean;
  creatorShopEnabled?: boolean;
  stickersEnabled?: boolean;
  userId?: number;
} & GetShopInput = {}) => {
  // 'Pack' rides in the same filter but is not a CosmeticType.
  const realTypes = (cosmeticTypes ?? []).filter((t): t is CosmeticType => t !== PACK_FILTER_VALUE);
  // Event shelves read Stickers even with `stickers` off; the shelf filter below keeps only
  // ornaments (Tree Farm).
  const stickersInQuery = stickersEnabled || !!event;
  // Creator items are only visible to flagged viewers, so blocks only matter
  // there; official items (createdById null) are never block-filtered.
  const blockedPairIds =
    !isModerator && creatorShopEnabled && userId ? await getBlockedPairIds(userId) : [];
  // Repeated in SQL by the new-items alert (cosmetic-shop.notifications.ts) and getEventHatCatalog
  // (event.service.ts): change all three together.
  const shopItemWhere: Prisma.CosmeticShopItemWhereInput = {
    // A `cosmetic` relation filter is an EXISTS on a nullable to-one, so
    // any condition under it drops every pack — a pack placed in a
    // section simply never rendered. The pack branch keeps them; their
    // members' types are enforced at purchase.
    OR: [
      // Packs show unless a type filter is on that doesn't include them.
      ...(!cosmeticTypes?.length || cosmeticTypes.includes(PACK_FILTER_VALUE)
        ? [
            {
              // Not a mystery box listing: those are sold only through their own surface,
              // which applies the box's flag, region and event checks.
              ...PACK_SHOP_ITEM_WHERE,
              ...(blockedPairIds.length ? { addedById: { notIn: blockedPairIds } } : {}),
            },
          ]
        : []),
      // Asking for packs and nothing else drops this arm outright.
      // Leaving it in unconstrained would match every cosmetic, since
      // 'Pack' contributes no `type` for it to filter on.
      ...(cosmeticTypes?.length && !realTypes.length
        ? []
        : [
            {
              // Not redundant with the EXISTS below: every condition under
              // `cosmetic` is conditional, and Prisma DROPS an empty relation
              // filter rather than treating it as "the relation is set". At
              // top level that reads as `1=1`, but as an OR arm it erases the
              // arm — leaving `OR: [{ cosmeticId: null }]`, i.e. packs only,
              // so every section of real cosmetics returned nothing.
              cosmeticId: { not: null },
              cosmetic: {
                // Merged into ONE `type` filter. A second `type` key would silently
                // overwrite the caller's requested types — with the flag off (the
                // default for everyone), /shop?cosmeticTypes=Badge would return
                // every non-sticker type instead of badges.
                ...(realTypes.length > 0 || !stickersInQuery
                  ? {
                      type: {
                        ...(realTypes.length > 0 ? { in: realTypes } : {}),
                        // Stickers stay out of the shop query until the flag is on,
                        // except on an event shelf (stickersInQuery). Hides the
                        // storefront entry only; rendering is unaffected.
                        ...(stickersInQuery ? {} : { not: CosmeticType.Sticker }),
                      },
                    }
                  : {}),
                // Creator-made cosmetics (createdById set; an official item has no
                // creator, and new ones record no addedById) are gated behind
                // the creatorShop feature flag; a section of only creator items
                // disappears entirely for unflagged viewers via the
                // empty-section filter below.
                ...(isModerator || creatorShopEnabled ? {} : { createdById: null }),
                // A block between viewer and creator (either direction) hides
                // that creator's items even when featured in official sections.
                ...(blockedPairIds.length
                  ? {
                      OR: [{ createdById: null }, { createdById: { notIn: blockedPairIds } }],
                    }
                  : {}),
              },
            },
          ]),
    ],
    archivedAt: null,
    // Under AND, not a second `OR` key, which would overwrite the `OR` above (pack branch and block filter).
    AND: [
      { OR: [{ availableTo: { gte: new Date() } }, { availableTo: null }] },
      // A seller who deleted their account sells nothing; moderators still see the item.
      ...(isModerator ? [] : [LIVE_SELLER_SHOP_ITEM_WHERE]),
    ],
    // Creator items in official sections can lose their Published
    // status after being featured (revert/reject), or be delisted by
    // their creator while staying Published — hide both.
    ...(isModerator ? {} : { status: CosmeticShopItemStatus.Published, listed: true }),
  };
  // Sections that also take every shop item carrying their event tag. Read separately because a
  // tag-only section has no placed items, and the query below otherwise drops it as empty.
  const sectionTags = await getSectionEventTags(sectionId);
  const sections = await dbRead.cosmeticShopSection.findMany({
    select: {
      id: true,
      title: true,
      description: true,
      placement: true,
      meta: true,
      image: {
        select: imageSelect,
      },
      _count: {
        select: {
          items: true,
        },
      },
      items: {
        select: {
          createdAt: true,
          shopItem: {
            select: cosmeticShopItemSelect,
          },
        },
        where: { shopItem: shopItemWhere },
        orderBy: { index: 'asc' },
      },
    },
    where: {
      // Community-hub sections carry no curated items — their feed is queried
      // separately by the client — so they skip the has-items requirement. The
      // feed itself is flag-gated, so hide the hub from unflagged viewers.
      OR: [
        { items: { some: {} } },
        ...(sectionTags.size ? [{ id: { in: [...sectionTags.keys()] } }] : []),
        ...(isModerator || creatorShopEnabled
          ? [{ meta: { path: ['communityHub'], equals: true } }]
          : []),
      ],
      published: true,
      ...(sectionId ? { id: sectionId } : undefined),
    },
    orderBy: {
      placement: 'asc',
    },
  });
  const sectionsWithTagged = await withEventTaggedItems(sections, sectionTags, shopItemWhere);
  const eventItemVisible = createEventShopItemVisibility({ userId, isModerator });
  // Event items (team hats) are sold only on their event's page (Justin, 2026-10-09), never in the
  // shop or its homepage blocks, moderators included. They stay in a published section because the
  // event page's shelf and hat catalog read them from there.
  const visibleSections = event
    ? await Promise.all(
        sectionsWithTagged
          .filter((s) => !(s.meta as CosmeticShopSectionMeta | null)?.communityHub)
          .map(async (section) => {
            const items = section.items.filter(
              (item) =>
                isItemOfEvent(item.shopItem.cosmetic?.data, event) &&
                (stickersEnabled ||
                  item.shopItem.cosmetic?.type !== CosmeticType.Sticker ||
                  isOrnamentData(item.shopItem.cosmetic.data))
            );
            // Filtered here rather than in the query: the viewer's team comes from the event, not
            // the database. The shelf is the viewer's own colour, moderators included.
            const visible = await Promise.all(
              items.map((item) => eventItemVisible(item.shopItem.cosmetic?.data))
            );
            return { ...section, items: items.filter((_, i) => visible[i]) };
          })
      )
    : sectionsWithTagged.map((section) => ({
        ...section,
        items: section.items.filter((item) => !isEventShopItemData(item.shopItem.cosmetic?.data)),
      }));
  const offersDailyBlue = (
    shopItem: (typeof visibleSections)[number]['items'][number]['shopItem']
  ) =>
    sellsDailyBlue(
      shopItem.meta,
      shopItem.cosmetic && { data: shopItem.cosmetic.data, house: !shopItem.cosmetic.creator }
    );
  const anyDailyBlue = visibleSections.some((s) =>
    s.items.some((i) => offersDailyBlue(i.shopItem))
  );
  const [sold, strangerCover, dailyBlueUsed] = await Promise.all([
    getSoldCounts(visibleSections.flatMap((s) => s.items.map((i) => i.shopItem.id))),
    strangerCoverPicker(visibleSections.map((s) => s.image)),
    anyDailyBlue && userId
      ? countDailyBlueClaims(dbRead, { userId, kind: 'blueItem' }).then((n) => n > 0)
      : false,
  ]);

  return (
    visibleSections
      // Ensures we don't return empty sections (except the community hub)
      .filter((s) => s.items.length > 0 || (s.meta as CosmeticShopSectionMeta | null)?.communityHub)
      .map((section) => ({
        ...section,
        // Cards and checkout read the shared display list, the same one the
        // creator storefront and the community feed publish.
        items: section.items.map((item) => ({
          ...item,
          shopItem: {
            ...item.shopItem,
            meta: shopItemDisplayMeta(
              item.shopItem.meta as CosmeticShopItemMeta | null,
              sold.get(item.shopItem.id) ?? 0
            ),
            /** Sold under the daily Blue allowance too (`payWith: 'blue'`): whether today's is used. */
            dailyBlue: offersDailyBlue(item.shopItem) ? { usedToday: dailyBlueUsed } : null,
          },
        })),
        image: section.image
          ? strangerCover({
              ...section.image,
              meta: section.image.meta as ImageMetaProps,
              metadata: section.image.metadata as MixedObject,
            })
          : null,
      }))
  );
};

export const getWishlistedShopItemIds = async ({ userId }: { userId: number }) => {
  const wishlisted = await dbRead.userCosmeticShopItemWishlist.findMany({
    where: { userId },
    select: { shopItemId: true },
    orderBy: { createdAt: 'desc' },
  });

  return wishlisted.map((w) => w.shopItemId);
};

export const toggleWishlistShopItem = async ({
  userId,
  shopItemId,
  wishlisted,
}: ToggleWishlistShopItemInput & { userId: number }) => {
  const existing = await dbWrite.userCosmeticShopItemWishlist.findUnique({
    where: { userId_shopItemId: { userId, shopItemId } },
    select: { shopItemId: true },
  });
  const shouldWishlist = wishlisted ?? !existing;

  if (!shouldWishlist) {
    await dbWrite.userCosmeticShopItemWishlist.deleteMany({ where: { userId, shopItemId } });
    return { shopItemId, wishlisted: false };
  }

  if (!existing) {
    const shopItem = await dbRead.cosmeticShopItem.findUnique({
      where: { id: shopItemId },
      select: { id: true },
    });
    if (!shopItem) throw throwNotFoundError('Shop item not found');

    // skipDuplicates emits ON CONFLICT DO NOTHING, so two clicks racing past the
    // read above settle on one row instead of a unique violation.
    await dbWrite.userCosmeticShopItemWishlist.createMany({
      data: [{ userId, shopItemId }],
      skipDuplicates: true,
    });
  }

  return { shopItemId, wishlisted: true };
};

/**
 * Whether a listing sells under the daily Blue allowance: a house event ornament sold singly whose
 * listing opts in (`meta.dailyBlue`).
 */
function sellsDailyBlue(meta: unknown, cosmetic: { data: unknown; house: boolean } | null) {
  return (
    !!(meta as CosmeticShopItemMeta | null)?.dailyBlue &&
    !!cosmetic?.house &&
    isEventShopItemData(cosmetic.data) &&
    isOrnamentData(cosmetic.data)
  );
}

export const DAILY_BLUE_ITEM_USED_MESSAGE =
  "You've already bought today's Blue Buzz ornament. Come back tomorrow.";

/**
 * The claim for a daily Blue ornament, made under the buyer's `lockItemHolder` so two purchases
 * cannot both take the day's one. Its claims are only ever written here, which is what lets
 * `claimShopPurchaseUnderLock` decide create-or-resume from a read under the lock.
 */
async function claimDailyBlueItem({
  userId,
  transactionId,
  existingClaim,
  chargedBefore,
  pendingClaim,
  context,
  expectedUnitAmount,
}: {
  userId: number;
  transactionId: string;
  existingClaim: Awaited<ReturnType<typeof beginShopPurchase>>['existingClaim'];
  chargedBefore: boolean;
  pendingClaim: Awaited<ReturnType<typeof beginShopPurchase>>['pendingClaim'];
  context: Parameters<typeof claimShopPurchaseUnderLock>[1];
  expectedUnitAmount: number | undefined;
}) {
  return dbWrite
    .$transaction(async (tx) => {
      await lockItemHolder(tx, userId);
      // A request with the same key that claimed while this one was on its way here.
      const sameKeyClaim = existingClaim ? null : await findShopPurchaseClaim(transactionId, tx);
      if (!chargedBefore && !sameKeyClaim)
        await runPurchaseChecks(pendingClaim, async () => {
          const usedToday = await countDailyBlueClaims(tx, {
            userId,
            kind: 'blueItem',
            exceptTransactionId: transactionId,
          });
          if (usedToday > 0) throw throwBadRequestError(DAILY_BLUE_ITEM_USED_MESSAGE);
        });
      // Committed with the check above, before the lock is released: a competing purchase waiting
      // on the lock then counts it.
      return claimShopPurchaseUnderLock(
        tx,
        context,
        existingClaim ?? sameKeyClaim,
        expectedUnitAmount
      );
    })
    .catch((error) => {
      // Rolled back before the charge, so trying again is safe.
      if (isPrismaLockTimeout(error)) throw throwRateLimitError(ITEM_HOLDER_BUSY_MESSAGE, error);
      throw error;
    });
}

export const purchaseCosmeticShopItem = async ({
  userId,
  isModerator,
  shopItemId,
  viaShopUserId,
  payWith = 'default',
  buzzType = 'yellow',
  idempotencyKey,
  expectedUnitAmount,
  stickersEnabled,
  packsEnabled,
  expectedVersion,
  mysteryBoxEnabled,
  mysteryBoxesHidden,
  creatorMysteryPacksEnabled,
  countryCode,
}: PurchaseCosmeticShopItemInput & {
  userId: number;
  isModerator?: boolean;
  buzzType?: BuzzSpendType;
  stickersEnabled?: boolean;
  packsEnabled?: boolean;
  mysteryBoxEnabled?: boolean;
  mysteryBoxesHidden?: boolean;
  creatorMysteryPacksEnabled?: boolean;
  /** The buyer's country (`getRegion`), for the mystery box region block. */
  countryCode?: string | null;
}) => {
  const shopItem = await dbRead.cosmeticShopItem.findUnique({
    where: { id: shopItemId },
    select: {
      id: true,
      status: true,
      listed: true,
      cosmeticId: true,
      itemDefinitionId: true,
      availableQuantity: true,
      availableFrom: true,
      availableTo: true,
      unitAmount: true,
      title: true,
      meta: true,
      addedById: true,
      addedBy: { select: { deletedAt: true } },
      cosmetic: {
        select: {
          type: true,
          createdById: true,
          creator: { select: { deletedAt: true } },
          data: true,
        },
      },
      _count: {
        select: {
          purchases: true,
        },
      },
    },
  });

  const shopItemMeta = (shopItem?.meta ?? {}) as CosmeticShopItemMeta;
  // These guards run before the pack branch, so their copy has to work for both.
  const noun = shopItem && shopItem.cosmeticId == null ? 'pack' : 'cosmetic';

  if (!shopItem) {
    throw throwBadRequestError('Cosmetic not found');
  }

  // A box listing has no cosmetic either, so it branches off before anything below reads that as
  // a pack.
  if (shopItem.itemDefinitionId != null)
    return purchaseMysteryBox({
      userId,
      isModerator,
      shopItem: { ...shopItem, itemDefinitionId: shopItem.itemDefinitionId, meta: shopItemMeta },
      idempotencyKey,
      expectedUnitAmount,
      expectedVersion,
      payWith,
      buzzType,
      mysteryBoxEnabled,
      mysteryBoxesHidden,
      creatorMysteryPacksEnabled,
      countryCode,
    });
  // All in Blue, once a UTC day: only an ornament listing that opts in. A pack has no cosmetic, so
  // it never does.
  const dailyBlue = payWith === 'blue';
  if (
    dailyBlue &&
    !sellsDailyBlue(
      shopItem.meta,
      shopItem.cosmetic && {
        data: shopItem.cosmetic.data,
        house: shopItem.cosmetic.createdById == null,
      }
    )
  )
    throw throwBadRequestError('This item does not accept Blue Buzz');

  const isPack = shopItem.cosmeticId == null || !shopItem.cosmetic;
  // Random, not a timestamp, without a key. This id is both the purchase row's
  // primary key and the `UserCosmetic` claim key, so two purchases of one item by
  // one user in the same millisecond used to be impossible — the single-ownership
  // guard refused the second before it reached the money. Stickers are repeatable
  // now, and the collision is worse than a failed purchase: the second request's
  // grant throws on the primary key, and its catch refunds
  // `externalTransactionIdPrefix` — which would be the FIRST request's charge,
  // reversing it while the buyer keeps the sticker. Same reason
  // `purchaseStickerUses` has always used a uuid.
  //
  // The claim is read before the checks below: a retry of a purchase that was
  // charged resumes its claim rather than being refused by today's state.
  const start = await beginShopPurchase({
    kind: dailyBlue ? 'blueItem' : isPack ? 'pack' : 'item',
    userId,
    shopItemId,
    idempotencyKey,
    amount: shopItem.unitAmount,
  });
  const { transactionId, existingClaim, pendingClaim, chargedBefore } = start;
  const claimContext = (amount: number) => ({ shopItemId, userId, transactionId, amount });

  // Whether this item may be sold to this buyer at all. Asked again on a retry:
  // a kill switch or a block still wins, as state unknown.
  await runPurchaseChecks(pendingClaim, async () => {
    // Creator-submitted items share this table; only Published items are sellable.
    // Guards against buying Draft/PendingReview/Rejected/Archived items by id.
    if (shopItem.status !== CosmeticShopItemStatus.Published) {
      throw throwBadRequestError(`This ${noun} is not available`);
    }

    // Delisted: still Published so it stays bundlable, but off individual sale.
    // Resale listings don't outlive this — withdrawing the item ends them.
    if (!shopItem.listed) {
      throw throwBadRequestError(`This ${noun} is not available`);
    }

    // A seller who deleted their account sells nothing, from any surface: the payout would land in
    // a deleted account. The seller is the creator of a creator item, the lister of a pack.
    const sellerDeleted = shopItem.cosmetic
      ? !!shopItem.cosmetic.creator?.deletedAt
      : !!shopItem.addedBy?.deletedAt;
    if (sellerDeleted) throw throwBadRequestError(`This ${noun} is not available`);

    // Filtering a pack out of a list is not refusing it — with an id in hand a
    // buyer could otherwise purchase one while the flag is off.
    if (isPack && !packsEnabled) throw throwBadRequestError('This pack is not available');

    // A pack carries no cosmetic of its own; the guards below are answered per
    // member instead, in assertPackPurchasable.
    if (shopItem.cosmetic) {
      // Every listing path filters stickers out when the flag is off, but filtered
      // from a list is not the same as refused: with an item id in hand a buyer
      // could otherwise pay for a sticker they can't place, since the picker is
      // gated too. Refuse at the mutation, where the cosmetic is already loaded.
      // A Tree Farm ornament is the exception: it is an event item, so
      // assertEventShopItemPurchasable below refuses it to anyone who cannot play.
      if (
        shopItem.cosmetic.type === CosmeticType.Sticker &&
        !stickersEnabled &&
        !isOrnamentData(shopItem.cosmetic.data)
      ) {
        throw throwBadRequestError(`This ${noun} is not available`);
      }

      // A sticker grant is a finite batch, so its creator may restock; any other
      // cosmetic is theirs from approval.
      if (
        shopItem.cosmetic.createdById === userId &&
        shopItem.cosmetic.type !== CosmeticType.Sticker
      ) {
        throw throwBadRequestError('You already own this cosmetic');
      }

      // A block between the buyer and the item's creator or lister (either
      // direction) makes the item unpurchasable no matter where it surfaced — the
      // generic error keeps the block from being revealed. Official items (no
      // creator) are unaffected.
      if (shopItem.cosmetic.createdById) {
        const blockedPairIds = await getBlockedPairIds(userId);
        const sellerIds = [shopItem.cosmetic.createdById, shopItem.addedById].filter(
          (id): id is number => id != null
        );
        if (sellerIds.some((id) => blockedPairIds.includes(id))) {
          throw throwBadRequestError(`This ${noun} is not available`);
        }
      }

      if (isEventShopItemData(shopItem.cosmetic.data))
        await assertEventShopItemPurchasable({
          userId,
          data: shopItem.cosmetic.data,
          // The event refuses Blue; the daily allowance, checked above, is the one exception.
          payWith: dailyBlue ? 'default' : payWith,
          isModerator,
          resumingClaim: chargedBefore,
        });

      // Blue payment is a per-item creator opt-in (meta.acceptsBlueBuzz).
      if (payWith !== 'default' && !dailyBlue && !shopItemMeta.acceptsBlueBuzz) {
        throw throwBadRequestError('This item does not accept Blue Buzz');
      }
    }
  });

  // Today's stock and sale window. A claim that was charged passed them when it
  // was made; any other request is held to them, a retry of an uncharged claim
  // included (as state unknown).
  await runPurchaseChecks(pendingClaim, async () => {
    if (chargedBefore) return;
    if (
      shopItem.availableQuantity !== null &&
      shopItem._count.purchases >= shopItem.availableQuantity
    ) {
      if (shopItemMeta.purchases !== shopItem._count.purchases)
        await setShopItemSaleCount(dbWrite, shopItemId, shopItem._count.purchases);
      throw throwBadRequestError(`This ${noun} is out of stock`);
    }

    if (shopItem.availableFrom && shopItem.availableFrom > new Date()) {
      throw throwBadRequestError(`This ${noun} is not available yet`);
    }

    if (shopItem.availableTo && shopItem.availableTo < new Date()) {
      throw throwBadRequestError(`This ${noun} is no longer available`);
    }
  });

  // Packs diverge here: the money path, the grant and the payout are all
  // per-member. Everything above is a property of the listing itself and applies
  // to both.
  if (shopItem.cosmeticId == null || !shopItem.cosmetic) {
    const members = await getPackMembers(shopItemId);
    return purchaseCosmeticPack({
      userId,
      idempotencyKey,
      // The claim read above, so the pack is judged on the same one the listing was.
      start,
      // For a pack, the amount due the buyer was shown.
      expectedAmount: expectedUnitAmount,
      shopItem: {
        id: shopItem.id,
        title: shopItem.title,
        unitAmount: shopItem.unitAmount,
        addedById: shopItem.addedById,
        meta: shopItemMeta,
        // Never `?? _count.members`: that live count shrinks with the pack when
        // a member Cosmetic is deleted, so a short pack would sell at full price.
        memberCount: shopItemMeta.packMemberCount,
      },
      members,
      payWith,
      buzzType,
      stickersEnabled,
    });
  }

  const singleCosmeticId = shopItem.cosmeticId;
  const singleCosmetic = shopItem.cosmetic;

  // Whether the buyer still needs what they are buying. Asked again on a retry,
  // as state unknown: if a different purchase granted it meanwhile, resuming
  // could charge again for something they already hold, so that claim is
  // settled by hand instead.
  // Stickers are deliberately absent: they are spent rather than worn, so a
  // repeat purchase is another batch of uses rather than a mistake.
  const onlySupportsSinglePurchase =
    singleCosmetic.type == CosmeticType.Badge ||
    singleCosmetic.type == CosmeticType.NamePlate ||
    singleCosmetic.type == CosmeticType.ProfileBackground ||
    singleCosmetic.type == CosmeticType.ProfileDecoration ||
    singleCosmetic.type == CosmeticType.SidebarBackground;

  await runPurchaseChecks(pendingClaim, async () => {
    if (onlySupportsSinglePurchase) {
      // Confirm the user doesn't own it already:
      const userCosmetic = await dbWrite.userCosmetic.findFirst({
        where: {
          userId,
          cosmeticId: singleCosmeticId,
        },
      });

      if (userCosmetic) {
        throw throwBadRequestError('You already own this cosmetic');
      }
    }

    // A repeat sticker purchase buys uses, so there has to be a balance for it to
    // add to. An unlimited holding is inexhaustible — charging for more would sell
    // a balance that can never be spent, the same refusal `purchaseStickerUses`
    // makes for the same reason.
    if (singleCosmetic.type === CosmeticType.Sticker) {
      const unlimited = await dbWrite.userCosmetic.findFirst({
        where: { userId, cosmeticId: singleCosmeticId, remaining: null },
        select: { claimKey: true },
      });
      if (unlimited)
        throw throwBadRequestError(
          isOrnamentData(singleCosmetic.data)
            ? 'You already own this ornament'
            : 'You already have unlimited uses of this sticker'
        );
    }
  });

  // The buyer confirmed a number on a button. A listing re-priced between that
  // render and the press must refuse rather than charge a number they never
  // agreed to — the same guard `purchaseStickerUses` makes, and the one place a
  // stale price is most likely: a shop panel and a draft can sit open for as
  // long as the image does. A charged claim is checked against its own amount
  // instead; an uncharged one must also still be at today's price.
  await runPurchaseChecks(pendingClaim, async () => {
    if (chargedBefore) return;
    assertConfirmedPrice({
      existingClaim,
      expectedAmount: expectedUnitAmount,
      amountDue: shopItem.unitAmount,
    });
  });

  const meta = shopItemMeta;
  // 'blue-first' drains blue before completing with the domain color.
  const fromAccountTypes: BuzzSpendType[] = dailyBlue
    ? ['blue']
    : payWith === 'blue-first'
    ? ['blue', buzzType]
    : [buzzType];

  // The resale listing this purchase is coming through, if any. Verified
  // server-side (a row, not a claim) and loaded once here rather than again in
  // the payout below. Runs after the guards above so a rejected purchase doesn't
  // pay for a lookup it can't use.
  const resaleListing =
    shopItem.cosmetic.createdById &&
    viaShopUserId &&
    viaShopUserId > 0 &&
    viaShopUserId !== shopItem.cosmetic.createdById
      ? await dbRead.userCosmeticShopItemResale
          .findUnique({
            where: { userId_shopItemId: { userId: viaShopUserId, shopItemId } },
            select: { sellerShare: true, user: { select: { deletedAt: true } } },
          })
          // A reseller who deleted their account sells nothing: the sale pays the creator in full.
          .then((row) => (row && !row.user?.deletedAt ? row : null))
      : null;

  // Confirms user has enough buzz across the chosen accounts. The bank credit
  // lands under the API's default account type — that's bookkeeping only: the
  // bank is the system ledger, not a balance-constrained account, so the
  // per-color payouts below don't depend on what the bank was credited in
  // (auction bids and green-domain purchases have always worked this way).
  //
  // The buyer's own intent, claimed before any money moves. A retry, a
  // double-click or a second tab replaying the same purchase arrives with the
  // key it already used and is answered from the claim rather than charged as a
  // new purchase — the ownership check used to be what made that impossible for
  // every type, and it no longer covers stickers.
  const claim = dailyBlue
    ? await claimDailyBlueItem({
        userId,
        transactionId,
        existingClaim,
        chargedBefore,
        pendingClaim,
        context: claimContext(existingClaim?.amount ?? shopItem.unitAmount),
        expectedUnitAmount,
      })
    : existingClaim
    ? await resumeShopPurchase(
        claimContext(existingClaim.amount),
        existingClaim,
        expectedUnitAmount
      )
    : await claimShopPurchase(claimContext(shopItem.unitAmount), expectedUnitAmount);
  const unitAmount = claim.amount;
  const chargeContext = { shopItemId, userId, transactionId, amount: unitAmount };
  const transaction = await chargeForShopPurchase(
    () =>
      createMultiAccountBuzzTransaction(
        {
          fromAccountId: userId,
          fromAccountTypes,
          toAccountId: 0, // bank
          amount: unitAmount,
          type: TransactionType.Purchase,
          description: `Cosmetic purchase - ${shopItem.title}`,
          externalTransactionIdPrefix: transactionId,
        },
        chargeRetryOptions
      ),
    chargeContext,
    claim
  );
  if (!transaction.transactionCount) {
    throw new Error('There was an error creating the transaction');
  }
  const bluePaid = transaction.transactionIds
    .filter((t) => t.accountType === 'blue')
    .reduce((sum, t) => sum + t.amount, 0);

  try {
    const data = await dbWrite.$transaction(async (tx) => {
      // The holder lock before the claim row, the order claimDailyBlueItem takes them in: the
      // reverse can deadlock a same-key retry of a daily Blue purchase against this grant.
      await lockItemHolder(tx, userId);
      await markClaimPaid(tx, transactionId);

      // The ownership check above ran before the charge and outside this lock, so a mystery box
      // open may have granted the cosmetic since. Throwing here refunds the charge.
      if (onlySupportsSinglePurchase) {
        const owned = await tx.userCosmetic.findFirst({
          where: { userId, cosmeticId: singleCosmeticId },
          select: { userId: true },
        });
        if (owned) throw new Error('cosmetic granted to the buyer while the purchase was charging');
      }

      // Create purchase:
      await tx.userCosmeticShopPurchases.create({
        data: {
          userId,
          cosmeticId: shopItem.cosmeticId,
          shopItemId,
          unitAmount,
          buzzTransactionId: transactionId,
          refunded: false,
        },
      });

      // Create cosmetic:
      const userCosmetic = await tx.userCosmetic.create({
        data: {
          userId,
          cosmeticId: singleCosmeticId,
          claimKey: transactionId,
          // Consumables grant a finite balance; everything else stays NULL,
          // which reads as unlimited.
          remaining: stickerUsesFromCosmeticData(singleCosmetic.data),
        },
      });

      return userCosmetic;
    });

    await refreshOwnedStickerCache([userId]);
    // An event hat counts on its owner's team roster, if they are listed.
    const hatEvent = (singleCosmetic.data as { event?: unknown } | null)?.event;
    if (typeof hatEvent === 'string')
      void syncEventRosterMember(userId, { event: hatEvent, onlyIfListed: true });

    try {
      await withRetries(async () => {
        // We do this last mainly because we don't want to fail the purchase if this fails.
        // We can divide the funds later if needed.
        // Creator Shop items pay the cosmetic's creator (cosmetic.createdById)
        // their 70% pool, split with a reseller only as below. Official items
        // keep the legacy meta.paidToUserIds distribution.
        const price = unitAmount;
        const creatorId = singleCosmetic.createdById;

        // Only a verified resale listing (a row, not the client's attribution)
        // held by someone other than the buyer diverts a seller share. Every
        // other sale pays the creator the full pool: the official shop, their
        // own storefront, a missing or unverified attribution, and a buyer going
        // through their own listing (the kickback would be a self-discount).
        //
        // A reseller is paid the share recorded on their listing, not the item's
        // current one: the creator can cut it — or withdraw resale outright —
        // long after other creators built a storefront around the terms they
        // were offered. The listing row is also the permission, so it outlives
        // `sellableByOthers` going false.
        const resale =
          creatorId &&
          resaleListing &&
          viaShopUserId &&
          viaShopUserId !== userId &&
          viaShopUserId !== creatorId
            ? { resellerId: viaShopUserId, share: resaleListing.sellerShare }
            : null;
        const { creatorPool, sellerAmount, creatorAmount } = computeCreatorShopSplit(
          price,
          resale?.share ?? 0
        );

        let recipients: { userId: number; amount: number }[];
        if (creatorId) {
          if (resale) {
            recipients = [
              ...(creatorAmount > 0 ? [{ userId: creatorId, amount: creatorAmount }] : []),
              ...(sellerAmount > 0 ? [{ userId: resale.resellerId, amount: sellerAmount }] : []),
            ];
          } else {
            recipients = [{ userId: creatorId, amount: creatorPool }];
          }
          // Never pay the buyer their own money back (same rule as
          // `purchaseStickerUses`); a reseller who made the sale is still paid.
          if (creatorId === userId) recipients = recipients.filter((r) => r.userId !== userId);
        } else {
          recipients = (meta?.paidToUserIds ?? []).map((uid) => ({
            userId: uid,
            amount: Math.floor(price / (meta?.paidToUserIds?.length ?? 1)),
          }));
        }

        // Pay recipients in the same Buzz color(s) the buyer paid with: the
        // blue-paid portion of the price pays out as blue (pro-rated per
        // recipient, floored), the rest in the domain color.
        const payouts = recipients.flatMap((r) => {
          const blueAmount = price > 0 ? Math.floor((r.amount * bluePaid) / price) : 0;
          return [
            { userId: r.userId, amount: blueAmount, color: 'blue' as BuzzSpendType },
            { userId: r.userId, amount: r.amount - blueAmount, color: buzzType },
          ].filter((p) => p.amount > 0);
        });

        const paid = await Promise.all(
          payouts.map(async (p) => {
            const { transactionId: payoutTransactionId } = await createBuzzTransaction({
              fromAccountId: 0,
              toAccountId: p.userId,
              toAccountType: p.color,
              amount: p.amount,
              type: TransactionType.Sell,
              description: `A user has purchased your cosmetic - ${shopItem.title}`,
              // Unique per recipient and color so payouts never collide on the
              // same external id.
              externalTransactionId: `${transactionId}:sell:${p.userId}:${p.color}`,
              details: { purchasedBy: userId, originalAmount: unitAmount },
            });
            // The transaction id is what makes a takedown a true refund of this
            // payout rather than a fresh reversing charge.
            return { ...p, transactionId: payoutTransactionId ?? undefined };
          })
        );

        // Record what was actually paid, per recipient and color. A takedown
        // reverses these rather than re-deriving a split whose reseller context
        // no longer exists.
        await dbWrite.userCosmeticShopPurchases.update({
          where: { buzzTransactionId: transactionId },
          data: {
            meta: {
              payouts: paid,
              platformCut: price - paid.reduce((sum, p) => sum + p.amount, 0),
            } satisfies CosmeticPurchaseMeta as Prisma.InputJsonValue,
          },
        });
      }, 3);
    } catch (e) {
      // We will NOT stop the user interaction for this.
      logToAxiom({
        level: 'error',
        message: 'Failed to distribute funds',
        data: {
          shopItemId,
          userId,
          transactionId,
          error: e,
        },
      });
    }

    // After the payouts: a wait on the listing row must not delay paying the creators.
    await countShopItemSaleAfterGrant(shopItemId);

    return data;
  } catch (error) {
    // With a client key, a unique violation here means a request with the same
    // key recorded this purchase first; the prefix is shared with it, so it is
    // not refunded from here.
    if (idempotencyKey && isPrismaUniqueViolation(error))
      throw purchaseStateUnknown({ ...chargeContext, error }, 'same key already recorded');

    // Charged and not fully refunded is "state unknown", logged for
    // reconciliation; only a refund known to cover the charge reaches the
    // refusal below.
    await refundClaimedCharge(
      () =>
        refundMultiAccountTransaction(
          {
            externalTransactionIdPrefix: transactionId,
            description: `Failed to purchase cosmetic - ${shopItem.title}`,
            // So the refund can be traced to its claim.
            details: { claim: transactionId },
          },
          refundCallOptions
        ),
      { ...chargeContext, error }
    );

    // Refunded, so nothing is charged: a refusal, which lets the client retry
    // with a new key instead of replaying the refunded one.
    throw throwBadRequestError('Failed to purchase cosmetic');
  }
};

export const getUserPreviewImagesForCosmetics = async ({
  userId,
  browsingLevel,
  features,
  limit = 5,
}: {
  userId: number;
  features: FeatureAccess;
} & GetPreviewImagesInput) => {
  const userImages = await getAllImages({
    userId,
    limit: 2 * limit,
    sort: ImageSort.MostReactions,
    browsingLevel,
    include: [],
    period: MetricTimeframe.AllTime,
    periodMode: 'stats',
    types: [MediaType.image],
    withMeta: false,
    dbTarget: features.datapacketRead ? 'datapacket' : 'read',
  });

  const images = userImages.items.slice(0, limit);

  if (images.length <= limit) {
    // Get some of the civit ones:
    const featuredImagesCollection = await dbRead.collection.findFirst({
      where: {
        userId: -1, // Civit
        type: CollectionType.Image,
        name: {
          contains: 'Featured',
        },
        mode: null,
      },
    });

    if (!featuredImagesCollection) {
      return images;
    }

    const collectionImages = await getAllImages({
      collectionId: featuredImagesCollection.id,
      limit,
      browsingLevel,
      include: [],
      period: MetricTimeframe.AllTime,
      periodMode: 'stats',
      sort: ImageSort.Newest,
      types: [MediaType.image],
      withMeta: false,
      dbTarget: features.datapacketRead ? 'datapacket' : 'read',
    });

    return [...images, ...collectionImages.items].slice(0, limit);
  }

  return images;
};
