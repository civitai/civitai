import type { Prisma } from '@prisma/client';
import { chunk } from 'lodash-es';
import { CacheTTL } from '~/server/common/constants';
import { NotificationCategory } from '~/server/common/enums';
import { dbRead, dbWrite } from '~/server/db/client';
import { loadKyselyDb } from '~/server/db/kyselyDb.lazy';
import { readDismissedAnnouncementIdsViaKysely } from '~/server/services/hot-reads-5.reads';
import {
  activeAnnouncementWhere,
  announcementWindowOverlapsWhere,
} from '~/server/services/announcement-window';
import type { RedisKeyTemplateCache } from '~/server/redis/client';
import { REDIS_KEYS, redis } from '~/server/redis/client';
import { FLIPT_FEATURE_FLAGS, isFlipt } from '~/server/flipt/client';
import type {
  AnnouncementMetaSchema,
  GetAnnouncementsPagedSchema,
  UpsertAnnouncementSchema,
} from '~/server/schema/announcement.schema';
import { keysIn } from '~/server/services/image-url-ownership';
import { startUploadBytesCheck } from '~/server/services/upload-bytes-check';
import { throwBadRequestError } from '~/server/utils/errorHandling';
import { DEFAULT_PAGE_SIZE, getPagination, getPagingData } from '~/server/utils/pagination-helpers';
import { DomainColor } from '~/shared/utils/prisma/enums';
import { createKeyedTtlMemo } from '~/server/utils/ttl-memoize';

const domainColors = Object.values(DomainColor);
const announcementRedisKeys = ['', ...domainColors].map((domain) =>
  domain ? `${REDIS_KEYS.CACHES.ANNOUNCEMENTS}:${domain}` : REDIS_KEYS.CACHES.ANNOUNCEMENTS
) as RedisKeyTemplateCache[];

export async function upsertAnnouncement({
  targetUserIds,
  notifyTargetedUsers,
  ...data
}: UpsertAnnouncementSchema) {
  // Validated BEFORE the announcement is written: a bad target list must reject the
  // whole save, not persist an announcement whose targeting silently differs from
  // what the moderator submitted. Explicitly undefined-checked: [] is a meaningful
  // value here (clear targeting), only an omitted field means "leave unchanged".
  const targets =
    targetUserIds !== undefined ? await validateTargetUserIds(targetUserIds) : undefined;
  startUploadBytesCheck({
    keys: keysIn(data.metadata?.image),
    site: 'announcement',
  });

  const result = data.id
    ? await dbWrite.announcement.update({ where: { id: data.id }, data })
    : await dbWrite.announcement.create({ data });

  if (targets !== undefined) {
    await setAnnouncementTargets(result.id, targets);
    if (notifyTargetedUsers && targets.length) {
      await notifyAnnouncementTargets(result, targets);
    }
  }

  // Clear all announcement caches when upserting
  await redis.del(announcementRedisKeys);

  return result;
}

// Matches the transport's own bulk chunking so no single request carries an
// oversized recipient list.
const NOTIFY_TARGETS_CHUNK_SIZE = 1000;

async function notifyAnnouncementTargets(
  announcement: { id: number; title: string; metadata: Prisma.JsonValue },
  userIds: number[]
) {
  // Lazy: notification.service's import chain (detail-fetchers → buzz/currency) is far
  // heavier than this service and only needed on this mod-only write path.
  const { createNotification } = await import('~/server/services/notification.service');
  const metadata = (announcement.metadata ?? {}) as AnnouncementMetaSchema;
  const url = metadata.actions?.[0]?.link;
  for (const batch of chunk(userIds, NOTIFY_TARGETS_CHUNK_SIZE)) {
    // uuid keeps each send unique: reusing a key would merge recipients into a
    // previously-processed PendingNotification row and they'd never be delivered.
    await createNotification({
      userIds: batch,
      category: NotificationCategory.System,
      type: 'system-announcement',
      key: `system-announcement:targeted:${announcement.id}:${crypto.randomUUID()}`,
      details: { message: announcement.title, url },
    });
  }
}

// Keeps each INSERT comfortably under the postgres bind-parameter limit.
const TARGET_USERS_CHUNK_SIZE = 5000;

/**
 * Dedupes `userIds` and throws BAD_REQUEST naming the ids that have no `User` row,
 * so the moderator can fix their pasted list instead of silently targeting fewer
 * users than they submitted.
 */
async function validateTargetUserIds(userIds: number[]) {
  const uniqueIds = [...new Set(userIds)];

  const foundIds = new Set<number>();
  for (const batch of chunk(uniqueIds, TARGET_USERS_CHUNK_SIZE)) {
    const users = await dbWrite.user.findMany({
      where: { id: { in: batch } },
      select: { id: true },
    });
    for (const user of users) foundIds.add(user.id);
  }

  const missingIds = uniqueIds.filter((id) => !foundIds.has(id));
  if (missingIds.length) {
    throw throwBadRequestError(
      `${missingIds.length} target user id${
        missingIds.length === 1 ? ' does' : 's do'
      } not exist: ${missingIds.slice(0, 20).join(', ')}${
        missingIds.length > 20 ? `, … (+${missingIds.length - 20} more)` : ''
      }`
    );
  }

  return uniqueIds;
}

/** Replaces an announcement's target set (empty = untargeted, shown to everyone). */
async function setAnnouncementTargets(announcementId: number, userIds: number[]) {
  await dbWrite.$transaction([
    dbWrite.announcementUser.deleteMany({ where: { announcementId } }),
    ...chunk(userIds, TARGET_USERS_CHUNK_SIZE).map((batch) =>
      dbWrite.announcementUser.createMany({
        data: batch.map((userId) => ({ announcementId, userId })),
      })
    ),
  ]);
}

export async function getAnnouncementTargetUserIds(announcementId: number) {
  const rows = await dbRead.announcementUser.findMany({
    where: { announcementId },
    select: { userId: true },
    orderBy: { userId: 'asc' },
  });
  return rows.map((x) => x.userId);
}

export async function deleteAnnouncement(id: number) {
  await dbWrite.announcement.delete({ where: { id } });

  // Clear all announcement caches when deleting
  await redis.del(announcementRedisKeys);
}

export async function getAnnouncementsPaged(data: GetAnnouncementsPagedSchema) {
  const { limit = DEFAULT_PAGE_SIZE, page } = data ?? {};
  const { take, skip } = getPagination(limit, page);

  // The moderator list is the sitewide tool; creator-authored rows are not its
  // subject and would swamp it. Moderating those needs its own surface.
  const where: Prisma.AnnouncementWhereInput = { userId: null };

  const [items, count] = await dbRead.$transaction([
    dbRead.announcement.findMany({
      where,
      skip,
      take,
      select: {
        id: true,
        createdAt: true,
        updatedAt: true,
        startsAt: true,
        endsAt: true,
        title: true,
        content: true,
        color: true,
        domain: true,
        disabled: true,
        metadata: true,
        emoji: true,
        _count: { select: { targetUsers: true } },
      },
      orderBy: { startsAt: { sort: 'desc', nulls: 'last' } },
    }),
    dbRead.announcement.count({ where }),
  ]);

  return getPagingData(
    {
      items: items.map(({ _count, ...item }) => ({
        ...item,
        startsAt: item.startsAt ?? new Date(),
        metadata: (item.metadata ?? {}) as AnnouncementMetaSchema,
        targetUserCount: _count.targetUsers,
      })),
      count,
    },
    limit,
    page
  );
}

export async function getCurrentAnnouncements({
  userId,
  domain,
}: {
  userId?: number;
  domain?: DomainColor;
}): Promise<AnnouncementDTO[]> {
  const announcements = await getAnnouncementsCached(domain);
  const now = Date.now();

  const active = announcements.filter((announcement) => {
    if (!userId && announcement.metadata.targetAudience === 'authenticated') return false;
    if (!!userId && announcement.metadata.targetAudience === 'unauthenticated') return false;
    const startsAt = new Date(announcement.startsAt ?? now).getTime();
    const endsAt = new Date(announcement.endsAt ?? '2100-12-31').getTime();
    if (startsAt <= now && now <= endsAt) return true;
    return false;
  });

  // Targeted announcements ride the same global per-domain cache (flagged at cache
  // fill), so membership costs one indexed lookup per request — and only while a
  // targeted announcement is actually live; the common no-targeting case adds nothing.
  // With ANNOUNCEMENT_MEMBERSHIP_CACHE on, that lookup is cached per user and version
  // (getTargetedMembershipCached), "member of none" included.
  const targetedLive = active.filter((x) => x.targeted);
  const targetedIds = targetedLive.map((x) => x.id);
  let visibleTargetedIds: Set<number> | undefined;
  if (targetedIds.length && userId) {
    visibleTargetedIds = new Set(
      (await isFlipt(FLIPT_FEATURE_FLAGS.ANNOUNCEMENT_MEMBERSHIP_CACHE))
        ? await getTargetedMembershipCached(userId, targetedLive)
        : await queryTargetedMembership(userId, targetedIds)
    );
  }

  return active
    .filter((x) => !x.targeted || visibleTargetedIds?.has(x.id))
    .map(({ targeted, ...announcement }) => announcement);
}

async function queryTargetedMembership(userId: number, targetedIds: number[]) {
  const memberships = await dbRead.announcementUser.findMany({
    where: { userId, announcementId: { in: targetedIds } },
    select: { announcementId: true },
  });
  return memberships.map((x) => x.announcementId);
}

/** Lifetime of a cached membership. Keys are versioned (below), so this only bounds memory. */
export const ANNOUNCEMENT_MEMBERSHIP_TTL_S = 60 * 60;

/**
 * How long after a targeted announcement's last save its membership is read but not cached.
 * `upsertAnnouncement` saves the row (bumping `updatedAt`) BEFORE it replaces the targets, and the
 * membership read is on the replica: a read in between, or one the replica has not caught up on,
 * would otherwise cache the old member set under the new version for the full TTL.
 */
export const ANNOUNCEMENT_MEMBERSHIP_SETTLE_MS = 5 * 60 * 1000;

/**
 * The cache key names the user AND every live targeted announcement by id and `updatedAt`. Targets
 * change only through `upsertAnnouncement`, which saves the announcement row (moving `updatedAt`),
 * replaces the AnnouncementUser rows and clears the per-domain list, so a target change, a new
 * targeted announcement or a deleted one all read under a new key: no per-user bust exists or is
 * needed. The empty member set ("targeted at others") is cached the same as a non-empty one.
 */
export function announcementMembershipKey(
  userId: number,
  targeted: { id: number; updatedAt?: Date | string | null }[]
) {
  const version = [...targeted]
    .sort((a, b) => a.id - b.id)
    .map((x) => `${x.id}.${new Date(x.updatedAt ?? 0).getTime()}`)
    .join(',');
  return `${REDIS_KEYS.CACHES.ANNOUNCEMENT_MEMBERSHIP}:${userId}:${version}` as RedisKeyTemplateCache;
}

async function getTargetedMembershipCached(
  userId: number,
  targeted: { id: number; updatedAt?: Date | string | null }[]
): Promise<number[]> {
  const targetedIds = targeted.map((x) => x.id);
  const key = announcementMembershipKey(userId, targeted);
  try {
    const cached = await redis.get(key);
    if (cached) return JSON.parse(cached) as number[];
  } catch {
    // Fail open to the query: a cache outage must not hide or show announcements wrongly.
  }

  const members = await queryTargetedMembership(userId, targetedIds);

  // No `updatedAt` (an entry cached before it was carried) means no version to key on.
  const settled = targeted.every((x) => {
    if (!x.updatedAt) return false;
    const savedAt = new Date(x.updatedAt).getTime();
    return Number.isFinite(savedAt) && Date.now() - savedAt >= ANNOUNCEMENT_MEMBERSHIP_SETTLE_MS;
  });
  if (settled) {
    try {
      await redis.set(key, JSON.stringify(members), { EX: ANNOUNCEMENT_MEMBERSHIP_TTL_S });
    } catch {
      // Best-effort: uncached, the next request queries again.
    }
  }
  return members;
}

// This redis read is GLOBAL per domain — the per-user (targetAudience) + active
// time-window filter is applied by getCurrentAnnouncements AFTER this, in JS — so
// it is safe to memoize per domain (a bounded DomainColor set). Collapses the
// frequent redis.get + JSON.parse into ~1 read / TTL / pod. The announcement
// caches are redis.del-invalidated on upsert/delete, so the in-proc memo adds at
// most this TTL of per-pod propagation on top of that del; announcements are also
// start/end-time gated downstream, so a few seconds is invisible. Keyed by
// `domain ?? ''` (empty string = the no-domain default cache). The only consumer
// (getCurrentAnnouncements) reads it via .filter() into a new array, so it opts
// into { freeze: true } to structurally reject a future in-place mutation of the
// shared per-domain array.
const ANNOUNCEMENTS_INPROC_TTL_MS = 30_000;

/**
 * Lifetime of a per-domain redis entry. Apart from a moderator upsert/delete, expiry is the
 * only thing that refills one, so it bounds how late anything excluded at fill time can appear.
 */
const ANNOUNCEMENTS_CACHE_TTL_S = CacheTTL.day;

/**
 * How far past "now" a fill reaches for announcements that have not started yet.
 *
 * A fill must hold every announcement that can go live while the entry exists: `startsAt` is
 * applied on READ (getCurrentAnnouncements), so a scheduled announcement shows the moment its
 * start passes. Excluding not-yet-started rows at fill time made one scheduled inside the
 * entry's lifetime appear only at the next fill — up to a day late, and at a different moment
 * on each domain. Twice the entry's lifetime covers every start the entry can outlive, with
 * margin for the gap between computing `now` and the `SET`; anything later is picked up by a
 * later fill, which keeps rows scheduled months out from riding every entry.
 */
const ANNOUNCEMENTS_FILL_LOOKAHEAD_MS = 2 * ANNOUNCEMENTS_CACHE_TTL_S * 1000;

const getAnnouncementsCachedMemo = createKeyedTtlMemo<CachedAnnouncement[]>(
  async (domainKey) => {
    const domain = (domainKey || undefined) as DomainColor | undefined;
    const cacheKey: RedisKeyTemplateCache = domain
      ? `${REDIS_KEYS.CACHES.ANNOUNCEMENTS}:${domain as string}`
      : REDIS_KEYS.CACHES.ANNOUNCEMENTS;

    const cached = await redis.get(cacheKey);
    if (cached) return JSON.parse(cached) as CachedAnnouncement[];

    const announcements = await getAnnouncements(domain);

    await redis.set(cacheKey, JSON.stringify(announcements), {
      EX: ANNOUNCEMENTS_CACHE_TTL_S,
    });

    return announcements;
  },
  ANNOUNCEMENTS_INPROC_TTL_MS,
  undefined,
  { freeze: true }
);

async function getAnnouncementsCached(domain?: DomainColor) {
  return getAnnouncementsCachedMemo(domain ?? '');
}

/**
 * Records dismissals against the account, as a cross-device backstop for the device stores
 * (the announcements cookie, and localStorage for creator announcements). Those stay the
 * only thing the render path reads; this is merged into them once a session.
 *
 * Only ids that name a currently-live announcement are written. That bounds the table by the
 * announcement lifecycle rather than by how much a client sends, and it means a user-supplied
 * id can never reach the foreign key. `ids` is already length-bounded by the schema.
 *
 * Returns nothing deliberately: a count of the ids that matched would answer "which of these
 * announcements is live right now" for any signed-in caller, including ones targeted at someone
 * else, and no caller needs the number.
 */
export async function dismissAnnouncementsForUser({
  userId,
  ids,
}: {
  userId: number;
  ids: number[];
}) {
  // dbWrite: an announcement that went live seconds ago may not be on the replica yet, and a
  // dismissal dropped here is silent — the user would see it again on their other device.
  const live = await dbWrite.announcement.findMany({
    where: { id: { in: ids }, ...activeAnnouncementWhere(new Date()) },
    select: { id: true },
  });
  if (!live.length) return;

  await dbWrite.announcementDismissal.createMany({
    data: live.map(({ id }) => ({ userId, announcementId: id })),
    skipDuplicates: true,
  });
}

/**
 * The ids this user has dismissed, of the announcements that can still be shown.
 *
 * 🔴 The active-announcement join is the bound on this response, and it is server-side on
 * purpose: a client filter would still have shipped every id a user ever dismissed. A row for
 * a dead announcement is inert rather than wrong, which is what lets cleanup be lazy.
 */
export async function getDismissedAnnouncementIds({
  userId,
  domain,
}: {
  userId: number;
  domain?: DomainColor;
}) {
  return readDismissedAnnouncementIdsViaKysely((await loadKyselyDb()).kyselyRead, {
    userId,
    now: new Date(),
    domain,
  });
}

// The live-window predicates live in a leaf module (announcement-window.ts); re-exported so every
// caller is unchanged.
export { activeAnnouncementWhere, announcementWindowOverlapsWhere };

/**
 * How far ahead of "now" the media health check looks.
 *
 * The check runs hourly, so a monitor limited to *currently-live* announcements would
 * find a broken banner up to an hour after it went live — i.e. users see it first. One
 * day of look-ahead means a scheduled announcement's banner is verified well before it
 * is shown, and costs nothing: the extra rows are few and their keys de-duplicate
 * against the live ones. A finding on a not-yet-live announcement is just as actionable,
 * and cheaper to fix.
 */
export const ANNOUNCEMENT_MEDIA_LOOKAHEAD_MS = 24 * 60 * 60 * 1000;

/**
 * Every announcement that carries a banner image key and is either live now or goes
 * live within `lookaheadMs`, across all domains. Used by the media health check —
 * deliberately NOT domain-filtered, since a broken banner on a single-domain
 * announcement is just as broken.
 *
 * Site announcements only. A creator's cover is a `coverId` Image row, never a
 * `metadata.image` key, so creator rows can never produce a finding — and there are ~25k
 * of them once the profile-banner migration runs, against ~260 site rows. Without this the
 * hourly check seq-scans and ships all of them to be discarded in JS.
 */
export async function getMonitoredAnnouncementImageRefs(
  lookaheadMs: number = ANNOUNCEMENT_MEDIA_LOOKAHEAD_MS
) {
  const now = new Date();
  const announcements = await dbRead.announcement.findMany({
    where: {
      userId: null,
      ...announcementWindowOverlapsWhere(now, new Date(now.getTime() + lookaheadMs)),
    },
    select: { id: true, metadata: true },
  });

  return announcements
    .map(({ id, metadata }) => ({
      id,
      key: ((metadata ?? {}) as AnnouncementMetaSchema).image,
    }))
    .filter((x): x is { id: number; key: string } => !!x.key);
}

// The cached shape carries the internal `targeted` flag; `getCurrentAnnouncements`
// strips it after the membership check, so the public DTO never exposes it.
type CachedAnnouncement = Awaited<ReturnType<typeof getAnnouncements>>[number];
export type AnnouncementDTO = Omit<CachedAnnouncement, 'targeted'>;

async function getAnnouncements(domain?: DomainColor) {
  const now = new Date();
  const announcements = await dbWrite.announcement.findMany({
    where: {
      // Live now OR starting within the lookahead: the start is enforced on read, so this
      // must not drop an announcement that goes live while the entry is still cached.
      ...announcementWindowOverlapsWhere(
        now,
        new Date(now.getTime() + ANNOUNCEMENTS_FILL_LOOKAHEAD_MS)
      ),
      domain: { hasSome: domain ? [DomainColor.all, domain] : [DomainColor.all] },
      // Platform announcements only. This cache is global per domain, so an
      // authored row reaching it would show one creator's post to everyone.
      userId: null,
    },
    select: {
      createdAt: true,
      updatedAt: true,
      startsAt: true,
      endsAt: true,
      id: true,
      title: true,
      content: true,
      color: true,
      emoji: true,
      metadata: true,
      targetUsers: { select: { userId: true }, take: 1 },
    },
    orderBy: { startsAt: { sort: 'desc', nulls: 'last' } },
  });

  return announcements.map(({ createdAt, metadata, startsAt, targetUsers, ...x }) => ({
    ...x,
    createdAt,
    startsAt: startsAt ?? createdAt,
    metadata: (metadata ?? {}) as AnnouncementMetaSchema,
    targeted: targetUsers.length > 0,
  }));
}
