import { Prisma } from '@prisma/client';
import { TRPCError } from '@trpc/server';
import * as z from 'zod';
import { constants } from '~/server/common/constants';
import { dbRead, dbWrite } from '~/server/db/client';
import type {
  CreateSpotlightCardInput,
  SpotlightCardItem,
  UpdateSpotlightCardInput,
} from '~/server/schema/landing-spotlight-card.schema';
import {
  spotlightCardBadgeSchema,
  spotlightCardButtonSchema,
  spotlightLinkSchema,
} from '~/server/schema/landing-spotlight-card.schema';
import { SPOTLIGHT_LIMIT } from '~/server/schema/landing-spotlight.schema';
import type { ImageReferenceInput } from '~/server/schema/image.schema';
import { resolveCoverImageId } from '~/server/services/cover-image.service';
import {
  assertSessionCaller,
  bustSpotlight,
  isPublicCover,
  readSpotlight,
} from '~/server/services/landing-spotlight.service';
import { withheldImageIds } from '~/server/services/moderator-withheld.service';
import { throwBadRequestError, throwNotFoundError } from '~/server/utils/errorHandling';
import type { SessionCaller } from '~/server/utils/moderator-endpoint';
import { CommittedRetryableError, isSessionCaller } from '~/server/utils/moderator-endpoint';
import { publicCoverImageSelect } from '~/server/utils/public-cover-image';
import type { LandingSpotlightSurface } from '~/shared/utils/prisma/enums';
import { ImageIngestionStatus } from '~/shared/utils/prisma/enums';

type Db = typeof dbWrite;
type Surface = LandingSpotlightSurface;
type WriteDeps = { db?: Db };

const cardSelect = {
  id: true,
  surface: true,
  position: true,
  title: true,
  hook: true,
  href: true,
  buttons: true,
  badges: true,
  enabled: true,
  createdById: true,
  updatedAt: true,
  coverImage: { select: { ...publicCoverImageSelect, hash: true, metadata: true } },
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
});

/** Why an enabled card would not show right now, or null when it would. */
function cardSkipReason(card: StoredCard): string | null {
  const cover = card.coverImage;
  if (!cover) return 'cover removed';
  if (cover.ingestion !== ImageIngestionStatus.Scanned) return 'cover not scanned yet';
  if (!isPublicCover(cover)) return 'cover hidden or not rated PG';
  if (!storedContentSchema.safeParse(card).success) return 'stored links or badges are invalid';
  return null;
}

function toItem(card: StoredCard): SpotlightCardItem {
  // cardSkipReason has already required the cover and a valid stored content.
  const cover = card.coverImage!;
  const content = storedContentSchema.parse(card);
  return {
    id: card.id,
    title: card.title,
    hook: card.hook,
    ...content,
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

/** The cards the hero shows, from `cards` in position order: enabled, passing `cardSkipReason`, at most its size. */
const heroCards = (cards: StoredCard[]) =>
  cards.filter((card) => card.enabled && cardSkipReason(card) === null).slice(0, SPOTLIGHT_LIMIT);

const byPosition = [{ position: 'asc' }, { id: 'asc' }] as const satisfies object[];

/**
 * A surface's spotlight cards as every viewer sees them: no viewer or domain in the key, since every
 * card is PG and its site links resolve on the viewer's domain. Fails open to [] (a missing table
 * included), which the page reads as "show v1".
 */
export function getSpotlightCards(
  { surface }: { surface: Surface },
  db: Db = dbRead
): Promise<SpotlightCardItem[]> {
  return readSpotlight(
    surface,
    undefined,
    async () => {
      const cards = await db.landingSpotlightCard.findMany({
        where: { surface, enabled: true },
        orderBy: [...byPosition],
        take: LIVE_SCAN_LIMIT,
        select: cardSelect,
      });
      return heroCards(cards).map(toItem);
    },
    'card'
  );
}

/** Prisma's "table does not exist": the migration has not been applied to this database yet. */
const isMissingTable = (e: unknown) =>
  e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2021';

/** Runs a moderator read or write, answering a clear refusal until the table is created. */
async function withCardTable<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (!isMissingTable(e)) throw e;
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message:
        'The spotlight cards table is not created yet on this database (migration 20280117120000_landing_spotlight_card).',
    });
  }
}

/** Busts the surface's card cache; on failure says which card the committed write touched. */
async function bustCards(surface: Surface, ids: number[], retry: string) {
  try {
    await bustSpotlight(surface, { landingSpotlightCardIds: ids }, 'card');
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
export function listSpotlightCards(
  { surface, csamReview }: { surface: Surface; csamReview: boolean },
  db: Db = dbRead
) {
  return withCardTable(async () => {
    const cards = await db.landingSpotlightCard.findMany({
      where: { surface },
      orderBy: [...byPosition],
      select: cardSelect,
    });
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

type WriteContext = { caller: SessionCaller; userId: number; csamReview: boolean };

/** Adds a card first in its surface's order, disabled: a person enables it from the moderator screen. */
export function createSpotlightCard(
  { surface, cover, ...content }: CreateSpotlightCardInput,
  { userId, csamReview }: Omit<WriteContext, 'caller'>,
  { db = dbWrite }: WriteDeps = {}
) {
  return withCardTable(async () => {
    const coverImageId = await resolveCover(db, { cover, userId });
    const card = await db.$transaction(async (tx) => {
      await tx.landingSpotlightCard.updateMany({
        where: { surface },
        data: { position: { increment: 1 } },
      });
      return tx.landingSpotlightCard.create({
        data: {
          surface,
          position: 0,
          title: content.title,
          hook: content.hook ?? null,
          coverImageId,
          href: content.href ?? null,
          buttons: content.buttons,
          badges: content.badges,
          enabled: false,
          createdById: userId,
        },
        select: { id: true },
      });
    });
    await bustCards(
      surface,
      [card.id],
      `the card exists: send any update to id ${card.id} to refresh it, do not create it again.`
    );
    return viewCard({ id: card.id, surface, csamReview }, db);
  });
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
export function updateSpotlightCard(
  { id, cover, ...changes }: UpdateSpotlightCardInput,
  { userId, csamReview }: Omit<WriteContext, 'caller'>,
  { db = dbWrite }: WriteDeps = {}
) {
  return withCardTable(async () => {
    const card = await findCard(db, id);
    const coverImageId = cover
      ? await resolveCover(db, { cover, userId, currentCoverId: card.coverImageId })
      : undefined;
    await db.landingSpotlightCard.update({
      where: { id },
      data: {
        ...(changes.title !== undefined && { title: changes.title }),
        ...(changes.hook !== undefined && { hook: changes.hook }),
        ...(changes.href !== undefined && { href: changes.href }),
        ...(changes.buttons !== undefined && { buttons: changes.buttons }),
        ...(changes.badges !== undefined && { badges: changes.badges }),
        ...(coverImageId !== undefined && { coverImageId }),
        enabled: false,
      },
    });
    await bustCards(card.surface, [id], REPEAT);
    return viewCard({ id, surface: card.surface, csamReview }, db);
  });
}

export function disableSpotlightCard(
  { id }: { id: number },
  { csamReview }: Pick<WriteContext, 'csamReview'>,
  { db = dbWrite }: WriteDeps = {}
) {
  return withCardTable(async () => {
    const card = await findCard(db, id);
    await db.landingSpotlightCard.update({ where: { id }, data: { enabled: false } });
    await bustCards(card.surface, [id], REPEAT);
    return viewCard({ id, surface: card.surface, csamReview }, db);
  });
}

/**
 * Puts a card live after checking its cover. `updatedAt` is the version the person reviewed: a card
 * changed since (an agent's update included) is refused rather than enabled unseen.
 */
export async function enableSpotlightCard(
  { id, updatedAt }: { id: number; updatedAt: Date },
  { caller, csamReview }: Omit<WriteContext, 'userId'>,
  { db = dbWrite }: WriteDeps = {}
) {
  assertSessionCaller(
    caller,
    'Enabling a spotlight card needs a signed-in moderator session; API keys and tokens are refused.'
  );
  return withCardTable(async () => {
    const stored = await db.landingSpotlightCard.findUnique({ where: { id }, select: cardSelect });
    if (!stored) throw throwNotFoundError(`Spotlight card ${id} not found.`);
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
  });
}

/** A disabled card may go by any credential; an enabled one only by a session caller. */
export function deleteSpotlightCard(
  { id }: { id: number },
  { caller }: Pick<WriteContext, 'caller'>,
  { db = dbWrite }: WriteDeps = {}
) {
  return withCardTable(async () => {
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
  });
}

/** Puts `orderedIds` first, in that order; every other card keeps its relative place after them. */
export async function reorderSpotlightCards(
  { surface, orderedIds }: { surface: Surface; orderedIds: number[] },
  { caller }: Pick<WriteContext, 'caller'>,
  { db = dbWrite }: WriteDeps = {}
) {
  assertSessionCaller(
    caller,
    'Ordering spotlight cards needs a signed-in moderator session; API keys and tokens are refused.'
  );
  return withCardTable(async () => {
    const ids = await db.$transaction(async (tx) => {
      const cards = await tx.landingSpotlightCard.findMany({
        where: { surface },
        orderBy: [...byPosition],
        select: { id: true },
      });
      const known = new Set(cards.map((card) => card.id));
      const first = [...new Set(orderedIds)].filter((id) => known.has(id));
      const placed = new Set(first);
      const order = [...first, ...cards.map((card) => card.id).filter((id) => !placed.has(id))];
      for (const [position, id] of order.entries())
        await tx.landingSpotlightCard.update({ where: { id }, data: { position } });
      return order;
    });
    await bustCards(surface, ids, REPEAT);
    return { count: ids.length };
  });
}
