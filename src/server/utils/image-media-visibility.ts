import { Prisma } from '@prisma/client';
import { NsfwLevel } from '~/server/common/enums';
import { blockLeavesMedia, ownerMediaAllowed } from '~/server/common/image-block-marker';
import type { Context } from '~/server/createContext';
import { dbRead } from '~/server/db/client';
import type { ImageMetadata, VideoMetadata } from '~/server/schema/media.schema';
import {
  requestDomainBrowsingLevelCap,
  requestVerifiedCrawler,
} from '~/server/utils/browsing-level';
import { storedSourceImageIds } from '~/server/utils/source-image-ids';
import { imageForViewer } from '~/shared/utils/image-blocked';
import {
  assertImageVisibleToViewer,
  canSeeSongs,
  imageVisibilityConditions,
} from '~/server/services/image-visibility.service';
import { ownerOrModeratorViewer } from '~/server/auth/full-user-credential';
import { isRatingWithinCap } from '~/shared/utils/rating-cap';
import { throwNotFoundError } from '~/server/utils/errorHandling';
import {
  credentialViews,
  isSessionOrFullUserKey,
} from '~/server/services/oauth/enforce-token-scope';

type MediaFields = {
  url: string;
  nsfwLevel: number;
  metadata: ImageMetadata | VideoMetadata | null;
  user: { id: number };
};

/**
 * The request's credential, read by `isSessionOrFullUserKey`; a browser session carries none. Every
 * key is required, so a viewer built without it is a type error rather than read as a session.
 */
type Credential = Pick<Context, 'apiKeyId' | 'apiKeyType' | 'subject' | 'tokenScope'>;

export type MediaCredentialViewer = Pick<Context, 'user' | 'features' | 'req'> & Credential;

/** A moderator on a session or a full-access key: the one viewer a block leaves the media to. */
export const actsAsModerator = (ctx: Pick<Context, 'user'> & Credential) =>
  credentialViews(ctx).asModerator;

/** The viewer as a visibility or block-list check takes it: the moderator view from the credential. */
export const credentialViewer = (ctx: Pick<Context, 'user'> & Credential) =>
  ctx.user && { id: ctx.user.id, isModerator: actsAsModerator(ctx) };

/**
 * Whether a single-image response may carry the media: the request's domain cap on the image's own
 * rating, always allowed for the owner and moderators on a session or a full-access key
 * (`viewerCanSeeImageMedia` adds collection managers). Not identical to `Gated`: it ignores a
 * contest's forced level and withholds mixed ratings.
 */
export function canViewImageMedia(
  ctx: MediaCredentialViewer,
  image: Pick<MediaFields, 'nsfwLevel' | 'user'>
) {
  if (
    ctx.user &&
    isSessionOrFullUserKey(ctx) &&
    (ctx.user.isModerator || ctx.user.id === image.user.id)
  )
    return true;
  const cap = requestDomainBrowsingLevelCap(ctx);
  return cap === undefined || isRatingWithinCap(image.nsfwLevel, cap);
}

/** Signed-out answers are edge-cached by URL alone; use this for one that must not be served to others. */
export function keepAnswerOutOfEdgeCache(ctx: Partial<Pick<Context, 'cache'>>) {
  if (!ctx.cache) return;
  ctx.cache.edgeTTL = 0;
  ctx.cache.browserTTL = 0;
  ctx.cache.staleWhileRevalidate = 0;
}

export function keepCrawlerAnswerOutOfEdgeCache(
  ctx: Pick<Context, 'user' | 'req'> & Partial<Pick<Context, 'cache'>>
) {
  if (!ctx.user && requestVerifiedCrawler(ctx.req) !== null) keepAnswerOutOfEdgeCache(ctx);
}

/** The image with `url` null and external video ids dropped; blur hash, size and rating stay. */
export function withoutMedia<T extends { url: string | null; metadata?: unknown }>(
  image: T
): Omit<T, 'url'> & { url: null } {
  if (!image.metadata || typeof image.metadata !== 'object') return { ...image, url: null };
  const { youtubeVideoId, vimeoVideoId, ...metadata } = image.metadata as VideoMetadata;
  return { ...image, url: null, metadata: metadata as T['metadata'] };
}

/**
 * The owner's view of their image when its block refuses them the media (`ownerMediaAllowed`):
 * the row as `imageForViewer` gives it to a non-moderator, with no media, blur hash or media
 * references in its generation meta.
 */
export function ownerBlockedNotice<
  T extends {
    url: string | null;
    hash?: string | null;
    metadata?: unknown;
    meta?: unknown;
    blockedFor?: string | null;
  }
>(image: T): Omit<T, 'url' | 'hash'> & { url: null; hash: null } {
  const meta = (
    image.meta && typeof image.meta === 'object' ? withoutMediaReferences(image.meta) : image.meta
  ) as T['meta'];
  return {
    ...withoutMedia(imageForViewer(image, false)),
    hash: null,
    meta,
  } as Omit<T, 'url' | 'hash'> & { url: null; hash: null };
}

/**
 * Whether the user holds MANAGE on the collection the image's post was submitted to. Only the
 * post's author (or a moderator) chooses that collection, so the post must also belong to the
 * image's owner. Membership of a collection does not count: anyone can create one, of any mode,
 * and add any image to it.
 */
export async function managesPostCollection({
  postId,
  imageOwnerId,
  userId,
}: {
  postId: number;
  imageOwnerId: number;
  userId: number;
}) {
  const rows = await dbRead.$queryRaw<{ managed: boolean }[]>(Prisma.sql`
    SELECT EXISTS (
      SELECT 1 FROM "Post" p
      JOIN "CollectionContributor" cc ON cc."collectionId" = p."collectionId"
      WHERE p.id = ${postId}
        AND p."userId" = ${imageOwnerId}
        AND cc."userId" = ${userId}
        AND cc."permissions" && ARRAY['MANAGE']::"CollectionContributorPermission"[]
    ) AS managed
  `);
  return rows[0]?.managed ?? false;
}

export type MediaViewer = Pick<Context, 'user' | 'features' | 'req'> &
  Partial<Pick<Context, 'cache'>> &
  Credential;

/**
 * `canViewImageMedia` with the post-collection manager exemption `getImageHandler` grants, for an
 * image fetched by id. The collection lookup only runs when it could change the answer. It does not
 * read what the CSAM review withholds from moderators: a caller's row must come through
 * `imageVisibilityConditions`, which does (pinned in `image-media-gate-callers.test.ts`).
 */
export async function viewerCanSeeImageMedia(
  ctx: MediaViewer,
  image: {
    nsfwLevel: number;
    userId: number;
    postId: number | null;
    ingestion: string;
    blockedFor: string | null;
    ownerCsamMarked?: boolean | null;
  },
  /** `ownerMediaAllowed`'s, and only for the image's owner. */
  { reviewedBlocks = false }: { reviewedBlocks?: boolean } = {}
) {
  // A block refuses the media to everyone but a moderator and its owner where `ownerMediaAllowed`
  // says so (an exempt block, or with `reviewedBlocks` a reviewed one).
  const owner = !!ctx.user && ctx.user.id === image.userId;
  if (
    !actsAsModerator(ctx) &&
    !ownerMediaAllowed(image, { reviewedBlocks: reviewedBlocks && owner })
  )
    return false;
  const media = { nsfwLevel: image.nsfwLevel, user: { id: image.userId } };
  const canSee =
    canViewImageMedia(ctx, media) ||
    (!!ctx.user &&
      isSessionOrFullUserKey(ctx) &&
      !!image.postId &&
      (await managesPostCollection({
        postId: image.postId,
        imageOwnerId: image.userId,
        userId: ctx.user.id,
      })));
  if (canSee) keepCrawlerAnswerOutOfEdgeCache(ctx);
  return canSee;
}

/**
 * NOT_FOUND unless the viewer may open the image and see its media: the image page's rule
 * (published, scanned, not blocked, not hidden from them) plus the domain's rating cap. For any
 * action that puts something on someone else's image (a sticker, an auto-track, a remix gallery
 * submission), called before anything else so a hidden image answers as a missing one.
 */
export async function assertImageMediaVisible(
  ctx: MediaViewer,
  imageId: number,
  { assertVisible = assertImageVisibleToViewer, canSeeMedia = viewerCanSeeImageMedia } = {}
) {
  const visible = await assertVisible({
    id: imageId,
    userId: ownerOrModeratorViewer(ctx)?.id,
    isModerator: actsAsModerator(ctx),
    music: canSeeSongs(ctx.user ?? undefined),
  });
  if (!(await canSeeMedia(ctx, visible))) throw throwNotFoundError();
}

/**
 * `assertImageMediaVisible` over several images, in two halves: select this column and
 * `imageMediaVisibleFields` over `"Image" i LEFT JOIN "Post" p`, then pass the rows to
 * `mediaVisibleImageIds`.
 */
export const imageMediaVisibleColumn = (ctx: MediaViewer) =>
  Prisma.sql`(${Prisma.join(
    imageVisibilityConditions({
      userId: ownerOrModeratorViewer(ctx)?.id,
      isModerator: actsAsModerator(ctx),
      music: canSeeSongs(ctx.user ?? undefined),
      ownerKeepsBlockedRow: true,
    }),
    ' AND '
  )}) IS TRUE`;

export const imageMediaVisibleFields = Prisma.sql`i."userId", i."nsfwLevel", i."postId",
  i.ingestion::text AS ingestion, i."blockedFor"`;

type MediaVisibleRow = Parameters<typeof viewerCanSeeImageMedia>[1] & {
  id: number;
  /** `imageMediaVisibleColumn`. */
  visible: boolean;
};

/** The ids among `rows` that `assertImageMediaVisible` would admit. */
export async function mediaVisibleImageIds(ctx: MediaViewer, rows: MediaVisibleRow[]) {
  const viewerId = ownerOrModeratorViewer(ctx)?.id;
  const open = rows.filter((row) => row.visible);
  let blockedBy = new Set<number>();
  if (viewerId && !actsAsModerator(ctx) && open.length) {
    // As `assertImageVisibleToViewer` imports it: the cycle guards count dynamic imports.
    const { amIBlockedByUser } = await import('~/server/services/user.service');
    const owners = [...new Set(open.map((row) => row.userId))];
    const blocked = await Promise.all(
      owners.map((targetUserId) => amIBlockedByUser({ userId: viewerId, targetUserId }))
    );
    blockedBy = new Set(owners.filter((_, index) => blocked[index]));
  }
  const unblocked = open.filter((row) => !blockedBy.has(row.userId));
  const canSee = await Promise.all(unblocked.map((row) => viewerCanSeeImageMedia(ctx, row)));
  return new Set(unblocked.filter((_, index) => canSee[index]).map((row) => row.id));
}

/**
 * Whether the viewer may see the media an image was generated from, judged by each recorded
 * source on its own (`meta.extra.sourceImageIds`): an edit can be rated below its source. A
 * source the viewer could not open (`image.get`'s rules), that is gone, or that is rated Blocked
 * counts as unseen except by its owner and moderators. The image's owner made it from those
 * sources and is not asked their visibility again, but a block on one still refuses its media,
 * owner included. Sources the meta does not record (uploads) can only be judged by the image's own
 * rating.
 */
export async function viewerCanSeeSourceMedia(
  ctx: MediaViewer,
  image: { id: number; userId: number },
  meta: unknown
) {
  if (actsAsModerator(ctx)) return true;
  const fullViewer = isSessionOrFullUserKey(ctx) ? ctx.user : undefined;
  const sourceIds = [...new Set(storedSourceImageIds(meta) ?? [])].filter((id) => id !== image.id);
  if (!sourceIds.length) return true;
  if (fullViewer && fullViewer.id === image.userId) {
    const owned = await dbRead.$queryRaw<
      { nsfwLevel: number; userId: number; ingestion: string; blockedFor: string | null }[]
    >(Prisma.sql`
      SELECT i."nsfwLevel", i."userId", i.ingestion::text AS ingestion, i."blockedFor"
      FROM "Image" i WHERE i.id IN (${Prisma.join(sourceIds)})
    `);
    return owned.every((source) => blockLeavesMedia(source, fullViewer.id));
  }
  const sources = await dbRead.$queryRaw<
    { nsfwLevel: number; userId: number; ingestion: string; blockedFor: string | null }[]
  >(Prisma.sql`
    SELECT i."nsfwLevel", i."userId", i.ingestion::text AS ingestion, i."blockedFor"
    FROM "Image" i
    LEFT JOIN "Post" p ON p.id = i."postId"
    WHERE ${Prisma.join(
      [
        Prisma.sql`i.id IN (${Prisma.join(sourceIds)})`,
        ...imageVisibilityConditions({
          userId: ownerOrModeratorViewer(ctx)?.id,
          isModerator: actsAsModerator(ctx),
        }),
      ],
      ' AND '
    )}
  `);
  if (sources.length < sourceIds.length) return false;
  if (ctx.user) {
    // image.get's other half: a source's owner may have blocked the viewer. Imported here, as in
    // assertImageVisibleToViewer: user.service sits in the image.service import cycle.
    const { amIBlockedByUser } = await import('~/server/services/user.service');
    const viewerId = ctx.user.id;
    const owners = [...new Set(sources.map((source) => source.userId))];
    for (const targetUserId of owners)
      if (await amIBlockedByUser({ userId: viewerId, targetUserId })) return false;
  }
  return sources.every(({ nsfwLevel, userId, ingestion, blockedFor }) =>
    // A block leaves a source's owner its media only where `ownerMediaAllowed` says so.
    fullViewer?.id === userId
      ? ownerMediaAllowed({ ingestion, blockedFor })
      : nsfwLevel !== NsfwLevel.Blocked &&
        canViewImageMedia(ctx, { nsfwLevel, user: { id: userId } })
  );
}

const BARE_URL = /^\s*(https?:\/\/|\/\/|data:)\S*\s*$/i;
const isMediaReference = (key: string, value: unknown) =>
  typeof value === 'string' && (key.toLowerCase() === 'url' || BARE_URL.test(value));
// Workflow graphs, usually stored as JSON text, carry their input media inside node values.
// `workflow` also names the generator workflow ('img2img:edit'), which is kept.
const isWorkflowGraph = (key: string, value: unknown) => {
  const name = key.toLowerCase();
  if (name.startsWith('comfy')) return true;
  if (name !== 'workflow') return false;
  return typeof value !== 'string' || /^\s*[[{]/.test(value);
};
const REMOVED = Symbol('removed');

function strip(value: unknown, key: string): unknown {
  if (isMediaReference(key, value) || isWorkflowGraph(key, value)) return REMOVED;
  if (Array.isArray(value))
    return value.map((item) => strip(item, '')).filter((item) => item !== REMOVED);
  if (value && typeof value === 'object') {
    const entries = Object.entries(value);
    // An image entry that loses its link goes whole, rather than as an input with no source.
    if (entries.some(([k, item]) => k.toLowerCase() === 'url' && isMediaReference(k, item)))
      return REMOVED;
    return stripEntries(entries);
  }
  return value;
}

const stripEntries = (entries: [string, unknown][]) =>
  Object.fromEntries(
    entries.map(([k, item]) => [k, strip(item, k)]).filter(([, item]) => item !== REMOVED)
  );

/**
 * Generation meta for a viewer who may not see the image's media: every entry holding a `url`,
 * every string that is only a link, and workflow graphs, at any depth. Source images (img2img,
 * img2vid, ControlNet, style references) are recorded that way.
 */
export function withoutMediaReferences<T extends object>(meta: T): T {
  return stripEntries(Object.entries(meta)) as T;
}
