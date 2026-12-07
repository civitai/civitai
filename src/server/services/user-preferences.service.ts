import { Prisma } from '@prisma/client';
import { NsfwLevel } from '~/server/common/enums';
import { isImageReviewed } from '~/server/common/image-visibility';
import { hasBlockMarker } from '~/server/common/image-block-marker';
import { dbRead, dbWrite } from '~/server/db/client';
import { setUserFollowCached, userFollowsCache } from '~/server/redis/caches';
import type { RedisKeyTemplateCache } from '~/server/redis/client';
import { redis, REDIS_KEYS } from '~/server/redis/client';
import { clusterCacheGuard } from '~/server/redis/cluster-cache-guard';
import type {
  ClearHiddenInput,
  GetHiddenModelsInput,
  ToggleHiddenSchemaOutput,
} from '~/server/schema/user-preferences.schema';
import type { BlockHideCommentsResult } from '~/server/services/block-hide-comments.service';
import { getModeratedTags } from '~/server/services/system-cache';
import type { HiddenPreferencesCompact } from '~/shared/hidden-preferences/compact';
import { toCompactHiddenPreferences } from '~/shared/hidden-preferences/compact';
import { isPrismaUniqueViolation } from '~/server/utils/errorHandling';
import { boundExcludedUserIds } from '~/server/utils/excluded-user-ids';
import { withSpan } from '~/server/utils/otel-helpers';
import { logToAxiom } from '~/server/logging/client';
import {
  clearAllUserEngagements,
  clearUserEngagement,
  setUserEngagement,
} from '~/server/services/user-engagement';
import {
  Availability,
  ModelStatus,
  TagEngagementType,
  UserEngagementType,
} from '~/shared/utils/prisma/enums';
import { isDefined } from '~/utils/type-guards';
import { isRestrictedImage } from '~/shared/utils/restricted-image';
import { imageForViewer } from '~/shared/utils/image-blocked';

const HIDDEN_CACHE_EXPIRY_BASE = 60 * 60 * 4; // 4 hours
const HIDDEN_CACHE_JITTER_MAX = 60 * 30; // up to 30 minutes of jitter
// Jitter prevents thundering herd: without it, all users' caches expire at the
// same 4-hour boundary, causing a simultaneous DB query storm at ~300 req/s.
function getHiddenCacheExpiry() {
  return HIDDEN_CACHE_EXPIRY_BASE + Math.floor(Math.random() * HIDDEN_CACHE_JITTER_MAX);
}
// const log = createLogger('user-preferences', 'green');

// All of a user's hidden-preference caches are stored as FIELDS of ONE per-user
// hash (`packed:user:<id>:hidden-prefs`), so getAllHiddenForUsersCached can read
// them in a single HGETALL instead of N individual GETs — the largest Redis
// contributor on the feed path. The hash field name is the per-pref `key`, so
// the individual consumers (getCached/refreshCache, used across ~10 services)
// keep working — they just operate on their field via HGET/HDEL.
const HIDDEN_PREFS_HASH = 'hidden-prefs';
const getUserPrefsHashKey = (userId = -1) =>
  `${REDIS_KEYS.USER.CACHE}:${userId}:${HIDDEN_PREFS_HASH}` as RedisKeyTemplateCache;

function createUserCache<T, TArgs extends { userId?: number }>({
  key,
  callback,
}: {
  key: string;
  callback: (args: TArgs) => Promise<T>;
}) {
  const field = key;
  // Fetch from source (DB) and write the field into the per-user hash. The TTL
  // is set with `NX` (only when the hash has none), so the whole hash ages out
  // ~maxExpiry after its FIRST population rather than having its expiry bumped
  // on every field write. This preserves the self-healing backstop the old
  // per-key TTLs gave: if an invalidation is ever missed, the field can't go
  // stale indefinitely — the hash expires and is rebuilt. (Jitter on first
  // population still staggers expiry across users to avoid a herd.)
  //
  // The write-back is best-effort and bounded (cluster-cache guard): the value is already read from
  // the source, so a cache that cannot take it must not fail or hold the caller — the next read just
  // misses again.
  const get = async ({ userId = -1, ...rest }: TArgs) => {
    const data = await callback({ userId, ...rest } as TArgs);
    const hashKey = getUserPrefsHashKey(userId);
    await clusterCacheGuard.writeBestEffort('user-preferences.cache-fill', async () => {
      await redis.packed.hSet(hashKey, field, data);
      await redis.expire(hashKey, getHiddenCacheExpiry(), 'NX');
    });
    return data;
  };

  const getCached = async ({
    userId = -1, // Default to civitai account
    refreshCache,
    ...rest
  }: TArgs & { refreshCache?: boolean }) => {
    if (refreshCache) {
      await refresh({ userId });
      return await get({ userId, ...rest } as TArgs);
    }
    const cached = await redis.packed.hGet<T>(getUserPrefsHashKey(userId), field);
    if (cached != null) return cached;
    return await get({ userId, ...rest } as TArgs);
  };

  // Invalidate: drop the hash field so the next read repopulates from source.
  const refresh = async ({ userId = -1 }: { userId?: number }) => {
    await redis.hDel(getUserPrefsHashKey(userId), field);
  };

  return {
    get,
    /** Read from the source only: no cache write. */
    fetch: (args: TArgs) => callback({ ...args, userId: args.userId ?? -1 } as TArgs),
    getCached,
    field,
    refreshCache: refresh,
  };
}

/** The hash read failed: what `getAllHiddenForUsersCached` reads every preference from instead. */
const UNREADABLE_HASH = Symbol('hidden-prefs-hash-unreadable');

// const getHiddenTagsOfHiddenTags = async (tagIds: number[]) => {
//   const tagsOnTags = await dbWrite.tagsOnTags.findMany({
//     where: { fromTagId: { in: [...tagIds] }, type: 'Parent' },
//     select: { fromTagId: true, toTag: { select: { id: true, name: true } } },
//   });

//   return tagsOnTags
//     .map(({ fromTagId, toTag }) => {
//       const parentTag = tagIds.find((id) => id === fromTagId);
//       if (!parentTag) return null;
//       return { ...toTag, parentId: fromTagId };
//     })
//     .filter(isDefined);
// };

const HiddenTags = createUserCache({
  key: 'hidden-tags-4',
  // Inner join filters orphan TagEngagement rows (tagId → deleted Tag) that
  // would otherwise make Prisma throw "Inconsistent query result: Field tag
  // is required to return data, got `null` instead" and kill the whole
  // getHidden response.
  callback: async ({ userId }) =>
    await dbRead.$queryRaw<{ id: number; name: string }[]>`
        SELECT t.id, t.name
        FROM "TagEngagement" te
        JOIN "Tag" t ON t.id = te."tagId"
        WHERE te."userId" = ${userId}
          AND te.type = ${TagEngagementType.Hide}::"TagEngagementType"
      `,
});

// images hidden by toggling 'hide image'
export const HiddenImages = createUserCache({
  key: 'hidden-images-3',
  callback: async ({ userId }) =>
    (
      await dbRead.imageEngagement.findMany({
        where: { userId, type: UserEngagementType.Hide },
        select: { imageId: true },
      })
    ).map((x) => x.imageId),
});

// images hidden by voting for tags in user's hidden/moderated tags
const getVotedHideImages = async ({
  hiddenTagIds = [],
  moderatedTagIds = [],
  userId,
}: {
  hiddenTagIds?: number[];
  moderatedTagIds?: number[];
  userId: number;
}) => {
  const allHidden = [...new Set([...hiddenTagIds, ...moderatedTagIds])];
  if (!allHidden.length) return [];
  const votedHideImages = await dbRead.tagsOnImageVote.findMany({
    where: { userId, tagId: { in: allHidden }, vote: { gt: 0 }, applied: false },
    select: { imageId: true, tagId: true },
  });

  // TODO.Briant
  /*
    Instead of returning every image the user has voted on that matches their hidden preferences, only return the images the user has voted on where the tag hasn't been applied to the image yet (due to scoring, moderator controls)
    tagsOnImageDetails.disabled indicates that the tag isn't applied
  */
  const hidden = votedHideImages.filter((x) => hiddenTagIds.includes(x.tagId));
  const moderated = votedHideImages.filter((x) => moderatedTagIds.includes(x.tagId));
  const combined = [...hidden, ...moderated].map((x) => ({ id: x.imageId, tagId: x.tagId }));
  return combined as HiddenImage[];
};

export const ImplicitHiddenImages = createUserCache({
  key: 'hidden-images-implicit',
  callback: async ({
    userId,
    hiddenTagIds,
    moderatedTagIds,
  }: {
    userId: number;
    hiddenTagIds: number[];
    moderatedTagIds: number[];
  }) => {
    return await getVotedHideImages({
      hiddenTagIds,
      moderatedTagIds,
      userId,
    });
  },
});

export const HiddenModels = createUserCache({
  key: 'hidden-models-3',
  callback: async ({ userId }) =>
    (
      await dbRead.modelEngagement.findMany({
        where: { userId, type: UserEngagementType.Hide },
        select: { modelId: true },
      })
    ).map((x) => x.modelId),
});

// Per-user `Hide` engagements on Model3D rows. Mirrors HiddenModels but
// against the `Model3DEngagement` table (`Model3DEngagementType.Hide` is
// already in the prisma enum, no migration required).
export const HiddenModel3Ds = createUserCache({
  key: 'hidden-model3ds-1',
  callback: async ({ userId }) =>
    (
      await dbRead.model3DEngagement.findMany({
        where: { userId, type: 'Hide' },
        select: { model3dId: true },
      })
    ).map((x) => x.model3dId),
});

export const HiddenUsers = createUserCache({
  key: 'hidden-users-5',
  callback: async ({ userId }) =>
    await dbRead.$queryRaw<{ id: number; username: string | null }[]>`
        SELECT
          ue."targetUserId" "id",
          u."username"
        FROM "UserEngagement" ue
        JOIN "User" u ON u."id" = ue."targetUserId"
        WHERE ue."userId" = ${userId} AND ue.type = ${UserEngagementType.Hide}::"UserEngagementType"
        ORDER BY ue."createdAt" DESC
      `,
});

// The two block caches refill from the PRIMARY, not the replica. `toggleBlockUser` commits
// the Block and then drops these fields; a refill inside the replica-lag window would read
// a replica without the Block and write "not blocked" back. The hash TTL is set with `NX`,
// so that stale field would then stand until the hash expires (up to ~4.5h) instead of
// healing when the replica catches up. A block is a safety control, so pay the primary
// read on a cache miss. Both caches, because both are dropped by the same toggle and the
// block is enforced in both directions (`getBlockedPairIds`, the feed filter).
export const BlockedUsers = createUserCache({
  key: 'blocked-users-2',
  callback: async ({ userId }) =>
    await dbWrite.$queryRaw<{ id: number; username: string | null }[]>`
        SELECT
          ue."targetUserId" "id",
          u."username"
        FROM "UserEngagement" ue
        JOIN "User" u ON u."id" = ue."targetUserId"
        WHERE ue."userId" = ${userId} AND ue.type = ${UserEngagementType.Block}::"UserEngagementType"
      `,
});

export const BlockedByUsers = createUserCache({
  key: 'blocked-by-users-2',
  callback: async ({ userId }) =>
    await dbWrite.$queryRaw<{ id: number; username: string | null }[]>`
        SELECT
          ue."userId" "id",
          u."username"
        FROM "UserEngagement" ue
        JOIN "User" u ON u."id" = ue."userId"
        WHERE ue."targetUserId" = ${userId} AND ue.type = ${UserEngagementType.Block}::"UserEngagementType"
      `,
});

/** Users who blocked this viewer, for hiding their content; none for signed-out viewers and moderators. */
export async function getUsersBlockingViewer(
  viewer: { id?: number; isModerator?: boolean | null } | undefined
): Promise<Set<number>> {
  if (viewer?.id === undefined || viewer.isModerator) return new Set();
  return new Set((await BlockedByUsers.getCached({ userId: viewer.id })).map((u) => u.id));
}

// User ids the given user has a block relationship with, in either direction.
// A block hides the pair's shop content from each other and forbids purchases
// and resale pairings between them.
export const getBlockedPairIds = async (userId: number) => {
  const [blockedBy, blocked] = await Promise.all([
    BlockedByUsers.getCached({ userId }),
    BlockedUsers.getCached({ userId }),
  ]);
  return boundExcludedUserIds(
    [],
    blockedBy.map((u) => u.id),
    blocked.map((u) => u.id)
  );
};

// User ids a cross-user feed drops for this viewer: the ones they hid, plus a block either way.
export const getHiddenOrBlockedUserIds = async (userId: number) => {
  const [hidden, blockedBy, blocked] = await Promise.all([
    HiddenUsers.getCached({ userId }),
    BlockedByUsers.getCached({ userId }),
    BlockedUsers.getCached({ userId }),
  ]);
  return boundExcludedUserIds(
    hidden.map((u) => u.id),
    blockedBy.map((u) => u.id),
    blocked.map((u) => u.id)
  );
};

export interface HiddenPreferenceBase {
  id: number;
  /** the presence of hidden: true indicates that this is a user setting*/
  hidden?: boolean;
}

export interface HiddenTag extends HiddenPreferenceBase {
  id: number;
  name: string;
  /** the presence of nsfwLevel indicates that this is a moderated tag*/
  nsfwLevel?: NsfwLevel;
  parentId?: number;
  hidden?: boolean;
}

export interface HiddenUser extends HiddenPreferenceBase {
  id: number;
  username?: string | null;
  hidden: boolean;
}

interface HiddenModel extends HiddenPreferenceBase {
  id: number;
  hidden: boolean;
}

interface HiddenModel3D extends HiddenPreferenceBase {
  id: number;
  hidden: boolean;
}

export interface HiddenImage extends HiddenPreferenceBase {
  id: number;
  /** the presence of a tagId indicates that this image is hidden due to a user's tag vote */
  tagId?: number;
  hidden?: boolean;
}

export type HiddenPreferencesKind =
  | ({ kind: 'tag' } & HiddenTag)
  | ({ kind: 'model' } & HiddenModel)
  | ({ kind: 'model3d' } & HiddenModel3D)
  | ({ kind: 'image' } & HiddenImage)
  | ({ kind: 'user' } & HiddenUser)
  | ({ kind: 'blockedUser' } & HiddenUser);

interface HiddenPreferencesDiff {
  added: Array<HiddenPreferencesKind>;
  removed: Array<HiddenPreferencesKind>;
  /**
   * Whether the entity ends up in the corresponding hidden list. Set only by
   * toggles the server can REFUSE, where the client's optimistic write would
   * otherwise stand as a state that does not exist. `added`/`removed` cannot
   * carry this: five of the six kinds return them empty on every call, so an
   * empty diff means "this kind does not report", not "nothing happened".
   */
  hidden?: boolean;
  /** Set only when a block asked to hide the blocked user's comments on the blocker's content. */
  commentsHidden?: BlockHideCommentsResult;
}

export type HiddenPreferenceTypes = {
  hiddenTags: HiddenTag[];
  hiddenUsers: HiddenUser[];
  hiddenModels: HiddenModel[];
  hiddenModel3Ds: HiddenModel3D[];
  hiddenImages: HiddenImage[];
  blockedUsers: HiddenUser[];
  blockedByUsers: HiddenUser[];
};

const getAllHiddenForUsersCached = async ({
  userId = -1, // Default to civitai account
}: {
  userId?: number;
}) => {
  // ONE HGETALL pulls every hidden-preference field for this user (previously
  // 7 individual GETs via packed.mGet's per-key fan-out — the largest Redis
  // contributor on the feed path), alongside the global moderated-tags blob.
  // Absent fields fall back per-pref to the DB via each cache's get() (see
  // createUserCache).
  //
  // 🔴 Hidden content is a user-safety preference, so a cache that cannot answer must never read as
  // "nothing hidden". Both reads are guarded (bounded, breaker-aware): a hash read that fails or
  // times out reads every preference from the DATABASE, the source of truth, so what the user hid
  // stays hidden — at the cost of the database read the cache normally saves. Nothing is written
  // back on that path (the store just failed). A failed moderated-tags read falls to
  // getModeratedTags, which reads the database the same way.
  const [hashRead, cachedModeratedTags] = await withSpan(
    'user-preferences:getAllHidden:redisFetch',
    () =>
      Promise.all([
        clusterCacheGuard.readOr(
          'user-preferences.getAllHidden hGetAll',
          () => redis.packed.hGetAll<unknown>(getUserPrefsHashKey(userId)),
          UNREADABLE_HASH
        ),
        clusterCacheGuard.readOr(
          'user-preferences.getAllHidden moderated-tags',
          () =>
            redis.packed.get<AsyncReturnType<typeof getModeratedTags>>(
              REDIS_KEYS.SYSTEM.MODERATED_TAGS
            ),
          null
        ),
      ])
  );
  const hashUnreadable = hashRead === UNREADABLE_HASH;
  const hashFields: Record<string, unknown> = hashUnreadable ? {} : hashRead;
  // On an unreadable hash, read straight from the source and skip the write-back.
  const fill = <T, A extends { userId?: number }>(
    cache: { get: (args: A) => Promise<T>; fetch: (args: A) => Promise<T> },
    args: A
  ) => (hashUnreadable ? cache.fetch(args) : cache.get(args));

  const getModerationTags = async () =>
    (cachedModeratedTags as AsyncReturnType<typeof getModeratedTags>) ?? (await getModeratedTags());

  const getHiddenTags = async ({ userId }: { userId: number }) =>
    (hashFields[HiddenTags.field] as AsyncReturnType<typeof HiddenTags.get>) ??
    (await fill(HiddenTags, { userId }));

  const getHiddenImages = async ({ userId }: { userId: number }) =>
    (hashFields[HiddenImages.field] as AsyncReturnType<typeof HiddenImages.get>) ??
    (await fill(HiddenImages, { userId }));

  const getHiddenModels = async ({ userId }: { userId: number }) =>
    (hashFields[HiddenModels.field] as AsyncReturnType<typeof HiddenModels.get>) ??
    (await fill(HiddenModels, { userId }));

  const getHiddenModel3Ds = async ({ userId }: { userId: number }) =>
    (hashFields[HiddenModel3Ds.field] as AsyncReturnType<typeof HiddenModel3Ds.get>) ??
    (await fill(HiddenModel3Ds, { userId }));

  const getHiddenUsers = async ({ userId }: { userId: number }) =>
    (hashFields[HiddenUsers.field] as AsyncReturnType<typeof HiddenUsers.get>) ??
    (await fill(HiddenUsers, { userId }));

  const getHiddenImplicitImages = async ({
    userId,
    hiddenTagIds,
    moderatedTagIds,
  }: {
    userId: number;
    hiddenTagIds: number[];
    moderatedTagIds: number[];
  }) =>
    (hashFields[ImplicitHiddenImages.field] as AsyncReturnType<typeof ImplicitHiddenImages.get>) ??
    (await fill(ImplicitHiddenImages, { userId, hiddenTagIds, moderatedTagIds }));

  const getBlockedUsers = async ({ userId }: { userId: number }) =>
    (hashFields[BlockedUsers.field] as AsyncReturnType<typeof BlockedUsers.get>) ??
    (await fill(BlockedUsers, { userId }));

  const getBlockedByUsers = async ({ userId }: { userId: number }) =>
    (hashFields[BlockedByUsers.field] as AsyncReturnType<typeof BlockedByUsers.get>) ??
    (await fill(BlockedByUsers, { userId }));

  // Resolve the 8 base preferences — each is a no-op if cached, otherwise
  // hits the DB. Wrapped so we can attribute the cache-miss DB fallback
  // latency separately from the redis fan-out above.
  const [moderatedTags, hiddenTags, images, models, model3ds, users, blockedUsers, blockedByUsers] =
    await withSpan('user-preferences:getAllHidden:resolve', () =>
      Promise.all([
        getModerationTags(),
        getHiddenTags({ userId }),
        getHiddenImages({ userId }),
        getHiddenModels({ userId }),
        getHiddenModel3Ds({ userId }),
        getHiddenUsers({ userId }),
        getBlockedUsers({ userId }),
        getBlockedByUsers({ userId }),
      ])
    );

  const [implicitImages] = await Promise.all([
    getHiddenImplicitImages({
      userId,
      hiddenTagIds: hiddenTags.map((x) => x.id),
      moderatedTagIds: moderatedTags.map((x) => x.id),
    }),
  ]);

  return {
    moderatedTags,
    hiddenTags,
    images,
    models,
    model3ds,
    users,
    implicitImages,
    blockedUsers,
    blockedByUsers,
  };
};

const getAllHiddenForUserFresh = async ({ userId }: { userId: number }) => {
  const [moderatedTags, hiddenTags, images, models, model3ds, users, blockedUsers, blockedByUsers] =
    await Promise.all([
      getModeratedTags(),
      HiddenTags.get({ userId }),
      HiddenImages.get({ userId }),
      HiddenModels.get({ userId }),
      HiddenModel3Ds.get({ userId }),
      HiddenUsers.get({ userId }),
      BlockedUsers.get({ userId }),
      BlockedByUsers.get({ userId }),
    ]);

  const [implicitImages] = await Promise.all([
    ImplicitHiddenImages.get({
      userId,
      hiddenTagIds: hiddenTags.map((x) => x.id),
      moderatedTagIds: moderatedTags.map((x) => x.id),
    }),
  ]);

  return {
    moderatedTags,
    hiddenTags,
    images,
    models,
    model3ds,
    users,
    implicitImages,
    blockedUsers,
    blockedByUsers,
  };
};

export async function getAllHiddenForUser(args: {
  userId?: number;
  refreshCache?: boolean;
  compact?: false;
}): Promise<HiddenPreferenceTypes>;
export async function getAllHiddenForUser(args: {
  userId?: number;
  refreshCache?: boolean;
  compact: true;
}): Promise<HiddenPreferencesCompact>;
// Non-literal (runtime flag) callers — the router passes a boolean; the client
// handles either shape.
export async function getAllHiddenForUser(args: {
  userId?: number;
  refreshCache?: boolean;
  compact: boolean;
}): Promise<HiddenPreferenceTypes | HiddenPreferencesCompact>;
export async function getAllHiddenForUser({
  userId = -1, // Default to civitai account
  refreshCache,
  compact = false,
}: {
  userId?: number;
  refreshCache?: boolean;
  // When true, return the compact wire shape (id-only arrays for the model /
  // model3d / explicit-image sets) instead of the object-wrapped legacy shape.
  // Cuts the synchronous superjson serialize cost that freezes the event loop
  // for power-users with huge hidden sets. Flag-gated at the router
  // (`hiddenPrefsCompact`); the client re-expands to the legacy shape so
  // downstream consumers are unaffected. See `~/shared/hidden-preferences/compact`.
  compact?: boolean;
}): Promise<HiddenPreferenceTypes | HiddenPreferencesCompact> {
  const {
    moderatedTags,
    hiddenTags,
    images,
    models,
    model3ds,
    users,
    implicitImages,
    blockedUsers,
    blockedByUsers,
  } = refreshCache
    ? await getAllHiddenForUserFresh({ userId })
    : await getAllHiddenForUsersCached({ userId });

  const result = {
    hiddenImages: [...images.map((id) => ({ id, hidden: true })), ...implicitImages],
    hiddenModels: models.map((id) => ({ id, hidden: true })),
    hiddenModel3Ds: model3ds.map((id) => ({ id, hidden: true })),
    hiddenUsers: users.map((user) => ({ ...user, hidden: true })),
    hiddenTags: [...hiddenTags.map((tag) => ({ ...tag, hidden: true })), ...moderatedTags],
    blockedUsers: blockedUsers.map((user) => ({ ...user, hidden: true })),
    blockedByUsers: blockedByUsers.map((user) => ({ ...user, hidden: true })),
  } as HiddenPreferenceTypes;

  return compact ? toCompactHiddenPreferences(result) : result;
}

export async function toggleHidden(
  input: ToggleHiddenSchemaOutput & { userId: number }
): Promise<HiddenPreferencesDiff> {
  const { kind, data, hidden, userId } = input;
  switch (kind) {
    case 'image':
      return await toggleHideImage({ userId, imageId: data[0].id, setTo: hidden });
    case 'model':
      return await toggleHideModel({ userId, modelId: data[0].id, setTo: hidden });
    case 'model3d':
      return await toggleHideModel3D({ userId, model3dId: data[0].id, setTo: hidden });
    case 'user':
      return await toggleHideUser({ userId, targetUserId: data[0].id, setTo: hidden });
    case 'tag':
      return await toggleHiddenTags({ tagIds: data.map((x) => x.id), hidden, userId });
    case 'blockedUser':
      return await toggleBlockUser({
        targetUserId: data[0].id,
        userId,
        setTo: hidden,
        hideComments: input.kind === 'blockedUser' && input.hideComments === true,
      });
    default:
      throw new Error('unsupported hidden toggle kind');
  }
}

// `name`, `type` and `username` are null when the viewer can no longer see the model: a Hide
// can be written for any model id, so this list must not become a way to read drafts,
// unpublished, removed or private models. The id stays so the hide can still be undone.
export type HiddenModelListItem = {
  id: number;
  name: string | null;
  type: string | null;
  username: string | null;
};

// Hidden models are cached as bare ids, so the settings list resolves names here. Not
// `getModelsRaw({ hidden: true })`: that applies feed status/browsing-level rules, and this list
// must show every hide the user can undo, including ones the feed would now filter out.
// Paged by model id, a stable single-column cursor; no index orders Hide rows by `createdAt`.
export async function getHiddenModelsForUser({
  userId,
  query,
  limit,
  cursor,
}: GetHiddenModelsInput & { userId: number }) {
  const visible = Prisma.sql`(
    (m.status = ${ModelStatus.Published}::"ModelStatus"
      AND m.availability != ${Availability.Private}::"Availability")
    OR m."userId" = ${userId}
  )`;
  const where = [
    Prisma.sql`me."userId" = ${userId}`,
    Prisma.sql`me.type = 'Hide'`,
    Prisma.sql`m.status != ${ModelStatus.Deleted}::"ModelStatus"`,
  ];
  if (cursor) where.push(Prisma.sql`me."modelId" < ${cursor}`);
  if (query) {
    const pattern = `%${query.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
    where.push(Prisma.sql`${visible} AND m.name ILIKE ${pattern}`);
  }

  // The creator join runs after the LIMIT: joined inside, it ran once per hidden model.
  const rows = await dbRead.$queryRaw<HiddenModelListItem[]>(Prisma.sql`
    WITH page AS (
      SELECT
        me."modelId" "id",
        CASE WHEN ${visible} THEN m.name END "name",
        CASE WHEN ${visible} THEN m.type::text END "type",
        CASE WHEN ${visible} THEN m."userId" END "userId"
      FROM "ModelEngagement" me
      JOIN "Model" m ON m.id = me."modelId"
      WHERE ${Prisma.join(where, ' AND ')}
      ORDER BY me."modelId" DESC
      LIMIT ${limit + 1}
    )
    SELECT p.id, p.name, p.type, u.username
    FROM page p
    LEFT JOIN "User" u ON u.id = p."userId"
    ORDER BY p.id DESC
  `);

  const items = rows.slice(0, limit);
  const nextCursor = rows.length > limit ? items[items.length - 1].id : undefined;
  return { items, nextCursor };
}

// Removes every Hide of one kind and nothing else: hidden tags, browsing level and the other
// engagement types (Follow, Block, Favorite, Notify, Mute) on the same rows are untouched.
export async function clearHidden({ userId, kind }: ClearHiddenInput & { userId: number }) {
  if (kind === 'model') return { count: await clearAllHiddenModels({ userId }) };

  const count = await clearAllUserEngagements({ userId, type: UserEngagementType.Hide });
  // Mirrors the follow-cache step of toggleHideUser's un-hide path.
  await userFollowsCache.refresh(userId);
  await HiddenUsers.refreshCache({ userId });
  return { count };
}

async function toggleHiddenTags({
  tagIds,
  userId,
  hidden,
}: {
  tagIds: number[];
  userId: number;
  hidden?: boolean;
}): Promise<HiddenPreferencesDiff> {
  let addedTags: number[] = [];
  let deletedTags: number[] = [];

  if (hidden === false) {
    deletedTags = tagIds;
    await dbWrite.tagEngagement.deleteMany({
      where: { userId, tagId: { in: tagIds }, type: 'Hide' },
    });
  } else {
    const matchedTags = await dbWrite.tagEngagement.findMany({
      where: { userId, tagId: { in: tagIds } },
      select: { tagId: true, type: true },
    });

    const existing = matchedTags.map((x) => x.tagId);
    const existingHidden = matchedTags.filter((x) => x.type === 'Hide').map((x) => x.tagId);
    const toUpdate = tagIds.filter((id) => !existingHidden.includes(id) && existing.includes(id));
    const unseen = tagIds.filter((id) => !existing.includes(id));
    // A tag deleted since the client listed it has no row to reference; inserting it
    // fails the whole batch on the foreign key.
    let toCreate: number[] = [];
    if (unseen.length) {
      // primary: guards the insert below; the foreign key is checked on the primary.
      const live = await dbWrite.tag.findMany({
        where: { id: { in: unseen } },
        select: { id: true },
      });
      toCreate = live.map((x) => x.id);
    }
    // if hidden === true, then I only need to create non-existing tagEngagements, no need to remove an engagements
    const toDelete = hidden ? [] : tagIds.filter((id) => existingHidden.includes(id));

    // Both statements are scoped by the `type` each row was READ as, never by the
    // (userId, tagId) key alone. `TagEngagement` holds one row per pair carrying one
    // type, so an unqualified write lands on whatever occupies the row — including a
    // Follow or Allow a sibling writer established between the read and here.
    if (toDelete.length) {
      await dbWrite.tagEngagement.deleteMany({
        where: { userId, tagId: { in: toDelete }, type: 'Hide' },
      });
    }
    if (toUpdate.length) {
      const observed = new Map(matchedTags.map((x) => [x.tagId, x.type]));
      // At most two passes — `toUpdate` excludes the Hide rows, and the enum has
      // three members.
      for (const type of new Set(toUpdate.map((id) => observed.get(id)))) {
        const ids = toUpdate.filter((id) => observed.get(id) === type);
        await dbWrite.tagEngagement.updateMany({
          where: { userId, tagId: { in: ids }, type },
          data: { type: 'Hide' },
        });
      }
    }
    if (toCreate.length) {
      // skipDuplicates so a concurrent toggle that already inserted some of these
      // (userId, tagId) rows doesn't blow up the WHOLE batch with a P2002 (which
      // would drop the legitimately-new rows too) — bulk-insert is idempotent.
      await dbWrite.tagEngagement.createMany({
        data: toCreate.map((tagId) => ({ userId, tagId, type: 'Hide' })),
        skipDuplicates: true,
      });
    }

    addedTags = [...new Set([...toUpdate, ...toCreate])];
    deletedTags = [...toDelete];
  }

  const hiddenChangedIds = [...addedTags, ...deletedTags];

  const [
    votedHideImages,
    // changedHiddenTagsOfHiddenTags
  ] = await Promise.all([
    getVotedHideImages({ hiddenTagIds: hiddenChangedIds, userId }),
    // getHiddenTagsOfHiddenTags(hiddenChangedIds),
  ]);

  await Promise.all([
    HiddenTags.refreshCache({ userId }),
    ImplicitHiddenImages.refreshCache({ userId }),
  ]);

  const addedFn = <T extends { tagId?: number }>({ tagId }: T) =>
    tagId && addedTags.includes(tagId);
  const removeFn = <T extends { tagId?: number }>({ tagId }: T) =>
    tagId && deletedTags.includes(tagId);

  const imageMap = (image: HiddenImage): HiddenPreferencesKind => ({ ...image, kind: 'image' });
  // const tagMap = (tag: HiddenTag): HiddenPreferencesKind => ({ ...tag, kind: 'tag' });

  return {
    added: [
      ...votedHideImages.filter(addedFn).map(imageMap),
      // ...changedHiddenTagsOfHiddenTags.filter((x) => addedTags.includes(x.parentId)).map(tagMap),
    ],
    removed: [
      ...votedHideImages.filter(removeFn).map(imageMap),
      // ...changedHiddenTagsOfHiddenTags.filter((x) => deletedTags.includes(x.parentId)).map(tagMap),
    ],
  };
}

async function toggleHideModel({
  userId,
  modelId,
  setTo,
}: {
  userId: number;
  modelId: number;
  setTo?: boolean;
}): Promise<HiddenPreferencesDiff> {
  const engagement = await dbWrite.modelEngagement.findUnique({
    where: { userId_modelId: { userId, modelId } },
    select: { type: true },
  });
  // `setTo` carries the caller's INTENT; fall back to flipping only when none was
  // supplied. `toggleHidden` used to drop it on the floor for this kind, so asking to
  // UN-hide a model with no row created a Hide — the same dropped-intent shape as
  // 868kun67j, which was fixed for users only.
  const hiding = setTo ?? engagement?.type !== 'Hide';

  // Scoped by the `type` the row was READ as, never by the PK alone. `ModelEngagement`
  // holds one row per (user, model) carrying one of Favorite | Hide | Mute | Notify,
  // so a PK-addressed write lands on whatever occupies the row — including a type a
  // sibling writer established a millisecond ago, which is then gone. Unlike
  // `UserEngagement` these four have no precedence order, so the guard is the type
  // this call actually observed: a writer can only replace what it saw.
  if (!hiding)
    await dbWrite.modelEngagement.deleteMany({ where: { userId, modelId, type: 'Hide' } });
  else if (!engagement)
    await dbWrite.modelEngagement
      .create({ data: { userId, modelId, type: 'Hide' } })
      // Toggle racing itself → P2002 on the (userId, modelId) PK. The Hide row
      // already exists, so it's idempotent — fall through to the cache refresh.
      .catch((error) => {
        if (!isPrismaUniqueViolation(error)) throw error;
      });
  else if (engagement.type !== 'Hide')
    await dbWrite.modelEngagement.updateMany({
      where: { userId, modelId, type: engagement.type },
      data: { type: 'Hide' },
    });

  await HiddenModels.refreshCache({ userId });

  // const addedOrUpdated = !engagement || engagement.type !== 'Hide';
  // const toReturn = { id: modelId, kind: 'model' } as HiddenPreferencesKind;

  return {
    added: [],
    removed: [],
    hidden: hiding,
  };
}

const CLEAR_HIDDEN_MODELS_BATCH = 5000;

// Batched because the heaviest accounts hold several hundred thousand Hide rows; one DELETE of
// that size floods WAL (replica lag for every dbRead caller) and can hit the statement timeout.
async function clearAllHiddenModels({ userId }: { userId: number }) {
  let total = 0;
  let deleted: number;
  do {
    deleted = await dbWrite.$executeRaw`
      DELETE FROM "ModelEngagement"
      WHERE "userId" = ${userId} AND type = 'Hide' AND "modelId" IN (
        SELECT "modelId" FROM "ModelEngagement"
        WHERE "userId" = ${userId} AND type = 'Hide'
        LIMIT ${CLEAR_HIDDEN_MODELS_BATCH}
      )
    `;
    total += deleted;
  } while (deleted === CLEAR_HIDDEN_MODELS_BATCH);

  await HiddenModels.refreshCache({ userId });
  return total;
}

// Hide / unhide a single Model3D for a viewer. Mirrors `toggleHideModel`
// using the `Model3DEngagement` table (Hide type already exists, so no
// migration required). Refreshes the per-user `HiddenModel3Ds` cache so the
// next feed fetch picks the new id up.
async function toggleHideModel3D({
  userId,
  model3dId,
  setTo,
}: {
  userId: number;
  model3dId: number;
  setTo?: boolean;
}): Promise<HiddenPreferencesDiff> {
  const engagement = await dbWrite.model3DEngagement.findUnique({
    where: { userId_model3dId: { userId, model3dId } },
    select: { type: true },
  });
  const hiding = setTo ?? engagement?.type !== 'Hide';

  if (!hiding)
    await dbWrite.model3DEngagement.deleteMany({
      where: { userId, model3dId, type: 'Hide' },
    });
  else if (!engagement)
    await dbWrite.model3DEngagement
      .create({ data: { userId, model3dId, type: 'Hide' } })
      // Toggle racing itself → P2002 on the (userId, model3dId) PK. Idempotent
      // (Hide already exists) — fall through to the cache refresh.
      .catch((error) => {
        if (!isPrismaUniqueViolation(error)) throw error;
      });
  else if (engagement.type !== 'Hide')
    await dbWrite.model3DEngagement.updateMany({
      where: { userId, model3dId, type: engagement.type },
      data: { type: 'Hide' },
    });

  await HiddenModel3Ds.refreshCache({ userId });

  return {
    added: [],
    removed: [],
    hidden: hiding,
  };
}

async function toggleHideUser({
  userId,
  targetUserId,
  setTo,
}: {
  userId: number;
  targetUserId: number;
  setTo?: boolean;
}): Promise<HiddenPreferencesDiff> {
  const engagement = await dbWrite.userEngagement.findUnique({
    where: { userId_targetUserId: { userId, targetUserId } },
    select: { type: true },
  });
  // `setTo` carries the caller's INTENT; fall back to flipping only when none was
  // supplied. The row this reads may be gone or a different type by the time the
  // write lands, so every statement below is scoped by `type` rather than by the
  // PK alone — an unqualified `update`/`delete` here would overwrite whatever
  // Follow or Block a sibling writer had just established.
  const hiding = setTo ?? engagement?.type !== UserEngagementType.Hide;

  // A Block already hides the target and is strictly stronger, so it is the one
  // type a hide must never overwrite. Un-hiding removes a Hide and only a Hide:
  // unqualified, it deleted whatever Follow or Block held the pair, and unfiltered
  // on intent it created a Hide row when asked to un-hide a pair that had none.
  let hidden = false;
  if (hiding) {
    hidden = await setUserEngagement({ userId, targetUserId, type: UserEngagementType.Hide });
    // Whether the Hide was claimed or a standing Block kept it out, the pair does
    // not carry a Follow afterwards.
    await setUserFollowCached({ userId, targetUserId, following: false });
  } else {
    const removed = await clearUserEngagement({
      userId,
      targetUserId,
      type: UserEngagementType.Hide,
    });
    // Removing a Hide leaves the pair empty. Matching NOTHING means it holds
    // something else — a Follow, possibly — and only the origin knows which.
    if (removed) await setUserFollowCached({ userId, targetUserId, following: false });
    else await userFollowsCache.refresh(userId);
  }

  await HiddenUsers.refreshCache({ userId });

  return {
    added: [],
    removed: [],
    hidden,
  };
}

/**
 * Blocking is the primary safety mechanism for placements, so it has to bite:
 * a block auto-declines every pending placement between the two users, fee
 * waived, and the escrow returns in full.
 *
 * **Both directions.** The spec's case is the blocker's own content, but leaving
 * the reverse alone means the person you just blocked holds your escrow for the
 * rest of its 48 hours and can still put your sticker on their image. Refunding
 * in full is the reversible answer — it moves no money to anyone.
 *
 * Runs after the block is committed, which is the precondition
 * `declinePlacementsOnBlock` asserts: its correctness argument is that nothing
 * new can join the set behind it, and that only holds once the block is real.
 *
 * A failure here must never fail the block. The block is the protection; the
 * refunds are recoverable by the expiry job, and a Buzz outage that also
 * prevented someone from blocking a harasser would be the worse outcome.
 */
async function cascadeBlockToPlacements({
  userId,
  targetUserId,
}: {
  userId: number;
  targetUserId: number;
}) {
  // Imported lazily: this module is pulled in almost everywhere, and a static
  // edge to the escrow service would drag the Buzz client and its metrics into
  // every one of those graphs.
  const { declinePlacementsOnBlock } = await import(
    '~/server/services/placement-moderation.service'
  );

  for (const { ownerId, placerId, waiveFee } of [
    // The blocker's own content: they are refusing attention, so no fee.
    { ownerId: userId, placerId: targetUserId, waiveFee: true },
    // The blocker's own placements on the person they blocked: the fee stands,
    // or blocking becomes a free undo of every submission you regret.
    { ownerId: targetUserId, placerId: userId, waiveFee: false },
  ]) {
    try {
      await declinePlacementsOnBlock({ ownerId, placerId, waiveFee });
    } catch (error) {
      logToAxiom({
        name: 'placement-moderation',
        type: 'error',
        message: 'block cascade failed; pending placements will fall to expiry',
        ownerId,
        placerId,
        error: (error as Error).message,
      });
    }
  }
}

/** The blocked user's follow of the blocker is the reverse pair, which the block's upsert never touches. */
async function removeBlockedUsersFollow({
  userId,
  targetUserId,
}: {
  userId: number;
  targetUserId: number;
}) {
  // Scoped to Follow so a reverse Block or Hide survives.
  const unfollowed = await clearUserEngagement({
    userId: targetUserId,
    targetUserId: userId,
    type: UserEngagementType.Follow,
  });
  if (!unfollowed) return;
  await setUserFollowCached({ userId: targetUserId, targetUserId: userId, following: false });
  // The metric job finds changed pairs by `createdAt`, which a deleted row lacks.
  // Dynamic import, but not a cycle cut: the cycle guards count dynamic imports (docs/dev/import-cycles.md).
  const { userMetrics } = await import('~/server/metrics/user.metrics');
  await userMetrics.queueUpdate([userId, targetUserId]);
}

async function toggleBlockUser({
  userId,
  targetUserId,
  setTo,
  hideComments,
}: {
  userId: number;
  targetUserId: number;
  setTo?: boolean;
  hideComments?: boolean;
}): Promise<HiddenPreferencesDiff> {
  if (targetUserId === userId) throw new Error('Cannot block yourself');
  if (targetUserId === -1) throw new Error('Cannot block civitai account');

  const engagement = await dbWrite.userEngagement.findUnique({
    where: { userId_targetUserId: { userId, targetUserId } },
    select: { type: true },
  });
  // `setTo` carries the caller's INTENT. Without it this fell back to a blind
  // flip, so a client whose block list was stale sent "block" and got an
  // unblock — with a success toast either way. Only fall back to flipping when
  // no intent was supplied at all.
  const alreadyBlocked = engagement?.type === 'Block';
  const blocking = setTo ?? !alreadyBlocked;
  // If you ever make the read above conditional, keep the `setTo === undefined`
  // branch explicit. Dropping the read collapses this to `setTo ?? true`, which
  // reads harmlessly and means an omitted intent can only ever BLOCK and never
  // unblock. Nothing in the type system catches that.

  // Both statements are idempotent and unconditional, which is what makes them
  // safe against a concurrent write to the same PK. Branching on the row we
  // read a moment ago is not: a block that read `Block` and then lost the row
  // to a concurrent unblock would fall through every branch, write nothing,
  // and still report success — silently leaving a safety control off. `upsert`
  // re-establishes it instead (and needs no P2002 catch, since the conflict is
  // resolved in the statement). `deleteMany` cannot raise P2025 on an
  // already-removed row, and its `type` filter makes "never delete a Follow or
  // a Hide" structural rather than a branch condition.
  let blocked = true;
  if (blocking) {
    await dbWrite.userEngagement
      .upsert({
        where: { userId_targetUserId: { userId, targetUserId } },
        create: { userId, targetUserId, type: 'Block' },
        update: { type: 'Block' },
      })
      // Belt-and-braces, and deliberately not load-bearing. This call meets every
      // documented condition for Prisma to compile it to a native
      // `INSERT … ON CONFLICT DO UPDATE` (single model, scalar-only create/update,
      // one unique in `where`, `where` values equal to `create` values), under
      // which P2002 cannot be raised and this catch is dead. That was inferred
      // from the schema, NOT observed in a query log — so if the query ever falls
      // back to read-then-write, the loser of a concurrent block would 500 on a
      // safety control instead of succeeding idempotently. One line to not depend
      // on an unverified premise.
      .catch((error) => {
        if (!isPrismaUniqueViolation(error)) throw error;
        // The Block did NOT land, so the pair can still hold a Follow. The comment
        // above says this catch is almost certainly dead — it exists so that nothing
        // DEPENDS on that inference, and a follow assertion made here would.
        blocked = false;
      });
    // The pair carries a Block now, so it carries no Follow.
    if (blocked) await setUserFollowCached({ userId, targetUserId, following: false });
    else await userFollowsCache.refresh(userId);
    // The block has committed; a failure here must not skip the block-cache refreshes below.
    if (blocked)
      await removeBlockedUsersFollow({ userId, targetUserId }).catch((error) =>
        logToAxiom({
          name: 'block-user',
          type: 'error',
          message: "block committed but the blocked user's follow was not removed",
          userId,
          targetUserId,
          error: (error as Error).message,
        })
      );
  } else {
    const removed = await clearUserEngagement({
      userId,
      targetUserId,
      type: UserEngagementType.Block,
    });
    // Same as the un-hide above: a removed Block leaves the pair empty, while
    // matching nothing means something else holds it.
    if (removed) await setUserFollowCached({ userId, targetUserId, following: false });
    else await userFollowsCache.refresh(userId);
  }

  await BlockedUsers.refreshCache({ userId });
  await BlockedByUsers.refreshCache({ userId: targetUserId });
  const { bustVersionShowcasesForUser } = await import(
    '~/server/services/version-showcase.service'
  );
  await Promise.all([
    bustVersionShowcasesForUser(targetUserId, userId),
    bustVersionShowcasesForUser(userId, targetUserId),
  ]);

  // Every block cascades, not only a newly established one. `declinePlacementsOnBlock`
  // touches only `pending` rows and caps at 200 per run, so a user with a larger
  // backlog — or one whose first cascade hit a Buzz outage — drains the rest by
  // blocking again. Gating on the transition would have removed that retry.
  if (blocking) await cascadeBlockToPlacements({ userId, targetUserId });

  // After the block has committed and outside any transaction: this can take seconds for a
  // prolific commenter, and it reports failure instead of throwing, so it cannot undo the block.
  // Only on a NEW block, so re-sending the same block cannot re-run seconds of replica work.
  const commentsHidden: BlockHideCommentsResult | undefined = !(blocking && hideComments)
    ? undefined
    : alreadyBlocked
    ? { status: 'skipped' }
    : await import('~/server/services/block-hide-comments.service')
        .then(({ hideBlockedUserCommentsOnOwnContent }) =>
          hideBlockedUserCommentsOnOwnContent({ ownerId: userId, blockedUserId: targetUserId })
        )
        .catch((): BlockHideCommentsResult => ({ status: 'failed', count: 0 }));

  return {
    added: [],
    removed: [],
    commentsHidden,
  };
}

async function toggleHideImage({
  userId,
  imageId,
  setTo,
}: {
  userId: number;
  imageId: number;
  setTo?: boolean;
}): Promise<HiddenPreferencesDiff> {
  const engagement = await dbWrite.imageEngagement.findUnique({
    where: { userId_imageId: { userId, imageId } },
    select: { type: true },
  });
  const hiding = setTo ?? engagement?.type !== 'Hide';

  // Same shape as `toggleHideModel`: scoped by the type read, so un-hiding cannot
  // delete a Favorite and hiding cannot overwrite one it never saw.
  if (!hiding)
    await dbWrite.imageEngagement.deleteMany({
      where: { userId, imageId, type: 'Hide' },
    });
  else if (!engagement)
    await dbWrite.imageEngagement
      .create({ data: { userId, imageId, type: 'Hide' } })
      // Toggle racing itself → P2002 on the (userId, imageId) PK. Idempotent
      // (Hide already exists) — fall through to the cache refresh.
      .catch((error) => {
        if (!isPrismaUniqueViolation(error)) throw error;
      });
  else if (engagement.type !== 'Hide')
    await dbWrite.imageEngagement.updateMany({
      where: { userId, imageId, type: engagement.type },
      data: { type: 'Hide' },
    });

  await HiddenImages.refreshCache({ userId });

  // const addedOrUpdated = !engagement || engagement.type !== 'Hide';
  // const toReturn = { id: imageId, kind: 'image' } as HiddenPreferencesKind;

  return {
    added: [],
    removed: [],
    hidden: hiding,
  };
}

/**
 * The viewer's own `Hide` rows for one creator's images.
 *
 * Deliberately not the feed query. Both feed paths require `postId IS NOT NULL`
 * and cap by browsing level, and a profile cover is post-less — so a hidden
 * cover was listed by nothing, and `getImage` 404s it for everyone but its
 * owner, leaving no surface anywhere that could unhide it (ClickUp 868m5qc3b).
 */
export async function getHiddenImagesForUser({
  userId,
  targetUserId,
  limit = 200,
}: {
  userId: number;
  targetUserId: number;
  limit?: number;
}) {
  const [engagements, profile] = await Promise.all([
    dbRead.imageEngagement.findMany({
      where: { userId, type: 'Hide', image: { userId: targetUserId } },
      select: {
        createdAt: true,
        image: {
          select: {
            id: true,
            name: true,
            url: true,
            nsfwLevel: true,
            width: true,
            height: true,
            hash: true,
            type: true,
            postId: true,
            userId: true,
            ingestion: true,
            nsfwLevelLocked: true,
            metadata: true,
            scanJobs: true,
            // `ImageGuard2` reads these off the image it is handed (`useImageStore`
            // spreads it), and swaps the tile for the ToS notice on `tosViolation`.
            tosViolation: true,
            needsReview: true,
            modelRestricted: true,
            blockedFor: true,
            post: { select: { publishedAt: true, availability: true, userId: true } },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: limit + 1,
    }),
    // The green domain serves `sfwCoverImage` instead (see `getUserWithProfile`),
    // so both are covers and either can be the one that was hidden.
    dbRead.userProfile.findUnique({
      where: { userId: targetUserId },
      select: { coverImageId: true, sfwCoverImageId: true },
    }),
  ]);

  const coverImageIds = new Set(
    [profile?.coverImageId, profile?.sfwCoverImageId].filter(isDefined)
  );
  const now = new Date();
  const hasMore = engagements.length > limit;

  return {
    items: engagements.slice(0, limit).map(({ image, createdAt }) => {
      const {
        post,
        ingestion,
        nsfwLevelLocked,
        metadata,
        scanJobs,
        modelRestricted,
        blockedFor,
        ...rest
      } = image;
      const isProfileCover = coverImageIds.has(image.id);
      const isOwner = image.userId === userId;

      // A row is listed however it is gated — it has to be, or it can never be
      // unhidden — but the media only rides along while the viewer could still
      // see the image elsewhere. Hiding predates any later takedown, unpublish
      // or privacy change, and this is not `getImage`: nothing else here would
      // stop a revoked image from being handed back to the browser.
      const canViewMedia =
        isOwner ||
        (isImageReviewed({
          ingestion,
          nsfwLevelLocked,
          nsfwLevelReason: (metadata as { nsfwLevelReason?: string | null } | null)
            ?.nsfwLevelReason,
          scanJobs,
        }) &&
          !hasBlockMarker({ ingestion, nsfwLevel: rest.nsfwLevel, blockedFor }) &&
          rest.nsfwLevel !== NsfwLevel.Blocked &&
          !rest.tosViolation &&
          !rest.needsReview &&
          !isRestrictedImage({ nsfwLevel: rest.nsfwLevel, modelRestricted }) &&
          (post
            ? !!post.publishedAt &&
              post.publishedAt <= now &&
              post.availability !== Availability.Private
            : isProfileCover));

      return {
        ...imageForViewer(rest, false),
        url: canViewMedia ? rest.url : null,
        canViewMedia,
        hiddenAt: createdAt,
        isProfileCover,
      };
    }),
    hasMore,
  };
}
