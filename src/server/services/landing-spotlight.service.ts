import { TRPCError } from '@trpc/server';
import { CacheTTL, constants } from '~/server/common/constants';
import { NsfwLevel } from '~/server/common/enums';
import { dbRead, dbWrite } from '~/server/db/client';
import { logToAxiom, safeError } from '~/server/logging/client';
import { REDIS_KEYS } from '~/server/redis/client';
import type {
  CreateSpotlightInput,
  LandingSpotlightItem,
  SongSpotlightItem,
  UpdateSpotlightInput,
} from '~/server/schema/landing-spotlight.schema';
import { SPOTLIGHT_LIMIT } from '~/server/schema/landing-spotlight.schema';
import { isCoverCore } from '~/server/common/image-visibility';
import { getVisibleSongIds } from '~/server/services/image-visibility.service';
import { assertCoverImagesValid } from '~/server/services/model-cover.service';
import { withheldImageIds } from '~/server/services/moderator-withheld.service';
import { getSongCovers } from '~/server/services/post.service';
import { bustFetchThroughCache, fetchThroughCache } from '~/server/utils/cache-helpers';
import { throwBadRequestError, throwNotFoundError } from '~/server/utils/errorHandling';
import type { SessionCaller } from '~/server/utils/moderator-endpoint';
import { CommittedRetryableError, isSessionCaller } from '~/server/utils/moderator-endpoint';
import { isPublicCoverImage, publicCoverImageSelect } from '~/server/utils/public-cover-image';
import { getRequestBoardDomainColor } from '~/server/utils/server-domain';
import {
  getIsSafeBrowsingLevel,
  isPublicOnlyBrowsingLevel,
} from '~/shared/constants/browsingLevel.constants';
import type { LandingSpotlightSurface } from '~/shared/utils/prisma/enums';
import {
  ArticleIngestionStatus,
  ArticleStatus,
  Availability,
  EntityType,
  MediaType,
  ModelStatus,
} from '~/shared/utils/prisma/enums';
import type { ColorDomain } from '~/shared/constants/domain.constants';
import { colorDomainNames } from '~/shared/constants/domain.constants';

type Db = typeof dbWrite;
type Surface = LandingSpotlightSurface;

/** What each surface's rows feature: a model on Models, a song (an audio image) on Music. */
const SURFACE_ENTITY: Record<Surface, EntityType> = {
  Models: EntityType.Model,
  Music: EntityType.Image,
};
const MODEL_ONLY_FIELDS = ['modelVersionId', 'coverImageId', 'articleId', 'isLaunch'] as const;

// Every domain a reader can be keyed under, and `none` for an unknown host, as the Hot key spells it.
const SPOTLIGHT_DOMAINS = [...colorDomainNames, 'none'] as const;

const spotlightCacheKey = (surface: Surface, domain: ColorDomain | 'none') =>
  `${REDIS_KEYS.CACHES.LANDING_SPOTLIGHT}:${surface}:${domain}` as const;

const rowSelect = {
  id: true,
  surface: true,
  position: true,
  title: true,
  hook: true,
  isLaunch: true,
  enabled: true,
  createdById: true,
  updatedAt: true,
  entityType: true,
  entityId: true,
  modelVersion: { select: { id: true, modelId: true, status: true, availability: true } },
  article: {
    select: {
      id: true,
      title: true,
      status: true,
      tosViolation: true,
      availability: true,
      unlisted: true,
      nsfwLevel: true,
      ingestion: true,
    },
  },
  coverImage: {
    select: { ...publicCoverImageSelect, hash: true, post: { select: { publishedAt: true } } },
  },
} as const;

const modelSelect = {
  id: true,
  name: true,
  type: true,
  status: true,
  deletedAt: true,
  userId: true,
  poi: true,
  minor: true,
  tosViolation: true,
  nsfw: true,
  unlisted: true,
  availability: true,
  modelVersions: {
    where: { status: ModelStatus.Published, availability: { not: Availability.Private } },
    orderBy: { index: 'asc' },
    take: 1,
    select: { id: true },
  },
} as const;

const songSelect = {
  id: true,
  type: true,
  nsfwLevel: true,
  ingestion: true,
  blockedFor: true,
  needsReview: true,
  tosViolation: true,
  acceptableMinor: true,
  minor: true,
} as const;

type StoredRow = Awaited<
  ReturnType<typeof dbRead.landingSpotlight.findMany<{ select: typeof rowSelect }>>
>[number];
type SpotlightModel = Awaited<
  ReturnType<typeof dbRead.model.findMany<{ select: typeof modelSelect }>>
>[number];
type SpotlightSong = Awaited<
  ReturnType<typeof dbRead.image.findMany<{ select: typeof songSelect }>>
>[number] & {
  /** A signed-out viewer with `music` on may open it. */
  visible: boolean;
};
/** A row with its featured entity loaded; null when the entity is gone or of another type. */
type SpotlightRow = StoredRow & { model: SpotlightModel | null; song: SpotlightSong | null };

const SIGNED_OUT_MUSIC_VIEWER = { features: { music: true }, ownerView: false };

/** The songs among `ids`, each with whether a signed-out viewer with `music` on may open it. */
async function readSongs(db: Db, ids: number[]): Promise<Map<number, SpotlightSong>> {
  if (!ids.length) return new Map();
  const [images, visible] = await Promise.all([
    db.image.findMany({ where: { id: { in: ids } }, select: songSelect }),
    getVisibleSongIds({ ids, viewer: SIGNED_OUT_MUSIC_VIEWER }),
  ]);
  return new Map(
    images.map((image) => [image.id, { ...image, visible: !!visible?.has(image.id) }])
  );
}

const idsOf = (rows: StoredRow[], entityType: EntityType) =>
  rows.filter((r) => r.entityType === entityType).map((r) => r.entityId);

/** entityId has no foreign key, so the entities are read in one query per type. */
async function withEntities(db: Db, rows: StoredRow[]): Promise<SpotlightRow[]> {
  const modelIds = idsOf(rows, EntityType.Model);
  const [models, songs] = await Promise.all([
    modelIds.length
      ? db.model.findMany({ where: { id: { in: modelIds } }, select: modelSelect })
      : [],
    readSongs(db, idsOf(rows, EntityType.Image)),
  ]);
  const byId = new Map(models.map((m) => [m.id, m]));
  return rows.map((row) => ({
    ...row,
    model: row.entityType === EntityType.Model ? byId.get(row.entityId) ?? null : null,
    song: row.entityType === EntityType.Image ? songs.get(row.entityId) ?? null : null,
  }));
}

type Visibility = { availability: Availability };
const isPublicModel = (m: Visibility & { nsfw: boolean; unlisted: boolean }) =>
  m.availability !== Availability.Private && !m.unlisted && !m.nsfw;
const isPublicVersion = (v: Visibility & { status: ModelStatus }) =>
  v.status === ModelStatus.Published && v.availability !== Availability.Private;
const isPublicArticle = (
  a: Visibility & {
    status: ArticleStatus;
    ingestion: ArticleIngestionStatus;
    tosViolation: boolean;
    unlisted: boolean;
    nsfwLevel: number;
  }
) =>
  a.status === ArticleStatus.Published &&
  // Scanned and rated SFW: an edit re-queues the scan, and its title shows only once it passes.
  a.ingestion === ArticleIngestionStatus.Scanned &&
  getIsSafeBrowsingLevel(a.nsfwLevel) &&
  !a.tosViolation &&
  a.availability !== Availability.Private &&
  !a.unlisted;
/** The shared public-cover rule (scanned, no block, hold, ToS, POI or minor), at PG only. */
const isPublicCover = (image: Parameters<typeof isPublicCoverImage>[0]) =>
  isPublicCoverImage(image, NsfwLevel.PG) && isPublicOnlyBrowsingLevel(image.nsfwLevel);

/** Why a song may not be featured, or null when it may: the one rule for writes and reads. */
function songSkipReason(song: SpotlightSong | null): string | null {
  if (!song) return 'song not found';
  if (song.type !== MediaType.audio) return 'not a song';
  if (!song.visible) return 'song not visible to signed-out viewers';
  if (!isCoverCore(song, 'strict')) return 'song is restricted';
  if (!isPublicOnlyBrowsingLevel(song.nsfwLevel)) return 'song not rated PG';
  return null;
}

/** Why a row would not show in the hero right now, or null. Stricter than the write checks, so a row that passed on write can still be skipped. */
export function spotlightSkipReason(row: SpotlightRow, now = new Date()): string | null {
  const { model, modelVersion, article, coverImage } = row;
  if (row.entityType !== SURFACE_ENTITY[row.surface])
    return `${row.entityType} is not supported yet`;
  if (row.surface === 'Music') return songSkipReason(row.song);
  if (!model) return 'model not found';
  if (model.status !== ModelStatus.Published || model.deletedAt) return 'model not published';
  if (model.userId !== constants.system.officialUserId)
    return 'model not owned by the official account';
  if (model.poi || model.minor || model.tosViolation) return 'model is restricted';
  if (!isPublicModel(model)) return 'model not public';
  if (modelVersion && !isPublicVersion(modelVersion)) return 'version not published';
  if (article && !isPublicArticle(article)) return 'article not published';
  if (!coverImage) return 'cover removed';
  if (!isPublicCover(coverImage)) return 'cover hidden or not rated PG';
  const publishedAt = coverImage.post?.publishedAt;
  if (!publishedAt || publishedAt > now) return 'cover post not published';
  return null;
}

function toItem(row: SpotlightRow): LandingSpotlightItem {
  // spotlightSkipReason has already required the model and the cover.
  const model = row.model!;
  const cover = row.coverImage!;
  return {
    id: row.id,
    title: row.title,
    hook: row.hook,
    isLaunch: row.isLaunch,
    model: { id: model.id, name: model.name, type: model.type },
    modelVersionId: row.modelVersion?.id ?? model.modelVersions[0]?.id ?? null,
    article: row.article ? { id: row.article.id, title: row.article.title } : null,
    cover: {
      id: cover.id,
      url: cover.url,
      type: cover.type,
      nsfwLevel: cover.nsfwLevel,
      width: cover.width,
      height: cover.height,
      hash: cover.hash,
    },
  };
}

function toSongItem(row: SpotlightRow): SongSpotlightItem {
  return { id: row.id, title: row.title, hook: row.hook, songId: row.entityId };
}

/** The rows the hero shows, from `rows` in position order: enabled, passing `spotlightSkipReason`, at most its size. */
const heroRows = (rows: SpotlightRow[]) =>
  rows.filter((row) => row.enabled && spotlightSkipReason(row) === null).slice(0, SPOTLIGHT_LIMIT);

async function liveRows(surface: Surface, db: Db) {
  const rows = await db.landingSpotlight.findMany({
    where: { surface, enabled: true },
    orderBy: [{ position: 'asc' }, { id: 'asc' }],
    select: rowSelect,
  });
  return heroRows(await withEntities(db, rows));
}

function logReadFailure(e: unknown) {
  logToAxiom({
    type: 'error',
    name: 'landing-spotlight',
    message: 'spotlight read failed; serving an empty hero',
    error: safeError(e),
  });
}

/**
 * A surface's hero as every viewer at this domain sees it: no viewer or browsing level in the key,
 * since every tile is PG. Fails open: a failed read (a missing table included) logs and caches an
 * empty hero for the TTL, so requests neither fail nor queue on the refill lock.
 */
async function readSpotlight<T>(
  surface: Surface,
  domain: ColorDomain | undefined,
  build: () => Promise<T[]>
): Promise<T[]> {
  try {
    return await fetchThroughCache(
      spotlightCacheKey(surface, domain ?? 'none'),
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

/** The /models hero. */
export function getLandingSpotlight(
  { domain }: { domain?: ColorDomain },
  db: Db = dbRead
): Promise<LandingSpotlightItem[]> {
  return readSpotlight('Models', domain, async () => (await liveRows('Models', db)).map(toItem));
}

/**
 * The /music hero's songs, or [] without reading anything when `music` is off. The client reads
 * the songs through the image feed, which applies the viewer's own visibility and hidden preferences.
 */
export async function getSpotlightSongs(
  ctx: { features: { music?: boolean }; req: { headers: { host?: string } } },
  db: Db = dbRead
): Promise<SongSpotlightItem[]> {
  if (!ctx.features.music) return [];
  return readSpotlight('Music', getRequestBoardDomainColor(ctx.req), async () =>
    (await liveRows('Music', db)).map(toSongItem)
  );
}

/** Busts every domain's entry for `surface`; a write calls it after it commits. */
async function bustSpotlight(surface: Surface, affected: Record<string, unknown>) {
  try {
    await Promise.all(
      SPOTLIGHT_DOMAINS.map((domain) => bustFetchThroughCache(spotlightCacheKey(surface, domain)))
    );
  } catch (e) {
    throw new CommittedRetryableError(
      `Saved, but the landing cache was not refreshed (${(e as Error).message}); repeat the call.`,
      affected
    );
  }
}

// A stored row's entityType may be any EntityType, not only what the input schema accepts today.
type SpotlightContent = {
  surface: Surface;
  entityType: EntityType;
  entityId: number;
  modelVersionId?: number | null;
  articleId?: number | null;
  coverImageId?: number | null;
};
/** The official account's own published image on this model, or one in its .com showcase; PG. */
async function assertCover({ modelId, coverImageId }: { modelId: number; coverImageId: number }) {
  await assertCoverImagesValid({
    modelId,
    ownerId: constants.system.officialUserId,
    sfwCoverImageId: coverImageId,
  });
  const image = await dbRead.image.findUnique({
    where: { id: coverImageId },
    select: rowSelect.coverImage.select,
  });
  if (!image || !isPublicCover(image))
    throw throwBadRequestError('The cover must be a visible image rated PG.');
}

async function assertSong(db: Db, songId: number) {
  const songs = await readSongs(db, [songId]);
  const reason = songSkipReason(songs.get(songId) ?? null);
  if (reason) throw throwBadRequestError(`Song ${songId} cannot be featured: ${reason}.`);
}

async function assertSpotlightContent(
  db: Db,
  { surface, entityType, entityId, modelVersionId, articleId, coverImageId }: SpotlightContent
) {
  const expected = SURFACE_ENTITY[surface];
  if (entityType !== expected)
    throw throwBadRequestError(
      `A ${surface} row features a${
        expected === EntityType.Image ? 'n' : ''
      } ${expected}, not ${entityType}.`
    );
  if (surface === 'Music') return assertSong(db, entityId);
  if (!coverImageId) throw throwBadRequestError('The row has no cover; set coverImageId.');
  const modelId = entityId;
  const model = await db.model.findUnique({
    where: { id: modelId },
    select: {
      status: true,
      deletedAt: true,
      userId: true,
      nsfw: true,
      unlisted: true,
      availability: true,
    },
  });
  if (!model || model.status !== ModelStatus.Published || model.deletedAt)
    throw throwBadRequestError(`Model ${modelId} is not a published model.`);
  if (model.userId !== constants.system.officialUserId)
    throw throwBadRequestError(
      `Model ${modelId} is not owned by the Civitai official account; only official models can be featured.`
    );
  if (!isPublicModel(model))
    throw throwBadRequestError(`Model ${modelId} is private, unlisted or marked mature.`);
  if (modelVersionId) {
    const version = await db.modelVersion.findUnique({
      where: { id: modelVersionId },
      select: { modelId: true, status: true, availability: true },
    });
    if (!version || version.modelId !== modelId || !isPublicVersion(version))
      throw throwBadRequestError(
        `Version ${modelVersionId} is not a published version of model ${modelId}.`
      );
  }
  if (articleId) {
    const article = await db.article.findUnique({
      where: { id: articleId },
      select: rowSelect.article.select,
    });
    if (!article || !isPublicArticle(article))
      throw throwBadRequestError(`Article ${articleId} is not a public, published SFW article.`);
  }
  await assertCover({ modelId, coverImageId });
}

type WriteDeps = { db?: Db };

type Thumbnail = { id: number; url: string; type: MediaType };
const thumbnailSelect = { id: true, url: true, type: true } as const;

/** The songs' own covers, keyed by song id. */
async function songCovers(db: Db, songIds: number[]): Promise<Map<number, Thumbnail>> {
  if (!songIds.length) return new Map();
  const songs = await db.image.findMany({
    where: { id: { in: songIds } },
    select: { id: true, type: true, track: { select: { coverImageId: true } } },
  });
  return getSongCovers(songs, db, thumbnailSelect);
}

/** The editor's rows; `csamReview` is the caller's CSAM grant, without which a withheld cover is null. */
export async function listSpotlights(
  { surface, csamReview }: { surface: Surface; csamReview: boolean },
  db: Db = dbRead
) {
  const stored = await db.landingSpotlight.findMany({
    where: { surface },
    orderBy: [{ position: 'asc' }, { id: 'asc' }],
    select: rowSelect,
  });
  const [rows, covers] = await Promise.all([
    withEntities(db, stored),
    songCovers(db, idsOf(stored, EntityType.Image)),
  ]);
  const thumbnails = new Map(rows.map((row) => [row.id, thumbnailOf(row, covers)]));
  const withheld = await withheldImageIds(
    [...thumbnails.values()].flatMap((thumbnail) => (thumbnail ? [thumbnail.id] : [])),
    { csamReview }
  );
  const heroPosition = new Map(heroRows(rows).map((row, index) => [row.id, index + 1]));
  return rows.map((row) => {
    const thumbnail = thumbnails.get(row.id) ?? null;
    return {
      id: row.id,
      position: row.position,
      enabled: row.enabled,
      title: row.title,
      hook: row.hook,
      isLaunch: row.isLaunch,
      entityType: row.entityType,
      entityId: row.entityId,
      modelVersionId: row.modelVersion?.id ?? null,
      articleId: row.article?.id ?? null,
      coverImageId: row.coverImage?.id ?? null,
      createdById: row.createdById,
      updatedAt: row.updatedAt,
      skipReason: spotlightSkipReason(row),
      /** 1-based place in the hero, or null when the row is not on it. */
      heroPosition: heroPosition.get(row.id) ?? null,
      thumbnail: thumbnail && !withheld.has(thumbnail.id) ? thumbnail : null,
    };
  });
}

function thumbnailOf(row: SpotlightRow, songCovers: Map<number, Thumbnail>): Thumbnail | null {
  if (row.entityType === EntityType.Image) return songCovers.get(row.entityId) ?? null;
  const cover = row.coverImage;
  return cover ? { id: cover.id, url: cover.url, type: cover.type } : null;
}

/** Adds a row at the front, disabled: a person enables it from the moderator screen. */
export async function createSpotlight(
  input: CreateSpotlightInput & { createdById: number },
  { db = dbWrite }: WriteDeps = {}
) {
  const { surface } = input;
  // A Music row has none of the model-only fields.
  const content =
    input.surface === 'Models'
      ? input
      : { ...input, modelVersionId: null, articleId: null, coverImageId: null, isLaunch: false };
  await assertSpotlightContent(db, content);
  const row = await db.$transaction(async (tx) => {
    await tx.landingSpotlight.updateMany({
      where: { surface },
      data: { position: { increment: 1 } },
    });
    return tx.landingSpotlight.create({
      data: {
        surface,
        position: 0,
        title: content.title,
        hook: content.hook ?? null,
        entityType: content.entityType,
        entityId: content.entityId,
        modelVersionId: content.modelVersionId ?? null,
        articleId: content.articleId ?? null,
        coverImageId: content.coverImageId,
        isLaunch: content.isLaunch ?? false,
        enabled: false,
        createdById: content.createdById,
      },
      select: { id: true },
    });
  });
  await bustSpotlight(surface, { landingSpotlightIds: [row.id] });
  return row;
}

async function findRow(db: Db, id: number) {
  // primary: a write re-reads the row it is about to change.
  const row = await db.landingSpotlight.findUnique({
    where: { id },
    select: {
      surface: true,
      enabled: true,
      entityType: true,
      entityId: true,
      modelVersionId: true,
      articleId: true,
      coverImageId: true,
    },
  });
  if (!row) throw throwNotFoundError(`Spotlight ${id} not found.`);
  return row;
}

/** Any content change takes the row out of the hero until a person enables it again. */
export async function updateSpotlight(
  { id, ...changes }: UpdateSpotlightInput,
  { db = dbWrite }: WriteDeps = {}
) {
  const row = await findRow(db, id);
  if (row.surface !== 'Models') {
    const refused = MODEL_ONLY_FIELDS.filter((field) => changes[field] !== undefined);
    if (refused.length)
      throw throwBadRequestError(
        `A ${row.surface} row has no ${refused.join(', ')}: those fields are for Models rows only.`
      );
  }
  const content = {
    entityId: changes.entityId ?? row.entityId,
    modelVersionId:
      changes.modelVersionId !== undefined ? changes.modelVersionId : row.modelVersionId,
    articleId: changes.articleId !== undefined ? changes.articleId : row.articleId,
    coverImageId: changes.coverImageId ?? row.coverImageId,
  };
  await assertSpotlightContent(db, { ...row, ...content });
  await db.landingSpotlight.update({
    where: { id },
    data: {
      ...(changes.title !== undefined && { title: changes.title }),
      ...(changes.hook !== undefined && { hook: changes.hook }),
      ...(changes.isLaunch !== undefined && { isLaunch: changes.isLaunch }),
      ...content,
      enabled: false,
    },
  });
  await bustSpotlight(row.surface, { landingSpotlightIds: [id] });
  return { id };
}

export async function disableSpotlight({ id }: { id: number }, { db = dbWrite }: WriteDeps = {}) {
  const row = await findRow(db, id);
  await db.landingSpotlight.update({ where: { id }, data: { enabled: false } });
  await bustSpotlight(row.surface, { landingSpotlightIds: [id] });
  return { id };
}

/** Refuses an agent (any API key or token): only a person signed in may change the live hero. */
function assertSessionCaller(caller: SessionCaller, message: string) {
  if (!isSessionCaller(caller)) throw new TRPCError({ code: 'FORBIDDEN', message });
}

/**
 * Re-runs the write checks, then puts the row live. `updatedAt` is the version the person reviewed:
 * a row changed since (an agent's update included) is refused rather than enabled unseen.
 */
export async function enableSpotlight(
  { id, updatedAt, caller }: { id: number; updatedAt: Date; caller: SessionCaller },
  { db = dbWrite }: WriteDeps = {}
) {
  assertSessionCaller(
    caller,
    'Enabling a spotlight row needs a signed-in moderator session; API keys and tokens are refused.'
  );
  const row = await findRow(db, id);
  await assertSpotlightContent(db, row);
  const { count } = await db.landingSpotlight.updateMany({
    where: { id, updatedAt },
    data: { enabled: true },
  });
  if (count === 0)
    throw new TRPCError({
      code: 'CONFLICT',
      message: `Spotlight ${id} changed since you loaded it; reload and review it again.`,
    });
  await bustSpotlight(row.surface, { landingSpotlightIds: [id] });
  return { id };
}

/** A disabled row may go by any credential; an enabled one only by a session caller. */
export async function deleteSpotlight(
  { id, caller }: { id: number; caller: SessionCaller },
  { db = dbWrite }: WriteDeps = {}
) {
  const row = await findRow(db, id);
  const sessionCaller = isSessionCaller(caller);
  if (row.enabled)
    assertSessionCaller(
      caller,
      'This row is live. Disable it first, or delete it from a signed-in moderator session.'
    );
  const { count } = await db.landingSpotlight.deleteMany({
    where: { id, ...(sessionCaller ? {} : { enabled: false }) },
  });
  // An agent's delete matches only a disabled row, so 0 means it went live or was deleted meanwhile.
  if (count === 0)
    throw new TRPCError({
      code: 'CONFLICT',
      message: sessionCaller
        ? `Spotlight ${id} was already deleted.`
        : `Spotlight ${id} went live or was deleted meanwhile; not deleted.`,
    });
  await bustSpotlight(row.surface, { landingSpotlightIds: [id] });
  return { id };
}

/** Puts `orderedIds` first, in that order; every other row keeps its relative place after them. */
export async function reorderSpotlights(
  {
    surface,
    orderedIds,
    caller,
  }: { surface: Surface; orderedIds: number[]; caller: SessionCaller },
  { db = dbWrite }: WriteDeps = {}
) {
  assertSessionCaller(
    caller,
    'Ordering the spotlight needs a signed-in moderator session; API keys and tokens are refused.'
  );
  const ids = await db.$transaction(async (tx) => {
    const rows = await tx.landingSpotlight.findMany({
      where: { surface },
      orderBy: [{ position: 'asc' }, { id: 'asc' }],
      select: { id: true },
    });
    const known = new Set(rows.map((row) => row.id));
    const first = [...new Set(orderedIds)].filter((id) => known.has(id));
    const placed = new Set(first);
    const order = [...first, ...rows.map((row) => row.id).filter((id) => !placed.has(id))];
    for (const [position, id] of order.entries())
      await tx.landingSpotlight.update({ where: { id }, data: { position } });
    return order;
  });
  await bustSpotlight(surface, { landingSpotlightIds: ids });
  return { count: ids.length };
}
