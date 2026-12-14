import { TRPCError } from '@trpc/server';
import * as z from 'zod';
import { CacheTTL, constants } from '~/server/common/constants';
import { NsfwLevel } from '~/server/common/enums';
import { dbRead, dbWrite } from '~/server/db/client';
import { logToAxiom, safeError } from '~/server/logging/client';
import { REDIS_KEYS } from '~/server/redis/client';
import type {
  CreateSpotlightCardInput,
  SpotlightCardItem,
  UpdateSpotlightCardInput,
} from '~/server/schema/landing-spotlight-card.schema';
import {
  SPOTLIGHT_COLORS,
  SPOTLIGHT_DEFAULT_COLOR,
  SPOTLIGHT_LIMIT,
  spotlightCardBadgeSchema,
  spotlightCardButtonSchema,
  spotlightLinkSchema,
} from '~/server/schema/landing-spotlight-card.schema';
import type { ImageReferenceInput } from '~/server/schema/image.schema';
import { resolveCoverImageId } from '~/server/services/cover-image.service';
import { withheldImageIds } from '~/server/services/moderator-withheld.service';
import {
  getReportListedHiddenImageIds,
  SIGNED_OUT_REPORT_LISTED,
} from '~/server/services/report-listed-visibility';
import { bustFetchThroughCache, fetchThroughCache } from '~/server/utils/cache-helpers';
import { throwBadRequestError, throwNotFoundError } from '~/server/utils/errorHandling';
import type { SessionCaller } from '~/server/utils/moderator-endpoint';
import { CommittedRetryableError, isSessionCaller } from '~/server/utils/moderator-endpoint';
import { isPublicCoverImage, publicCoverImageSelect } from '~/server/utils/public-cover-image';
import { isPublicOnlyBrowsingLevel } from '~/shared/constants/browsingLevel.constants';
import type { LandingSpotlightSurface } from '~/shared/utils/prisma/enums';
import { Availability, ImageIngestionStatus, MediaType } from '~/shared/utils/prisma/enums';

type Db = typeof dbWrite;
type Surface = LandingSpotlightSurface;
type WriteDeps = { db?: Db };

// One entry per surface, under the `none` domain: cards are the same on every domain.
const spotlightCacheKey = (surface: Surface) =>
  `${REDIS_KEYS.CACHES.LANDING_SPOTLIGHT}:card:${surface}:none` as const;

/** The shared public-cover rule (scanned, no block, hold, ToS, POI or minor), at PG only. */
const isPublicCover = (image: Parameters<typeof isPublicCoverImage>[0]) =>
  isPublicCoverImage(image, NsfwLevel.PG) && isPublicOnlyBrowsingLevel(image.nsfwLevel);

/**
 * A surface's hero. A failed build logs and caches an empty hero for the TTL, so requests do not queue
 * on the refill lock. With the cache down, fetchThroughCache reads the cards straight from the
 * database; anything else it throws logs and serves an empty hero uncached.
 */
async function readSpotlight<T>(surface: Surface, build: () => Promise<T[]>): Promise<T[]> {
  try {
    return await fetchThroughCache(
      spotlightCacheKey(surface),
      () =>
        build().catch((e) => {
          logReadFailure(e);
          return [];
        }),
      { ttl: CacheTTL.sm }
    );
  } catch (e) {
    logReadFailure(e);
    return [];
  }
}

function logReadFailure(e: unknown) {
  logToAxiom({
    type: 'error',
    name: 'landing-spotlight-card',
    message: 'spotlight read failed; serving an empty hero',
    error: safeError(e),
  });
}

async function bustSpotlight(surface: Surface, affected: Record<string, unknown>) {
  try {
    await bustFetchThroughCache(spotlightCacheKey(surface));
  } catch (e) {
    throw new CommittedRetryableError(
      `Saved, but the landing cache was not refreshed (${(e as Error).message}); repeat the call.`,
      affected
    );
  }
}

/** Refuses an agent (any API key or token): only a person signed in may do this. */
function assertSessionCaller(caller: SessionCaller, message: string) {
  if (!isSessionCaller(caller)) throw new TRPCError({ code: 'FORBIDDEN', message });
}

/** Puts `orderedIds` first, in that order; every other card keeps its relative place after them. */
function spotlightOrder(currentIds: number[], orderedIds: number[]) {
  const known = new Set(currentIds);
  const first = [...new Set(orderedIds)].filter((id) => known.has(id));
  const placed = new Set(first);
  return [...first, ...currentIds.filter((id) => !placed.has(id))];
}

/** Routes set `csamReview` only through here, so no other flag can grant it. */
export function spotlightCsamReview(flags: { csamReports?: boolean }) {
  return { csamReview: !!flags.csamReports };
}

/** A cover or song image: the public-cover fields and the post it may sit in. */
const shownImageSelect = {
  ...publicCoverImageSelect,
  post: { select: { publishedAt: true, availability: true } },
} as const;

const cardSelect = {
  id: true,
  surface: true,
  position: true,
  title: true,
  hook: true,
  href: true,
  buttons: true,
  badges: true,
  color: true,
  enabled: true,
  createdById: true,
  updatedAt: true,
  coverImage: { select: { ...shownImageSelect, hash: true, metadata: true } },
  songImageId: true,
  songImage: { select: shownImageSelect },
} as const;

type StoredCard = Awaited<
  ReturnType<typeof dbRead.landingSpotlightCard.findMany<{ select: typeof cardSelect }>>
>[number];

/** Enabled rows read per surface: more than the hero shows, so skipped rows leave room for the next. */
const LIVE_SCAN_LIMIT = 50;

/**
 * The stored links and badges, re-validated: the hero renders them for every visitor, so a row
 * written past the service shows nothing rather than an unchecked link.
 */
const storedContentSchema = z.object({
  href: spotlightLinkSchema.nullable(),
  buttons: z.array(spotlightCardButtonSchema),
  badges: z.array(spotlightCardBadgeSchema),
  // A colour outside the list (a row written past the service) falls back rather than hiding the card.
  color: z.enum(SPOTLIGHT_COLORS).catch(SPOTLIGHT_DEFAULT_COLOR),
});

/** A stored card with which of its images a signed-out viewer may not see under the report-listed rule. */
type CheckedCard = StoredCard & { coverListed: boolean; songListed: boolean };

async function withImageListing(cards: StoredCard[], db: Db): Promise<CheckedCard[]> {
  const listed = await getReportListedHiddenImageIds(
    cards.flatMap((card) => [card.coverImage, card.songImage].flatMap((image) => image?.id ?? [])),
    SIGNED_OUT_REPORT_LISTED,
    db
  );
  return cards.map((card) => ({
    ...card,
    coverListed: !!card.coverImage && listed.has(card.coverImage.id),
    songListed: !!card.songImage && listed.has(card.songImage.id),
  }));
}

type ShownImage = NonNullable<StoredCard['songImage']>;

/** Why `image` may not show on the hero, or null. A listed image reads as any hidden one: the editor withholds it without the grant. */
function imageSkipReason(name: 'cover' | 'song', image: ShownImage, listed: boolean) {
  if (image.ingestion !== ImageIngestionStatus.Scanned) return `${name} not scanned yet`;
  // The cover rule takes only pictures and videos; a song is held to it as audio.
  const publicImage =
    name === 'song'
      ? image.type === MediaType.audio && isPublicCover({ ...image, type: MediaType.image })
      : isPublicCover(image);
  if (!publicImage || listed) return `${name} hidden or not rated PG`;
  // A cover uploaded for the card has no post; a song always has one. An image from a post shows while
  // the post is out and public.
  if (name === 'song' && !image.post) return 'song post not published';
  if (image.post && !(image.post.publishedAt && image.post.publishedAt <= new Date()))
    return `${name} post not published`;
  if (image.post?.availability === Availability.Private) return `${name} post is private`;
  return null;
}

/** Why an enabled card would not show right now, or null when it would. */
function cardSkipReason(card: CheckedCard): string | null {
  if (!card.coverImage) return 'cover removed';
  const reason =
    imageSkipReason('cover', card.coverImage, card.coverListed) ??
    (card.songImage && imageSkipReason('song', card.songImage, card.songListed));
  if (reason) return reason;
  if (!storedContentSchema.safeParse(card).success) return 'stored links or badges are invalid';
  return null;
}

type LiveCard = CheckedCard & { coverImage: NonNullable<StoredCard['coverImage']> };
const isLive = (card: CheckedCard): card is LiveCard =>
  card.enabled && cardSkipReason(card) === null;

function toItem(card: LiveCard): SpotlightCardItem {
  const cover = card.coverImage;
  const content = storedContentSchema.parse(card);
  return {
    id: card.id,
    title: card.title,
    hook: card.hook,
    ...content,
    songId: card.songImageId,
    cover: {
      id: cover.id,
      url: cover.url,
      type: cover.type,
      width: cover.width,
      height: cover.height,
      hash: cover.hash,
      metadata: cover.metadata as MixedObject | null,
    },
  };
}

const heroCards = (cards: CheckedCard[]) => cards.filter(isLive).slice(0, SPOTLIGHT_LIMIT);

const byPosition = [{ position: 'asc' }, { id: 'asc' }] as const satisfies object[];

/**
 * A surface's spotlight cards as every viewer sees them: no viewer or domain in the key, since every
 * card is PG and its site links resolve on the viewer's domain. Fails open to [].
 * `music` is the viewer's music flag: /music is still behind it, so its hero is too.
 */
export async function getSpotlightCards(
  { surface, music }: { surface: Surface; music: boolean },
  db: Db = dbRead
): Promise<SpotlightCardItem[]> {
  if (surface === 'Music' && !music) return [];
  return readSpotlight(surface, async () => {
    const cards = await db.landingSpotlightCard.findMany({
      where: { surface, enabled: true },
      orderBy: [...byPosition],
      take: LIVE_SCAN_LIMIT,
      select: cardSelect,
    });
    return heroCards(await withImageListing(cards, db)).map(toItem);
  });
}

/** Busts the surface's card cache; on failure says which card the committed write touched. */
async function bustCards(surface: Surface, ids: number[], retry: string) {
  try {
    await bustSpotlight(surface, { landingSpotlightCardIds: ids });
  } catch (e) {
    const affected = e instanceof CommittedRetryableError ? e.affected : undefined;
    throw new CommittedRetryableError(
      `Saved card ${ids.join(', ')}, but the landing cache was not refreshed; ${retry}`,
      affected
    );
  }
}
const REPEAT = 'repeat the call.';

/** A card as the moderator list and every write return it: what it renders, and whether it is live. */
export type SpotlightCardView = Awaited<ReturnType<typeof listSpotlightCards>>[number];

/** The editor's cards; `csamReview` is the caller's CSAM grant, without which a withheld cover is null. */
export async function listSpotlightCards(
  { surface, csamReview }: { surface: Surface; csamReview: boolean },
  db: Db = dbRead
) {
  const cards = await withImageListing(
    await db.landingSpotlightCard.findMany({
      where: { surface },
      orderBy: [...byPosition],
      select: cardSelect,
    }),
    db
  );
  const withheld = await withheldImageIds(
    cards.flatMap((card) => (card.coverImage ? [card.coverImage.id] : [])),
    { csamReview }
  );
  const heroPosition = new Map(heroCards(cards).map((card, index) => [card.id, index + 1]));
  return cards.map((card) => {
    const cover = card.coverImage;
    return {
      id: card.id,
      surface: card.surface,
      position: card.position,
      enabled: card.enabled,
      title: card.title,
      hook: card.hook,
      href: card.href,
      buttons: card.buttons as unknown as SpotlightCardItem['buttons'],
      badges: card.badges as unknown as SpotlightCardItem['badges'],
      color: card.color,
      songId: card.songImageId,
      cover:
        cover && !withheld.has(cover.id)
          ? { id: cover.id, url: cover.url, type: cover.type }
          : null,
      createdById: card.createdById,
      updatedAt: card.updatedAt,
      skipReason: cardSkipReason(card),
      /** 1-based place in the hero, or null when the card is not on it. */
      heroPosition: heroPosition.get(card.id) ?? null,
      live: heroPosition.has(card.id),
    };
  });
}

/** One card as `listSpotlightCards` returns it, read from the primary right after a write. */
async function viewCard(
  { id, surface, csamReview }: { id: number; surface: Surface; csamReview: boolean },
  db: Db
) {
  const card = (await listSpotlightCards({ surface, csamReview }, db)).find((c) => c.id === id);
  if (!card) throw throwNotFoundError(`Spotlight card ${id} not found.`);
  return card;
}

/**
 * "Our own uploaded cover": an existing image is accepted only when a moderator or the official
 * account uploaded it, not any user's public image.
 */
async function assertStaffUpload(db: Db, imageId: number) {
  const image = await db.image.findUnique({
    where: { id: imageId },
    select: { userId: true, user: { select: { isModerator: true } } },
  });
  if (!image) throw throwBadRequestError(`Image ${imageId} not found.`);
  if (image.userId !== constants.system.officialUserId && !image.user?.isModerator)
    throw throwBadRequestError(
      `Image ${imageId} was not uploaded by a moderator or the official account; upload the cover instead.`
    );
}

function resolveCover(
  db: Db,
  {
    cover,
    userId,
    currentCoverId,
  }: { cover: ImageReferenceInput; userId: number; currentCoverId?: number | null }
) {
  return resolveCoverImageId({
    coverImage: cover,
    userId,
    currentCoverId,
    assertOwnership: (id) => assertStaffUpload(db, id),
  });
}

type CardWriter = Pick<Db, 'image' | 'landingSpotlightCard'>;

/**
 * Sets the song a Music card's play button plays, or clears it with null. Any member's song may be
 * featured, as v1 did, but only one posted: an audio image in no post is not a published song.
 */
async function setCardSong(db: CardWriter, id: number, surface: Surface, songId: number | null) {
  if (songId !== null) {
    if (surface !== 'Music')
      throw throwBadRequestError('A song can go only on a Music card; leave songId out.');
    const song = await db.image.findUnique({
      where: { id: songId },
      select: { type: true, postId: true },
    });
    if (!song) throw throwBadRequestError(`Song ${songId} not found.`);
    if (song.type !== MediaType.audio)
      throw throwBadRequestError(`Image ${songId} is not a song; give the id of an audio image.`);
    if (song.postId === null)
      throw throwBadRequestError(`Song ${songId} is in no post; give a posted song.`);
  }
  await db.landingSpotlightCard.update({ where: { id }, data: { songImageId: songId } });
}

type WriteContext = { caller: SessionCaller; userId: number; csamReview: boolean };

/** Adds a card first in its surface's order, disabled: a person enables it from the moderator screen. */
export async function createSpotlightCard(
  { surface, cover, ...content }: CreateSpotlightCardInput,
  { userId, csamReview }: Omit<WriteContext, 'caller'>,
  { db = dbWrite }: WriteDeps = {}
) {
  const coverImageId = await resolveCover(db, { cover, userId });
  const card = await db.$transaction(async (tx) => {
    await tx.landingSpotlightCard.updateMany({
      where: { surface },
      data: { position: { increment: 1 } },
    });
    const created = await tx.landingSpotlightCard.create({
      data: {
        surface,
        position: 0,
        title: content.title,
        hook: content.hook ?? null,
        coverImageId,
        href: content.href ?? null,
        buttons: content.buttons,
        badges: content.badges,
        color: content.color,
        enabled: false,
        createdById: userId,
      },
      select: { id: true },
    });
    if (content.songId != null) await setCardSong(tx, created.id, surface, content.songId);
    return created;
  });
  await bustCards(
    surface,
    [card.id],
    `the card exists: send any update to id ${card.id} to refresh it, do not create it again.`
  );
  return viewCard({ id: card.id, surface, csamReview }, db);
}

async function findCard(db: Db, id: number) {
  // primary: a write re-reads the row it is about to change.
  const card = await db.landingSpotlightCard.findUnique({
    where: { id },
    select: { surface: true, enabled: true, coverImageId: true },
  });
  if (!card) throw throwNotFoundError(`Spotlight card ${id} not found.`);
  return card;
}

/** Any change takes the card out of the hero until a person enables it again. */
export async function updateSpotlightCard(
  { id, cover, ...changes }: UpdateSpotlightCardInput,
  { userId, csamReview }: Omit<WriteContext, 'caller'>,
  { db = dbWrite }: WriteDeps = {}
) {
  const card = await findCard(db, id);
  const coverImageId = cover
    ? await resolveCover(db, { cover, userId, currentCoverId: card.coverImageId })
    : undefined;
  await db.$transaction(async (tx) => {
    if (changes.songId !== undefined) await setCardSong(tx, id, card.surface, changes.songId);
    await tx.landingSpotlightCard.update({
      where: { id },
      data: {
        ...(changes.title !== undefined && { title: changes.title }),
        ...(changes.hook !== undefined && { hook: changes.hook }),
        ...(changes.href !== undefined && { href: changes.href }),
        ...(changes.buttons !== undefined && { buttons: changes.buttons }),
        ...(changes.badges !== undefined && { badges: changes.badges }),
        ...(changes.color !== undefined && { color: changes.color }),
        ...(coverImageId !== undefined && { coverImageId }),
        enabled: false,
      },
    });
  });
  await bustCards(card.surface, [id], REPEAT);
  return viewCard({ id, surface: card.surface, csamReview }, db);
}

export async function disableSpotlightCard(
  { id }: { id: number },
  { csamReview }: Pick<WriteContext, 'csamReview'>,
  { db = dbWrite }: WriteDeps = {}
) {
  const card = await findCard(db, id);
  await db.landingSpotlightCard.update({ where: { id }, data: { enabled: false } });
  await bustCards(card.surface, [id], REPEAT);
  return viewCard({ id, surface: card.surface, csamReview }, db);
}

/**
 * Puts a card live after checking its cover; any moderator credential may. `updatedAt` is the version
 * the caller reviewed: a card changed since is refused rather than enabled unseen.
 */
export async function enableSpotlightCard(
  { id, updatedAt }: { id: number; updatedAt: Date },
  { csamReview }: Pick<WriteContext, 'csamReview'>,
  { db = dbWrite }: WriteDeps = {}
) {
  const found = await db.landingSpotlightCard.findUnique({ where: { id }, select: cardSelect });
  if (!found) throw throwNotFoundError(`Spotlight card ${id} not found.`);
  const [stored] = await withImageListing([found], db);
  const reason = cardSkipReason(stored);
  if (reason) throw throwBadRequestError(`Spotlight card ${id} cannot go live: ${reason}.`);
  const { count } = await db.landingSpotlightCard.updateMany({
    where: { id, updatedAt },
    data: { enabled: true },
  });
  if (count === 0)
    throw new TRPCError({
      code: 'CONFLICT',
      message: `Spotlight card ${id} changed since you loaded it; reload and review it again.`,
    });
  await bustCards(stored.surface, [id], REPEAT);
  return viewCard({ id, surface: stored.surface, csamReview }, db);
}

/** A disabled card may go by any credential; an enabled one only by a session caller. */
export async function deleteSpotlightCard(
  { id }: { id: number },
  { caller }: Pick<WriteContext, 'caller'>,
  { db = dbWrite }: WriteDeps = {}
) {
  const card = await findCard(db, id);
  const sessionCaller = isSessionCaller(caller);
  if (card.enabled)
    assertSessionCaller(
      caller,
      'This card is live. Disable it first, or delete it from a signed-in moderator session.'
    );
  const { count } = await db.landingSpotlightCard.deleteMany({
    where: { id, ...(sessionCaller ? {} : { enabled: false }) },
  });
  // An agent's delete matches only a disabled card, so 0 means it went live or was deleted meanwhile.
  if (count === 0)
    throw new TRPCError({
      code: 'CONFLICT',
      message: sessionCaller
        ? `Spotlight card ${id} was already deleted.`
        : `Spotlight card ${id} went live or was deleted meanwhile; not deleted.`,
    });
  await bustCards(card.surface, [id], 'the card is deleted; no need to repeat the call.');
  return { id };
}

export async function reorderSpotlightCards(
  { surface, orderedIds }: { surface: Surface; orderedIds: number[] },
  { caller }: Pick<WriteContext, 'caller'>,
  { db = dbWrite }: WriteDeps = {}
) {
  assertSessionCaller(
    caller,
    'Ordering spotlight cards needs a signed-in moderator session; API keys and tokens are refused.'
  );
  const ids = await db.$transaction(async (tx) => {
    const cards = await tx.landingSpotlightCard.findMany({
      where: { surface },
      orderBy: [...byPosition],
      select: { id: true },
    });
    const order = spotlightOrder(
      cards.map((card) => card.id),
      orderedIds
    );
    for (const [position, id] of order.entries())
      await tx.landingSpotlightCard.update({ where: { id }, data: { position } });
    return order;
  });
  await bustCards(surface, ids, REPEAT);
  return { count: ids.length };
}
