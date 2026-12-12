import { Prisma } from '@prisma/client';
import { omit } from 'lodash-es';
import { DEFAULT_CANVAS } from '~/components/Cosmetics/EventDecoration/event-decoration-placement';
import type { CosmeticEntity } from '~/shared/utils/prisma/enums';
import { CosmeticType } from '~/shared/utils/prisma/enums';
import type { UserSettingsSchema } from '~/server/schema/user.schema';
import dayjs from '~/shared/utils/dayjs';
import { parseStickerAnchor, parseStickerContentScale } from '~/shared/utils/sticker-anchor';
import { SearchIndexUpdateQueueAction } from '~/server/common/enums';
import { dbRead, dbWrite } from '~/server/db/client';
import {
  cosmeticCache,
  cosmeticEntityCaches,
  eventDecorationEntityCaches,
  publicContentCaches,
  refreshOwnedStickerCache,
  userCosmeticCache,
  userOwnedStickerCache,
} from '~/server/redis/caches';
import type { GetByIdInput } from '~/server/schema/base.schema';
import type {
  EquipCosmeticInput,
  GetStickerCosmeticsInput,
  GetPaginatedCosmeticsInput,
  SetStickerPlacementRatingInput,
  UnequipCosmeticInput,
  UpdateEventHatFitInput,
} from '~/server/schema/cosmetic.schema';
import {
  articlesSearchIndex,
  imagesMetricsSearchIndex,
  modelsSearchIndex,
} from '~/server/search-index';
import { queueWornCosmeticsUpdate } from '~/server/search-index/users.search-index';
import { throwAuthorizationError, throwBadRequestError } from '~/server/utils/errorHandling';
import {
  bustDefaultCosmeticsCache,
  DEFAULT_COSMETIC_TYPE,
} from '~/server/services/default-cosmetics.service';
import { getEntityOwnerId } from '~/server/services/entity-owner.service';
import { takeOffEventHats } from '~/server/services/event-hat-removal.sql';
import {
  WITHHELD_COSMETIC_ERROR,
  getWithheldCosmeticIds,
} from '~/server/services/creator-shop-withheld';
import { bustUserCreatorCache } from '~/server/services/user-creator.service';
import { syncEventRosterMember, syncEventRosterMembers } from '~/server/events/points/roster-sync';
import { refreshShowcaseHats } from '~/server/events/showcase-hat';
import { syncOwnerEventHats, syncOwnersEventHats } from '~/server/events/points/sync';
import {
  getEventDecorationDefinition,
  isEventDecorationData,
} from '~/shared/constants/event-decoration.constants';
import type { EventViewer } from '~/server/events/event-access';
import type { EventDecorationDefinition } from '~/shared/constants/event-decoration.constants';
import { refreshEventDecorations } from '~/server/events/event-decoration-cache';
import {
  getVisibleDecorationEvents,
  isEventDecorationWearable,
} from '~/server/events/event-decoration-access';
import type { EventDecorationData } from '~/shared/constants/event-decoration.constants';
import { STICKER_SLUG_ERROR, isValidStickerSlug } from '~/shared/utils/sticker-token';
import {
  STICKER_PLACEMENT_RATING_MASK,
  stickerPlacementRatingFlags,
} from '~/shared/constants/cosmetic-flags.constants';
import type {
  ContentDecorationCosmetic,
  EventDecorationCosmetic,
  StickerCosmetic,
} from '~/server/selectors/cosmetic.selector';
import { simpleCosmeticSelect } from '~/server/selectors/cosmetic.selector';
import { DEFAULT_PAGE_SIZE, getPagination, getPagingData } from '~/server/utils/pagination-helpers';
import { queueImageSearchIndexUpdate } from '~/server/services/image.service';
import {
  getCosmeticArtworkUrl,
  queueCosmeticPerceptualHash,
} from '~/server/services/cosmetic-phash.service';

export async function getCosmeticDetail({ id }: GetByIdInput) {
  const cosmetic = await dbRead.cosmetic.findUnique({
    where: { id },
  });

  return cosmetic;
}

/** A cosmetic's shop items, for the editor: a creator's item in any of them is edited through it. */
export function getCosmeticShopItemStatuses({ id }: GetByIdInput) {
  return dbRead.cosmeticShopItem.findMany({
    where: { cosmeticId: id },
    select: { id: true, status: true },
    orderBy: { id: 'asc' },
  });
}

export async function getStickerCosmetics({ ids }: GetStickerCosmeticsInput) {
  const cosmetics = await cosmeticCache.fetch(ids);

  return Object.values(cosmetics)
    .filter((cosmetic) => cosmetic.type === CosmeticType.Sticker)
    .map(({ id, name, data }) => {
      const { slug, url, animated } = (data ?? {}) as StickerCosmetic['data'];
      return {
        id,
        name,
        slug,
        url,
        animated,
        anchor: parseStickerAnchor(data),
        contentScale: parseStickerContentScale(data),
      };
    })
    .filter((sticker) => !!sticker.slug && !!sticker.url);
}

/**
 * Who made a sticker, and where to buy it.
 *
 * Separate from `getStickerCosmetics` because the shared `cosmeticCache` does not
 * hold a creator — it selects id/name/type/data/source, and widening a cache
 * every avatar and badge lookup goes through is the wrong trade for this. Both
 * callers are hovers, one id at a time, so the volume this stays uncached for is
 * small and bounded.
 *
 * Emits the href rather than the username, matching the placement card: a
 * template literal accepts null silently, which is how `/user/null/shop` once
 * shipped past a typecheck. No consumer can build the wrong link if none of them
 * builds one.
 */
export async function getStickerAttribution({ ids }: GetStickerCosmeticsInput) {
  const cosmetics = await dbRead.cosmetic.findMany({
    where: {
      id: { in: ids },
      type: CosmeticType.Sticker,
      // Not yet released, or no longer available, is not a thing to attribute.
      // The procedure is public and takes an id array, so without this a staged
      // sticker is readable before its launch.
      OR: [{ availableStart: null }, { availableStart: { lte: new Date() } }],
      AND: [{ OR: [{ availableEnd: null }, { availableEnd: { gte: new Date() } }] }],
    },
    select: {
      id: true,
      name: true,
      createdById: true,
      creator: {
        select: { username: true, deletedAt: true, bannedAt: true, settings: true },
      },
    },
  });

  return cosmetics.map((cosmetic) => {
    const creator = cosmetic.creator;
    // Only link to a shop someone can actually buy from. A disabled shop is a
    // 404 to visitors, and a comment can name any sticker — including a
    // staff-authored cosmetic whose creator never opened one — so unlike the
    // placement card, a link here is not implied by someone having bought it.
    // Same predicate the shop listings filter on.
    const settings = (creator?.settings ?? {}) as UserSettingsSchema;
    const shopEnabled = settings.creatorShop?.enabled === true;
    // A deleted or banned creator keeps the sticker drawable and its name worth
    // showing; it just has nowhere to send anyone. `deletedAt` alone would be a
    // narrower rule than the rest of the codebase applies to attributing someone.
    const withheld = !!creator?.deletedAt || !!creator?.bannedAt;
    const username = withheld ? null : creator?.username ?? null;
    return {
      id: cosmetic.id,
      name: cosmetic.name,
      // The viewer's side needs an id to check a block against, and every other
      // creator card on the page keys its lookup on id rather than username —
      // two keys for one creator otherwise misses both caches.
      creatorId: withheld ? null : cosmetic.createdById,
      creatorName: username,
      shopHref: username && shopEnabled ? `/user/${username}/shop` : null,
    };
  });
}

/**
 * Writes both placement-rating bits in one statement, so the two can never be
 * set together and a moderator flipping some other bit is not overwritten.
 */
export async function setStickerPlacementRating({ id, rating }: SetStickerPlacementRatingInput) {
  const [row] = await dbWrite.$queryRaw<{ flags: number }[]>`
    UPDATE "Cosmetic"
    SET flags = (flags & ~${STICKER_PLACEMENT_RATING_MASK}::int) | ${stickerPlacementRatingFlags[rating]}
    WHERE id = ${id} AND type = 'Sticker'::"CosmeticType"
    RETURNING flags
  `;
  if (!row) throw throwBadRequestError("That sticker doesn't exist");

  await cosmeticCache.refresh(id);
  return { id, flags: row.flags };
}

export async function getOwnedStickerCosmetics(userId: number) {
  const owned = await userOwnedStickerCache.fetch([userId]);
  const ids = owned[userId]?.cosmeticIds ?? [];
  if (!ids.length) return [];

  return getStickerCosmetics({ ids });
}

/** A cosmetic's claim window is open: both ends set, and now strictly between them. */
export function isCosmeticWindowOpen(cosmetic: {
  availableStart: Date | null;
  availableEnd: Date | null;
}) {
  return dayjs().isBetween(cosmetic.availableStart, cosmetic.availableEnd);
}

export async function isCosmeticAvailable(id: number, userId?: number) {
  const cosmetic = await dbRead.cosmetic.findUnique({
    where: { id },
    select: { availableStart: true, availableEnd: true, availableQuery: true },
  });
  if (!cosmetic) throw new Error("That cosmetic doesn't exist");

  if (!isCosmeticWindowOpen(cosmetic)) return false;
  else if (cosmetic.availableQuery) {
    if (!userId) return false;
    if (!(await cosmeticQueryPasses(cosmetic.availableQuery, userId))) return false;
  }

  return true;
}

/** Runs a cosmetic's `availableQuery` for a user. */
export async function cosmeticQueryPasses(query: string, userId: number) {
  const result = await dbRead.$queryRawUnsafe<{ available: boolean }[]>(
    query.replace(/\$\{userId\}/g, `${userId}`)
  );
  return !!result[0]?.available;
}

export const getPaginatedCosmetics = async (input: GetPaginatedCosmeticsInput) => {
  const { limit = DEFAULT_PAGE_SIZE, page } = input || {};
  const { take, skip } = getPagination(limit, page);

  const where: Prisma.CosmeticFindManyArgs['where'] = {};
  const search = input.name?.trim();
  if (search) {
    const byName = { name: { contains: search, mode: 'insensitive' as const } };
    where.OR = /^\d{1,9}$/.test(search) ? [byName, { id: Number(search) }] : [byName];
  }
  if (input.types && input.types.length) where.type = { in: input.types };
  const items = await dbRead.cosmetic.findMany({
    where,
    take,
    skip,
    select: {
      ...simpleCosmeticSelect,
      _count: {
        select: {
          cosmeticShopItems: true,
        },
      },
    },
    orderBy: { createdAt: 'desc' },
  });

  const count = await dbRead.cosmetic.count({ where });

  return getPagingData({ items, count: (count as number) ?? 0 }, limit, page);
};

export async function equipCosmeticToEntity({
  cosmeticId,
  claimKey,
  equippedToType,
  equippedToId,
  userId,
  isModerator,
}: EquipCosmeticInput & { userId: number; isModerator?: boolean }) {
  const userCosmetic = await dbWrite.userCosmetic.findFirst({
    where: { userId, cosmeticId, claimKey },
    select: {
      obtainedAt: true,
      equippedToId: true,
      equippedToType: true,
      forId: true,
      forType: true,
      data: true,
      cosmetic: { select: { type: true, data: true } },
    },
  });

  if (!userCosmetic) throw new Error("You don't have that cosmetic");
  const eventDecoration = isEventDecorationData(userCosmetic.cosmetic.data)
    ? userCosmetic.cosmetic.data
    : undefined;
  // Same rule as equipCosmetic: stickers are owned, not equipped. This is the
  // other door into that state — it would hand the decoration renderer a `data`
  // shape with no cssFrame or offset, on an entity nobody chose it for.
  if (userCosmetic.cosmetic.type === CosmeticType.Sticker)
    throw new Error('Stickers cannot be equipped');
  if ((await getWithheldCosmeticIds([cosmeticId], dbWrite)).size)
    throw throwBadRequestError(WITHHELD_COSMETIC_ERROR);
  if (
    userCosmetic.forId &&
    userCosmetic.forType &&
    (userCosmetic.forId !== equippedToId || userCosmetic.forType !== equippedToType)
  ) {
    throw new Error('You cannot equip this cosmetic to this entity');
  }
  if ((await getEntityOwnerId(equippedToType, equippedToId, dbWrite)) !== userId)
    throw throwAuthorizationError('You can only decorate your own content');
  const now = new Date();
  let updated: { count: number } | undefined;
  if (eventDecoration) {
    const definition = await assertCanPlaceEventDecoration({
      decoration: eventDecoration,
      placedAt: getPlacedAt(userCosmetic.data),
      equippedToType,
      now,
      user: { id: userId, isModerator },
    });
    const { moveCooldownMs } = definition;
    if (equippedToType === 'Image')
      await assertImageCanWearEventDecoration(equippedToId, definition);
    // The cooldown is enforced by the write itself, not only by the read above: concurrent equips
    // of one decoration all read the same placedAt, and each placement counts toward a score.
    // Placed before the displacement below so a refused move leaves the target entity untouched.
    // placedAt lives in `data` because equippedAt is cleared on unequip.
    const count = await dbWrite.$executeRaw`
      UPDATE "UserCosmetic"
      SET "equippedToId" = ${equippedToId},
          "equippedToType" = ${equippedToType}::"CosmeticEntity",
          "equippedAt" = ${now},
          "data" = (CASE WHEN jsonb_typeof("data") = 'object' THEN "data" ELSE '{}'::jsonb END)
            || jsonb_build_object('placedAt', ${now.toISOString()}::text)
      WHERE "userId" = ${userId} AND "cosmeticId" = ${cosmeticId} AND "claimKey" = ${claimKey}
        AND ("data"->>'placedAt' IS NULL
          OR ("data"->>'placedAt')::timestamptz <= ${new Date(now.getTime() - moveCooldownMs)})
    `;
    if (!count) throw throwBadRequestError('This was moved recently. Try again in a few minutes');
    updated = { count };
  }

  // An entity wears one frame and one event decoration: equipping either displaces only its own kind.
  const onEntity = await dbWrite.userCosmetic.findMany({
    where: { userId, equippedToId, equippedToType },
    select: { cosmeticId: true, claimKey: true, cosmetic: { select: { data: true } } },
  });
  const displaced = onEntity.filter(
    (x) =>
      isEventDecorationData(x.cosmetic.data) === !!eventDecoration &&
      !(x.cosmeticId === cosmeticId && x.claimKey === claimKey)
  );
  if (displaced.length)
    await dbWrite.userCosmetic.updateMany({
      where: {
        userId,
        OR: displaced.map((x) => ({ cosmeticId: x.cosmeticId, claimKey: x.claimKey })),
      },
      data: { equippedToId: null, equippedToType: null, equippedAt: null },
    });

  updated ??= await dbWrite.userCosmetic.updateMany({
    where: { userId, cosmeticId, claimKey },
    data: { equippedToId, equippedToType, equippedAt: now },
  });

  if (eventDecoration)
    void syncOwnerEventHats(userId, [
      { entityType: equippedToType, entityId: equippedToId },
      ...(userCosmetic.equippedToId && userCosmetic.equippedToType
        ? [{ entityType: userCosmetic.equippedToType, entityId: userCosmetic.equippedToId }]
        : []),
    ]);
  // Which hat a listed roster member wears is on their card.
  if (eventDecoration) void syncEventRosterMember(userId, { onlyIfListed: true });

  await refreshEntityDecorationCaches(equippedToType, [equippedToId]);

  if (equippedToType === 'Model')
    await modelsSearchIndex.queueUpdate([
      { id: equippedToId, action: SearchIndexUpdateQueueAction.Update },
    ]);
  if (equippedToType === 'Image')
    await queueImageSearchIndexUpdate({
      ids: [equippedToId],
      action: SearchIndexUpdateQueueAction.Update,
    });
  if (equippedToType === 'Article')
    await articlesSearchIndex.queueUpdate(
      [{ id: equippedToId, action: SearchIndexUpdateQueueAction.Update }],
      { reason: 'cosmetic' }
    );

  // Clear cache for previous entity if it was equipped
  if (userCosmetic.equippedToId && userCosmetic.equippedToType) {
    await refreshEntityDecorationCaches(userCosmetic.equippedToType, [userCosmetic.equippedToId]);
  }

  // Last, so a refusal still leaves both ends of the move refreshed: the sweep refreshes only where it
  // found the cosmetic.
  await refuseIfWithheldAfterEquip([cosmeticId]);
  return updated;
}

export async function unequipCosmetic({
  cosmeticId,
  equippedToId,
  userId,
  claimKey,
  equippedToType,
}: UnequipCosmeticInput & { userId: number }) {
  const updated = await dbWrite.userCosmetic.updateMany({
    // Without a claimKey this still matches one row: equipping displaces the owner's other
    // decoration of the same kind on that entity.
    where: { cosmeticId, equippedToId, equippedToType, userId, ...(claimKey && { claimKey }) },
    data: { equippedToId: null, equippedToType: null, equippedAt: null },
  });
  if (updated.count) {
    void syncOwnerEventHats(userId, [{ entityType: equippedToType, entityId: equippedToId }]);
    void syncEventRosterMember(userId, { onlyIfListed: true });
  }

  await refreshEntityDecorationCaches(equippedToType, [equippedToId]);

  if (equippedToType === 'Model')
    await modelsSearchIndex.queueUpdate([
      { id: equippedToId, action: SearchIndexUpdateQueueAction.Update },
    ]);
  if (equippedToType === 'Image')
    await queueImageSearchIndexUpdate({
      ids: [equippedToId],
      action: SearchIndexUpdateQueueAction.Update,
    });
  if (equippedToType === 'Article')
    await articlesSearchIndex.queueUpdate(
      [{ id: equippedToId, action: SearchIndexUpdateQueueAction.Update }],
      { reason: 'cosmetic' }
    );

  return updated;
}

/** Takes every hat of `event` the user has on their content off it. */
export async function unequipEventHats({ userId, event }: { userId: number; event: string }) {
  const takenOff = await takeOffEventHats(dbWrite, { userId, event });
  if (takenOff.length)
    await afterHoldingsRemoved(
      [userId],
      takenOff.map(({ data, ...hat }) => ({ ...hat, cosmetic: { data } }))
    );
  return { removed: takenOff.length };
}

export async function getCosmeticsForEntity({
  ids,
  entity,
}: {
  ids: number[];
  entity: CosmeticEntity;
}) {
  if (ids.length === 0) return {};
  const frames = await cosmeticEntityCaches[entity].fetch(ids);
  const result: Record<number, ContentDecorationCosmetic> = {};
  // Frame entries cached for up to a day may predate the lookup dropping claimKey.
  for (const [id, frame] of Object.entries(frames)) {
    const { claimKey: _claimKey, ...rest } = frame as typeof frame & { claimKey?: string };
    result[Number(id)] = rest;
  }
  return result;
}

/**
 * The event decoration each entity wears, for events this viewer may see (event-access.ts). Skips
 * the read while none lets this type wear one.
 */
export async function getEventDecorationsForEntity({
  ids,
  entity,
  writeBack,
  viewer,
}: {
  ids: number[];
  entity: CosmeticEntity;
  /** false on pages nobody revisits, so a walk does not fill Redis with misses. */
  writeBack?: boolean;
  /**
   * Who is looking. Before launch only flagged users see decorations, so pass one only where the
   * response is never cached for someone else; omitted, the viewer is treated as signed out.
   */
  viewer?: EventViewer;
}): Promise<Record<number, EventDecorationCosmetic>> {
  if (ids.length === 0) return {};
  return decorationsForEvents({
    ids,
    entity,
    writeBack,
    events: await getVisibleDecorationEvents(entity, viewer),
  });
}

/** The event decoration each entity wears, for the given events only. */
async function decorationsForEvents({
  ids,
  entity,
  writeBack,
  events,
}: {
  ids: number[];
  entity: CosmeticEntity;
  writeBack?: boolean;
  events: Set<string>;
}): Promise<Record<number, EventDecorationCosmetic>> {
  if (!ids.length || !events.size) return {};
  const decorations = await eventDecorationEntityCaches[entity].fetch(ids, { writeBack });
  const visible: Record<number, EventDecorationCosmetic> = {};
  for (const [id, decoration] of Object.entries(decorations))
    if (isEventDecorationData(decoration.data) && events.has(decoration.data.event)) {
      // Picked field by field: entries cached before the claimKey was dropped still carry it.
      const { name, type, source, data, equippedToId, equippedToType } = decoration;
      visible[Number(id)] = {
        id: decoration.id,
        name,
        type,
        source,
        data,
        equippedToId,
        equippedToType,
      };
    }
  return visible;
}

/**
 * This viewer's event decorations on ids the caller names, for cards served from a cache every
 * viewer shares. The ids are the caller's, not a feed's, so only public content answers: a hat on
 * anything else would tell the caller it exists.
 */
export async function getViewerEventDecorations({
  ids,
  entity,
  viewer,
}: {
  ids: number[];
  entity: 'Image' | 'Model' | 'Article';
  viewer: EventViewer;
}) {
  return onlyPublicContent(entity, await getEventDecorationsForEntity({ ids, entity, viewer }));
}

async function onlyPublicContent(
  entity: 'Image' | 'Model' | 'Article',
  decorations: Record<number, EventDecorationCosmetic>
) {
  const worn = Object.keys(decorations).map(Number);
  if (!worn.length) return decorations;
  const visible = (await publicContentCaches[entity]?.fetch(worn)) ?? {};
  return Object.fromEntries(
    Object.entries(decorations).filter(([id]) => visible[Number(id)])
  ) as typeof decorations;
}

/**
 * The search grids' hats on public ids, for exactly the events the caller already read: the same
 * set decides whether the answer may be cached, so a flag read that flickers between the two can
 * never put a tester's preview hats in an answer cached for everyone.
 */
export async function getSearchEventDecorations({
  ids,
  entity,
  events,
}: {
  ids: number[];
  entity: 'Image' | 'Model' | 'Article';
  events: Set<string>;
}) {
  return onlyPublicContent(entity, await decorationsForEvents({ ids, entity, events }));
}

/**
 * Whether the events this viewer was read to see are everyone's, so one answer can serve them all.
 * For a signed-out viewer `events` already is everyone's set.
 *
 * 🔴 Non-empty as well as equal. Before launch the signed-out set is empty, and a cached empty
 * answer would be served to a tester asking the same URL, hiding their preview. After a kill switch
 * the signed-out set empties again, so hats stop being cached the moment the flag goes off.
 */
export async function isEveryonesDecorationAnswer(
  entity: CosmeticEntity,
  events: Set<string>,
  viewer: EventViewer
) {
  if (!viewer) return events.size > 0;
  const everyone = await getVisibleDecorationEvents(entity, undefined);
  return (
    everyone.size > 0 &&
    events.size === everyone.size &&
    [...events].every((event) => everyone.has(event))
  );
}

const equippedHatSelect = {
  userId: true,
  equippedToId: true,
  equippedToType: true,
  cosmetic: { select: { data: true } },
} as const;

// Event hats among deleted holdings come off the live hat map; other cosmetics never earn.
function writeThroughRemovedEventHats(
  rows: {
    userId: number;
    equippedToId: number | null;
    equippedToType: CosmeticEntity | null;
    cosmetic?: { data: unknown } | null;
  }[]
) {
  const hats = rows.flatMap(({ userId, equippedToId, equippedToType, cosmetic }) =>
    equippedToId && equippedToType && isEventDecorationData(cosmetic?.data)
      ? [{ userId, entityType: equippedToType, entityId: equippedToId }]
      : []
  );
  if (!hats.length) return Promise.resolve();
  // Both catch and log their own failures, so a caller may leave this unawaited.
  return Promise.all([
    syncOwnersEventHats(hats),
    syncEventRosterMembers(
      hats.map((h) => h.userId),
      { onlyIfListed: true }
    ),
  ]).then(() => undefined);
}

async function refreshEntityDecorationCaches(type: CosmeticEntity, ids: number[]) {
  await cosmeticEntityCaches[type].refresh(ids);
  await eventDecorationEntityCaches[type].refresh(ids);
}

export function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function getPlacedAt(userData: unknown) {
  const placedAt = asObject(userData).placedAt;
  return typeof placedAt === 'string' ? new Date(placedAt) : undefined;
}

/**
 * An event decoration counts toward its owner's team score, so it may only go on a type its event
 * allows, once its event has opened to this user (it stays usable after the event ends), and not
 * again within the event's cooldown.
 */
async function assertCanPlaceEventDecoration({
  decoration,
  placedAt,
  equippedToType,
  now,
  user,
}: {
  decoration: EventDecorationData;
  placedAt: Date | undefined;
  equippedToType: CosmeticEntity;
  now: Date;
  user: EventViewer;
}) {
  const definition = getEventDecorationDefinition(decoration.event);
  if (!definition || !(await isEventDecorationWearable(definition, user, now)))
    throw throwBadRequestError("This isn't available right now");
  if (!definition.entityTypes.includes(equippedToType))
    throw throwBadRequestError('This cannot be put on that kind of content');

  const readyAt = placedAt && new Date(placedAt.getTime() + definition.moveCooldownMs);
  if (readyAt && readyAt > now)
    throw throwBadRequestError(
      `This was moved recently. You can move it again at ${readyAt.toISOString()}`
    );

  return definition;
}

/**
 * An image outside a post (an article cover, a profile picture, an image whose post was deleted)
 * is left out of every feed and its page 404s for anyone but its owner, so a hat on it is seen
 * almost nowhere.
 */
export async function assertImageCanWearEventDecoration(
  imageId: number,
  definition: Pick<EventDecorationDefinition, 'label' | 'entityTypes'>
) {
  const image = await dbWrite.image.findUnique({
    where: { id: imageId },
    select: { postId: true },
  });
  if (image?.postId) return;

  // Point at the article only for an event whose decoration can go on one.
  const article = definition.entityTypes.includes('Article')
    ? await dbWrite.article.findUnique({ where: { coverId: imageId }, select: { id: true } })
    : null;
  throw throwBadRequestError(
    article
      ? `This image is your article's cover, which isn't shown on its own. Put the hat on the article instead: Add ${definition.label} in the article's ⋯ menu.`
      : 'Hats can only go on images that are in a post.'
  );
}

export const grantCosmetics = async ({
  userId,
  cosmeticIds,
}: {
  userId: number;
  cosmeticIds: number[];
}) => {
  if (cosmeticIds.length === 0) return;

  await dbWrite.$executeRaw`
    INSERT INTO "UserCosmetic"("userId", "cosmeticId", "claimKey")
    SELECT
      ${userId} "userId",
      c.id as "cosmeticId",
      'claimed'
    FROM "Cosmetic" c
    WHERE c.id IN (${Prisma.join(cosmeticIds)})
    ON CONFLICT DO NOTHING;
  `;

  await refreshOwnedStickerCache([userId]);
};

// NOTE(moderator-migration): grantCosmeticsToUsers (the moderator cross-product grant) now lives in the
// spoke app (apps/moderator, Kysely). The shared grantCosmetics helper above stays (payments/referrals).

/**
 * Revoke cosmetics from users across the cross product. Deletes every UserCosmetic row for the pairs,
 * including equipped ones — equipped placements are captured first so entity caches and search indexes
 * can be refreshed once the rows are gone.
 */
export async function revokeCosmeticsFromUsers({
  userIds,
  cosmeticIds,
  claimKeys,
}: {
  userIds: number[];
  cosmeticIds: number[];
  /**
   * Restricts the revoke to holdings obtained through specific grants. A pack
   * takedown needs this: the same cosmetic may also have been bought on its own,
   * and that purchase is not what was taken down.
   *
   * An EMPTY array means "no grant matches", which revokes nothing. Treating it
   * as absent would widen a scoped revoke into an unscoped one — for a pack that
   * never sold, every holder of every member.
   */
  claimKeys?: string[];
}) {
  if (claimKeys && !claimKeys.length) return { revoked: 0 };

  const uniqueUserIds = [...new Set(userIds)];
  const uniqueCosmeticIds = [...new Set(cosmeticIds)];
  const claimKeyFilter = claimKeys ? { claimKey: { in: [...new Set(claimKeys)] } } : {};

  const equipped = await dbWrite.userCosmetic.findMany({
    where: {
      userId: { in: uniqueUserIds },
      cosmeticId: { in: uniqueCosmeticIds },
      ...claimKeyFilter,
      equippedToId: { not: null },
    },
    select: equippedHatSelect,
  });
  const wearers = await dbWrite.userCosmetic.findMany({
    where: {
      userId: { in: uniqueUserIds },
      cosmeticId: { in: uniqueCosmeticIds },
      ...claimKeyFilter,
      ...wornByUser,
    },
    select: { userId: true },
  });

  const { count } = await dbWrite.userCosmetic.deleteMany({
    where: {
      userId: { in: uniqueUserIds },
      cosmeticId: { in: uniqueCosmeticIds },
      ...claimKeyFilter,
    },
  });
  await afterHoldingsRemoved(uniqueUserIds, equipped);
  await queueWornCosmeticsUpdate(wearers.map((row) => row.userId));

  return { revoked: count };
}

/** Clears every worn or content-placed copy of a cosmetic whose creator-shop listing is withheld. */
export async function unequipWithheldCosmetic(cosmeticId: number | null | undefined) {
  if (cosmeticId == null) return;
  if (!(await getWithheldCosmeticIds([cosmeticId], dbWrite)).has(cosmeticId)) return;

  const wornWhere = {
    cosmeticId,
    OR: [{ equippedAt: { not: null } }, { equippedToId: { not: null } }],
  } satisfies Prisma.UserCosmeticWhereInput;
  const worn = await dbWrite.userCosmetic.findMany({
    where: wornWhere,
    select: {
      userId: true,
      equippedToId: true,
      equippedToType: true,
      cosmetic: { select: { data: true } },
    },
  });
  if (!worn.length) return;

  await dbWrite.userCosmetic.updateMany({
    where: wornWhere,
    data: { equippedAt: null, equippedToId: null, equippedToType: null },
  });
  const userIds = [...new Set(worn.map((row) => row.userId))];
  await afterHoldingsRemoved(userIds, worn);
  // Rows not placed on content were worn by the user, which their search document shows.
  await queueWornCosmeticsUpdate(
    worn.filter((row) => row.equippedToId === null).map((row) => row.userId)
  );
  await bustUserCreatorCache(userIds);
}

/**
 * Call after an equip's write has committed. A verdict commits before its sweep above runs
 * (`reviewCreatorShopItem` must keep that order, outside one transaction), so either that sweep saw
 * this equip or this re-check sees the verdict: one of the two takes the cosmetic off.
 */
export async function refuseIfWithheldAfterEquip(cosmeticIds: number[]) {
  const withheld = await getWithheldCosmeticIds(cosmeticIds, dbWrite);
  if (!withheld.size) return;
  for (const cosmeticId of withheld) await unequipWithheldCosmetic(cosmeticId);
  throw throwBadRequestError(WITHHELD_COSMETIC_ERROR);
}

/** A holding the user wears themselves, which their search document shows. */
const wornByUser = {
  equippedAt: { not: null },
  equippedToId: null,
} satisfies Prisma.UserCosmeticWhereInput;

type RemovedEquippedHolding = {
  userId: number;
  equippedToId: number | null;
  equippedToType: CosmeticEntity | null;
  cosmetic?: { data: unknown } | null;
};

async function afterHoldingsRemoved(userIds: number[], equipped: RemovedEquippedHolding[]) {
  const hatSync = writeThroughRemovedEventHats(equipped);

  await userCosmeticCache.refresh(userIds);
  // `equipped` holds placed holdings only; a showcased hat need not be placed.
  await refreshShowcaseHats(userIds);
  await refreshOwnedStickerCache(userIds);

  const equippedByType = new Map<CosmeticEntity, number[]>();
  for (const { equippedToId, equippedToType } of equipped) {
    if (!equippedToId || !equippedToType) continue;
    equippedByType.set(equippedToType, [
      ...(equippedByType.get(equippedToType) ?? []),
      equippedToId,
    ]);
  }
  for (const [type, ids] of equippedByType) {
    await refreshEntityDecorationCaches(type, ids);
    if (type === 'Model')
      await modelsSearchIndex.queueUpdate(
        ids.map((id) => ({ id, action: SearchIndexUpdateQueueAction.Update }))
      );
    if (type === 'Image')
      await queueImageSearchIndexUpdate({ ids, action: SearchIndexUpdateQueueAction.Update });
    if (type === 'Article')
      await articlesSearchIndex.queueUpdate(
        ids.map((id) => ({ id, action: SearchIndexUpdateQueueAction.Update })),
        { reason: 'cosmetic' }
      );
  }
  return { hatSync };
}

/**
 * The cleanup `revokeCosmeticsFromUsers` runs, for holdings the moderator app already deleted.
 * `removed` only names the owners and entities to re-derive, never what to take off, so a wrong or
 * stale entry refreshes what is there.
 */
export async function refreshAfterHoldingsRemoved(
  removed: {
    userId: number;
    cosmeticId: number;
    equippedToId: number;
    equippedToType: CosmeticEntity;
  }[]
) {
  const cosmetics = await dbWrite.cosmetic.findMany({
    where: { id: { in: [...new Set(removed.map((r) => r.cosmeticId))] } },
    select: { id: true, data: true },
  });
  const dataById = new Map(cosmetics.map((c) => [c.id, c.data]));
  const { hatSync } = await afterHoldingsRemoved(
    [...new Set(removed.map((r) => r.userId))],
    removed.map(({ cosmeticId, ...row }) => ({
      ...row,
      cosmetic: { data: dataById.get(cosmeticId) ?? null },
    }))
  );
  // Awaited here, unlike the revoke, so the hat is off the map when the moderator's request returns.
  // The sync logs its own failures and the hourly reconcile settles them: a 200 does not prove it.
  await hatSync;
}

/**
 * Resolve a target descriptor (collection of approved items, or explicit
 * userIds) to the set of users that should receive a cosmetic, then grant it.
 *
 * - `target.type === 'collection'`: every user whose CollectionItem in that
 *   collection has status ACCEPTED (the moderator-approved state). When
 *   `requireApproved` is false, includes REVIEW + REJECTED too — rare, but
 *   supported for completeness.
 * - `target.type === 'userIds'`: exactly the listed users.
 *
 * `dryRun: true` resolves and returns the user list without granting.
 */
export async function assignCosmeticByTarget({
  cosmeticId,
  target,
  dryRun = false,
}: {
  cosmeticId: number;
  target:
    | { type: 'collection'; collectionId: number; requireApproved?: boolean }
    | { type: 'userIds'; userIds: number[] };
  dryRun?: boolean;
}) {
  let userIds: number[];
  if (target.type === 'userIds') {
    userIds = Array.from(new Set(target.userIds));
  } else {
    const requireApproved = target.requireApproved ?? true;
    const rows = await dbRead.$queryRaw<{ userId: number }[]>`
      SELECT DISTINCT ci."addedById" AS "userId"
      FROM "CollectionItem" ci
      WHERE ci."collectionId" = ${target.collectionId}
        AND ci."addedById" IS NOT NULL
        ${
          requireApproved
            ? Prisma.sql`AND ci."status" = 'ACCEPTED'::"CollectionItemStatus"`
            : Prisma.empty
        }
    `;
    userIds = rows.map((r) => r.userId);
  }

  if (dryRun) {
    return { granted: 0, userIds, dryRun: true };
  }

  // Single bulk insert via unnest — one round-trip vs. N. Returns rows that
  // were actually inserted (ON CONFLICT DO NOTHING skips already-granted users),
  // so `granted` reflects truth, not request size.
  let granted = 0;
  if (userIds.length > 0) {
    const inserted = await dbWrite.$queryRaw<{ userId: number }[]>`
      INSERT INTO "UserCosmetic" ("userId", "cosmeticId", "claimKey")
      SELECT u, ${cosmeticId}, 'claimed'
      FROM unnest(${userIds}::int[]) AS u
      WHERE EXISTS (SELECT 1 FROM "Cosmetic" WHERE id = ${cosmeticId})
      ON CONFLICT DO NOTHING
      RETURNING "userId"
    `;
    granted = inserted.length;
    await refreshOwnedStickerCache(inserted.map((r) => r.userId));
  }

  return { granted, userIds, dryRun: false };
}

export async function unassignCosmetic({
  cosmeticId,
  userIds,
}: {
  cosmeticId: number;
  userIds: number[];
}) {
  if (userIds.length === 0) return { count: 0 };
  const equipped = await dbWrite.userCosmetic.findMany({
    where: { cosmeticId, userId: { in: userIds }, equippedToId: { not: null } },
    select: equippedHatSelect,
  });
  const wearers = await dbWrite.userCosmetic.findMany({
    where: { cosmeticId, userId: { in: userIds }, ...wornByUser },
    select: { userId: true },
  });
  const result = await dbWrite.userCosmetic.deleteMany({
    where: { cosmeticId, userId: { in: userIds } },
  });
  await afterHoldingsRemoved(userIds, equipped);
  await queueWornCosmeticsUpdate(wearers.map((row) => row.userId));
  return { count: result.count };
}

/**
 * Sticker slugs are the send-time lookup key, so format and uniqueness are
 * enforced here — every write path (tRPC upsert, Retool) routes through it.
 */
export async function validateStickerCosmetic({
  id,
  type,
  data,
}: {
  id?: number;
  type?: CosmeticType | null;
  data?: unknown;
}) {
  if (type !== CosmeticType.Sticker) return;

  const slug = (data as { slug?: unknown } | null | undefined)?.slug;
  if (typeof slug !== 'string' || !isValidStickerSlug(slug)) {
    throw throwBadRequestError(STICKER_SLUG_ERROR);
  }

  const conflict = await findStickerSlugConflict(dbWrite, slug, id);
  if (conflict) {
    throw throwBadRequestError(`The sticker slug ":${slug}:" is already in use`);
  }
}

// Both the submit-time check above and the form's live check go through this, so
// the two can't disagree about what "taken" means.
function findStickerSlugConflict(client: typeof dbWrite, slug: string, excludeId?: number) {
  return client.cosmetic.findFirst({
    where: {
      type: CosmeticType.Sticker,
      data: { path: ['slug'], equals: slug },
      ...(excludeId ? { id: { not: excludeId } } : {}),
    },
    select: { id: true },
  });
}

/**
 * Advisory only — tells a creator a slug is taken before they fill in the rest
 * of the form. It cannot be authoritative: someone can claim the slug between
 * this call and the submit. `validateStickerCosmetic` and the partial unique
 * index are what actually decide, and must not be removed as redundant.
 */
export async function isStickerSlugAvailable({
  slug,
  excludeCosmeticId,
}: {
  slug: string;
  excludeCosmeticId?: number;
}) {
  if (!isValidStickerSlug(slug)) return { available: false };
  const conflict = await findStickerSlugConflict(dbRead, slug, excludeCosmeticId);
  return { available: !conflict };
}

export async function createCosmetic(data: Prisma.CosmeticUncheckedCreateInput) {
  await validateStickerCosmetic({ type: data.type, data: data.data });
  const cosmetic = await dbWrite.cosmetic.create({ data });

  const url = getCosmeticArtworkUrl(cosmetic.data);
  if (url) queueCosmeticPerceptualHash({ id: cosmetic.id, url });

  return cosmetic;
}

/** All a catalog edit may change on a creator's shop cosmetic. */
const CREATOR_SHOP_COSMETIC_CATALOG_FIELDS = ['availableStart', 'availableEnd'];

/** True for a creator's cosmetic that has a shop item; `c` is the "Cosmetic" row. */
export const isCreatorShopCosmeticSql = Prisma.sql`(c."createdById" IS NOT NULL
  AND EXISTS (SELECT 1 FROM "CosmeticShopItem" s WHERE s."cosmeticId" = c.id))`;

/**
 * A creator's cosmetic with a shop item, in any status, changes through `updateCreatorShopItem`, which
 * writes the item's history. The catalog routes (the cosmetic editor, the REST `cosmetic.update` and
 * `upsertCosmetic`) may change only its availability window.
 */
export async function assertCatalogMayEdit(
  id: number,
  fields: string[],
  client: Prisma.TransactionClient = dbWrite
) {
  const locked = fields.filter((field) => !CREATOR_SHOP_COSMETIC_CATALOG_FIELDS.includes(field));
  if (!locked.length) return;
  const [creatorItem] = await client.$queryRaw<{ id: number }[]>`
    SELECT c.id FROM "Cosmetic" c
    WHERE c.id = ${id} AND ${isCreatorShopCosmeticSql}
  `;
  if (creatorItem)
    throw throwBadRequestError(
      `This creator cosmetic changes through its shop item; only its availability window can change here (not ${locked.join(
        ', '
      )})`
    );
}

/** `data` with the `unset` keys dropped and `set` merged in key by key, so keys a caller never sent survive. */
export const mergedCosmeticDataSql = (
  data: Prisma.Sql,
  set: Record<string, unknown>,
  unset: string[]
) => Prisma.sql`(CASE WHEN jsonb_typeof(${data}) = 'object' THEN ${data} ELSE '{}'::jsonb END
  - ${unset}::text[]) || ${JSON.stringify(set)}::jsonb`;

/**
 * The update behind the REST `cosmetic.update` and `upsertCosmetic`. A `data` it is given merges into
 * the stored one key by key, and `unsetData` drops keys, so keys the caller never sent survive.
 */
export async function updateCosmetic(
  {
    id,
    data: { data: dataSet, ...columns },
    unsetData = [],
  }: {
    id: number;
    data: Prisma.CosmeticUncheckedUpdateInput;
    unsetData?: string[];
  },
  {
    queueHash = queueCosmeticPerceptualHash,
  }: { queueHash?: typeof queueCosmeticPerceptualHash } = {}
) {
  const touchesData = dataSet !== undefined || unsetData.length > 0;
  const fields = [
    ...Object.keys(columns).filter((key) => columns[key as keyof typeof columns] !== undefined),
    ...(touchesData ? ['data'] : []),
  ];
  const existing = await dbWrite.cosmetic.findUnique({
    where: { id },
    select: { type: true, data: true },
  });
  const set = asObject(dataSet);
  const merged = touchesData
    ? omit({ ...asObject(existing?.data), ...set }, unsetData)
    : existing?.data;
  await validateStickerCosmetic({
    id,
    type: (columns.type as CosmeticType | undefined) ?? existing?.type,
    data: merged,
  });

  const cosmetic = await dbWrite.$transaction(async (tx) => {
    // Locking the row makes a shop item created now wait for this edit (its foreign key shares the
    // lock), so the check below cannot miss it.
    await tx.$queryRaw`SELECT id FROM "Cosmetic" WHERE id = ${id} FOR UPDATE`;
    await assertCatalogMayEdit(id, fields, tx);
    if (touchesData)
      await tx.$queryRaw`
        UPDATE "Cosmetic"
        SET data = ${mergedCosmeticDataSql(Prisma.raw('data'), set, unsetData)}
        WHERE id = ${id}
        RETURNING id
      `;
    return tx.cosmetic.update({ where: { id }, data: columns });
  });
  await cosmeticCache.refresh([id]);
  if (cosmetic.type === DEFAULT_COSMETIC_TYPE) await bustDefaultCosmeticsCache();
  if (isWornOnContent(cosmetic.type, cosmetic.data))
    await refreshCosmeticWearers(id, cosmetic.data);

  const url = getCosmeticArtworkUrl(cosmetic.data);
  if (touchesData && url && url !== getCosmeticArtworkUrl(existing?.data)) {
    queueHash({ id: cosmetic.id, url });
  }

  return cosmetic;
}

/**
 * Sets one event hat's placement for everyone wearing it. The fit is merged in SQL, field by field,
 * so a save can never drop the art's measured shape, nor a field another moderator just set.
 */
export async function updateEventHatFit({ id, fit }: UpdateEventHatFitInput) {
  if (fit.brim) {
    const [row] = await dbWrite.$queryRaw<{ canvas: Prisma.JsonValue }[]>`
      SELECT data->'fit'->'canvas' AS canvas FROM "Cosmetic" WHERE id = ${id}
    `;
    const canvas = row?.canvas;
    const [width, height] =
      Array.isArray(canvas) && canvas.length === 2 && canvas.every((x) => typeof x === 'number')
        ? (canvas as [number, number])
        : DEFAULT_CANVAS;
    const [, right, y] = fit.brim;
    if (right > width || y > height)
      throw throwBadRequestError(`The brim must lie inside the art (${width}×${height})`);
  }
  const fields = Object.entries(fit).filter(([, value]) => value !== undefined);
  const set = Object.fromEntries(fields.filter(([, value]) => value !== null));
  const unset = fields.filter(([, value]) => value === null).map(([key]) => key);
  const [updated] = await dbWrite.$queryRaw<{ data: Prisma.JsonValue }[]>`
    UPDATE "Cosmetic"
    SET data = jsonb_set(
          data,
          '{fit}',
          (CASE WHEN jsonb_typeof(data->'fit') = 'object' THEN data->'fit' ELSE '{}'::jsonb END
            - ${unset}::text[]) || ${JSON.stringify(set)}::jsonb
        ),
        "updatedAt" = now()
    WHERE id = ${id} AND jsonb_typeof(data->'event') = 'string' AND data->>'type' = 'hat'
    RETURNING data
  `;
  if (!updated) throw throwBadRequestError('Only an event hat has a fit to edit');

  await cosmeticCache.refresh([id]);
  await refreshCosmeticWearers(id, updated.data);
  return { id, data: updated.data };
}

/**
 * The frame and event decoration caches copy a cosmetic's name and data onto each entity wearing it,
 * for a day; after such a cosmetic changes, every wearer is refreshed so none keeps the old copy.
 */
export async function refreshCosmeticWearers(id: number, data: unknown) {
  const worn = await dbWrite.userCosmetic.findMany({
    where: { cosmeticId: id, equippedToId: { not: null } },
    select: { equippedToId: true, equippedToType: true },
  });
  const entities = worn.flatMap(({ equippedToId, equippedToType }) =>
    equippedToId !== null && equippedToType !== null
      ? [{ entityType: equippedToType, entityId: equippedToId }]
      : []
  );
  // The frame cache skips event cosmetics and the event cache holds only them.
  if (isEventCosmeticData(data)) return refreshEventDecorations(entities);
  const byType = new Map<CosmeticEntity, number[]>();
  for (const { entityType, entityId } of entities)
    byType.set(entityType, [...(byType.get(entityType) ?? []), entityId]);
  for (const [entityType, ids] of byType)
    for (let i = 0; i < ids.length; i += 1000)
      await cosmeticEntityCaches[entityType].refresh(ids.slice(i, i + 1000));
}

const isEventCosmeticData = (data: unknown) => typeof asObject(data).event === 'string';

/** A frame or an event cosmetic: the kinds copied onto the content wearing them. */
export const isWornOnContent = (type: CosmeticType | string, data: unknown) =>
  type === CosmeticType.ContentDecoration || isEventCosmeticData(data);

export async function deleteCosmetic({ id }: { id: number }) {
  const deleted = await dbWrite.cosmetic.delete({ where: { id }, select: { type: true } });
  if (deleted.type === DEFAULT_COSMETIC_TYPE) await bustDefaultCosmeticsCache();
  return { deleted: true };
}
