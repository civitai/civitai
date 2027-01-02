import { POST_PENDING_DELETE_REASON } from '@civitai/db-queries/content-deletion';
import { Prisma } from '@prisma/client';
import { createHash, randomUUID } from 'crypto';
import { env } from '~/env/server';
import {
  isHardBlockedImage,
  isOwnerExemptBlock,
  OWNER_MEDIA_EXEMPT_BLOCKS,
} from '~/shared/utils/image-blocked';
import type { UnpublishReason } from '~/server/common/moderation-helpers';
import { MODERATOR_TAKEDOWN_ACTIVITIES } from '~/server/common/moderator-takedown-activities';
import { scanKeepsRowSql } from '~/server/common/image-visibility';
import { dbRead, dbWrite } from '~/server/db/client';
import { logToAxiom, safeError } from '~/server/logging/client';
import { compact, uniq, zip } from 'lodash-es';
import {
  CSAM_HOLD_POST_UNPUBLISH_REASON as HOLD_POST_REASON,
  EVIDENCE_VERIFIED_KEY as VERIFIED_KEY,
  heldUrlSql,
  imageCoveredText,
  MATURE_UNDERAGE_REASON as MATURE_UNDERAGE,
  ownerHeldText,
  ownerReportedText,
  postCsamHoldRemovedText,
} from '@civitai/shared/held-url';
import { CloudflarePurgeBusyError, purgeUrlsOrThrow } from '~/server/cloudflare/client';
import { getImageEdgePurgeUrls } from '~/server/services/image-edge-purge';
import { keyIn, keyIssueRecords, shopArtworkUrls } from '~/server/services/image-url-ownership';
import {
  HELD_BACK,
  IMAGE_CACHER_WAIT_MS,
  type ImageCacherOutcome,
  inRetractionSlot,
  newRetractionGate,
  type RetractionCounts,
  retractionCounts,
  retractedBlobUrls,
  type RetractionGate,
  RetractionHeldBackError,
  RetractionNotDoneError,
  retractionShortfall,
} from '~/server/services/image-cacher-retraction';
import { registerCounterWithLabels, registerGauge } from '~/server/prom/client';
import {
  noteEdgePurgeBusy,
  type PurgeBy,
  purgeRetractedBlobs,
  purgeRetractedEdge,
} from '~/server/services/retracted-edge-purge';
import { limitConcurrency, sleep } from '~/server/utils/concurrency-helpers';
import type { MediaType } from '~/shared/utils/prisma/enums';
import { EntityType, JobQueueType, ModelStatus } from '~/shared/utils/prisma/enums';

/**
 * What the image CDN should do for one stored url, ordered by strength:
 * - `allow`: serve normally.
 * - `deny`: the image server refuses the url. Reversible; an automated or account-level block.
 * - `retract`: deny, and also delete the public derived copies and purge their CDN entries, so a
 *   redirect cached before the takedown lands on nothing. Only for a human takedown of this image.
 *   Never touches the private uploads bucket, so a restore re-derives from the original.
 */
export type CdnAccess = 'allow' | 'deny' | 'retract';

const STRENGTH: Record<CdnAccess, number> = { allow: 0, deny: 1, retract: 2 };

export function strongestAccess(values: CdnAccess[]): CdnAccess {
  return values.reduce<CdnAccess>((a, b) => (STRENGTH[b] > STRENGTH[a] ? b : a), 'allow');
}

/** `Post.metadata.unpublishedReason` written by a csam-hold removal of a post. */
export const CSAM_HOLD_POST_UNPUBLISH_REASON = HOLD_POST_REASON;
/**
 * Written by a csam-hold removal of a model and by ordinary moderation alike; both are held until a
 * verified report covers the image.
 */
export const MATURE_UNDERAGE_REASON: UnpublishReason = MATURE_UNDERAGE;

export type PostAccessFacts = {
  ownerId: number;
  unpublished: boolean;
  /** `metadata.unpublishedAt` is set: the post was published and something took it down. */
  stamped: boolean;
  /** `metadata.unpublishedBy`, as text. */
  unpublishedBy: string | null;
  /**
   * `metadata.unpublishedReason` is set: a moderator post unpublish, or a delete a case keeps
   * (`pendingDelete`).
   */
  moderatorReason: boolean;
  /** Unpublished by a delete its open case keeps: nobody has decided anything yet. */
  pendingDelete: boolean;
  versionStatus: string | null;
  modelStatus: string | null;
};

export type ImageAccessFacts = {
  ownerId: number;
  ingestion: string;
  blockedFor: string | null;
  /** When the image entered Blocked: its `BlockedImageDelete` queue row. */
  blockedAt: Date | null;
  /** Latest `MODERATOR_TAKEDOWN_ACTIVITIES` row on this image. */
  lastTakedownActivityAt: Date | null;
  /** A CSAM review flag or an owner on an unfiled CSAM report, among others. Caps its url at `deny`. */
  held: boolean;
  /** `scanKeepsRowSql` holds for the row. */
  keptRow: boolean;
  ownerBanned: boolean;
  /** An owner-exempt block on a reported or flagged image: a deny on its url outlives an unban. */
  keepsDeny: boolean;
  post: PostAccessFacts | null;
};

/**
 * A moderator-app hard delete of an image on the url (its row is gone), or a Creator Shop takedown of
 * artwork stored under the url's key. Always a takedown.
 */
export type ModeratorDeleteFacts = { ownerId: number | null; held: boolean };

export type UrlAccessFacts = {
  images: ImageAccessFacts[];
  deletes: ModeratorDeleteFacts[];
  /** `heldUrlSql` for the url; true when it could not be read. Adds to the rows' own `held`. */
  sqlHeld?: boolean;
};

function desiredPostAccess(post: PostAccessFacts | null): CdnAccess {
  if (!post || !post.unpublished || !post.stamped) return 'allow';
  const violation =
    post.versionStatus === ModelStatus.UnpublishedViolation ||
    post.modelStatus === ModelStatus.UnpublishedViolation;
  // Kept by a delete its case still holds, whoever deleted it: denied, not taken down, unless a
  // moderator took down its version or model.
  if (post.pendingDelete) return violation ? 'retract' : 'deny';
  // The owner unpublishing their own post or model is not a takedown, even if a moderator later
  // marks the model as a violation or an earlier moderator unpublish left its reason behind.
  if (post.unpublishedBy === null || post.unpublishedBy === String(post.ownerId)) return 'allow';
  if (post.moderatorReason) return 'retract';
  // Only a moderator can set this status: the unpublish services refuse a reason from anyone else.
  if (violation) return 'retract';
  // Someone other than the owner, with no violation: the ban cascade. Reversible on purpose.
  return 'deny';
}

/**
 * The CDN state one image row asks for. "Human" is read from the moderator activity log, never from
 * `blockedFor`: the scan pipeline writes the same `blockedFor` a moderator does, and a user report
 * can write `CSAM`. The activity must date from this block, and the image must still be Blocked, so
 * a moderator un-block does not read as a takedown.
 */
export function desiredImageAccess(image: ImageAccessFacts): CdnAccess {
  let access: CdnAccess = 'allow';
  if (isHardBlockedImage(image)) {
    const human =
      !!image.blockedAt &&
      !!image.lastTakedownActivityAt &&
      image.lastTakedownActivityAt.getTime() >= image.blockedAt.getTime();
    access = human ? 'retract' : 'deny';
  } else if (image.ingestion === 'Blocked' && image.ownerBanned) {
    // A block its owner could lift themselves: a banned owner no longer can.
    access = 'deny';
  } else if (image.ingestion !== 'Scanned' && image.keptRow) {
    access = 'deny';
  }
  return strongestAccess([access, desiredPostAccess(image.post)]);
}

/**
 * The state for a url shared by several image rows: the strongest any of them asks for, so a
 * takedown wins over a live copy. It is capped at `deny` when any of them is held (a held image is
 * evidence: it stops serving and nothing destructive runs until the hold ends), and when the rows
 * belong to more than one owner, since a retraction deletes what every owner of the url serves.
 */
export function desiredUrlAccess({ images, deletes, sqlHeld }: UrlAccessFacts): CdnAccess {
  const access = strongestAccess([
    ...images.map(desiredImageAccess),
    ...deletes.map((): CdnAccess => 'retract'),
  ]);
  if (access !== 'retract') return access;
  const held = images.some((x) => x.held) || deletes.some((x) => x.held) || sqlHeld === true;
  const owners = new Set([...images.map((x) => x.ownerId), ...deletes.map((x) => x.ownerId)]);
  return held || owners.size > 1 ? 'deny' : 'retract';
}

// ── image server calls ──────────────────────────────────────────────────────────────────────────

export type CdnCall = 'deny' | 'retract' | 'allow';

const CALL_ATTEMPTS = 3;
const CALL_BACKOFF_MS = [500, 2000];
const CALL_TIMEOUT_MS = 5_000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The key the image server knows this url by, or null when it serves no such url. The image server
 * only serves uuid keys and its admin API takes them in lowercase only; legacy rows can hold an
 * external url instead.
 */
export function cdnImageKey(url: string) {
  return UUID.test(url) ? url.toLowerCase() : null;
}

/**
 * `persist` asks the image server to keep the deny until it is lifted, rather than letting it
 * expire. Only a takedown sends it (see `sendTakedownPersist`), and `allow` lifts it like any deny.
 */
type CdnCallOptions = {
  persist?: boolean;
  attempts?: number;
  /** A retraction is held back unsent once this is set; a 429 or a timeout sets it. */
  gate?: RetractionGate;
  /** Runs in the retraction's slot just before it is sent; throwing holds it back unsent. */
  beforeSend?: () => Promise<void>;
  /** What the answer's blob purge belongs to; only a `takedown`'s own urls are sent at once. */
  purgeAs?: PurgeBy;
};

function cdnCallRequest(url: string, call: CdnCall, { persist = false }: CdnCallOptions = {}) {
  const key = cdnImageKey(url);
  if (!key) throw new Error('not an image server key');
  const imageKey = encodeURIComponent(key);
  // The only two endpoints this path calls. Retraction is a flag on invalidate, and the image
  // server applies it to its public variant tier only.
  if (call === 'allow') {
    if (persist) throw new Error('a lift cannot persist');
    return { method: 'DELETE', path: `/admin/deny?imageKey=${imageKey}` } as const;
  }
  return {
    method: 'POST',
    path: `/admin/invalidate?imageKey=${imageKey}${
      call === 'retract' ? '&retractPublicBlobs=true' : ''
    }${persist ? '&persist=true' : ''}`,
  } as const;
}

/** The image server answered 429 to a retraction: it is at its limit and did nothing. */
export class ImageServerBusyError extends RetractionNotDoneError {
  constructor(readonly retryAfter: string | null) {
    super('image server answered 429 (busy)');
    this.name = 'ImageServerBusyError';
  }
}

/** The wait ran out on a retraction. The server does not stop it, so a resend would run it twice. */
export class RetractionTimeoutError extends RetractionNotDoneError {
  constructor(cause: unknown) {
    super('retraction still running at the wait deadline', { cause });
    this.name = 'RetractionTimeoutError';
  }
}

/** The connection failed under a retraction, so whether the server is still running it is unknown. */
export class RetractionConnectionError extends RetractionNotDoneError {
  constructor(cause: unknown) {
    super('connection failed during a retraction', { cause });
    this.name = 'RetractionConnectionError';
  }
}

/** The url claim this run held lapsed or was taken over, so its plan may be stale. */
export class ClaimLostError extends RetractionHeldBackError {
  constructor() {
    super('url claim lost before the retraction was sent');
    this.name = 'ClaimLostError';
  }
}

/** Something came to stand on a hard-deleted url while its retraction waited for a slot. */
export class HardDeleteChangedError extends RetractionHeldBackError {
  constructor() {
    super('the url is no longer free to retract; retraction not sent');
    this.name = 'HardDeleteChangedError';
  }
}

/** A 2xx retraction with a shortfall (`retractionShortfall`): it is retried like a failed one. */
export class RetractionShortfallError extends Error {
  constructor(
    readonly counts: RetractionCounts | null,
    /** The CDN purge after it also answered busy. */
    readonly purgeBusy = false
  ) {
    super('retraction answered 2xx with a shortfall');
    this.name = 'RetractionShortfallError';
  }
}

/** Retraction paths that gave up on a shortfall or a failure, for a person to look at. */
const retractionGaveUpCounter = registerCounterWithLabels({
  name: 'cdn_access_retraction_gave_up_total',
  help: 'Retractions that ran out of attempts, by path and by whether the last try was a shortfall',
  labelNames: ['path', 'reason'] as const,
});

const RETRACTION_PATHS = ['hard-delete', 'takedown', 'deleted-takedown'] as const;
type RetractionPath = (typeof RETRACTION_PATHS)[number];
// Started at 0: a series that first appears at 1 shows no increase, so the first failure would be missed.
for (const path of RETRACTION_PATHS)
  for (const reason of ['shortfall', 'error']) retractionGaveUpCounter.inc({ path, reason }, 0);

export const oldestWaitingGauge = registerGauge({
  name: 'cdn_access_sync_oldest_waiting_since_seconds',
  help: 'Unix time the oldest row left in the CDN access queue was queued, deletions aside; 0 if none',
});
export const lastSyncGauge = registerGauge({
  name: 'cdn_access_sync_last_check_seconds',
  help: 'Unix time this pod last finished a CDN access sync; any pod can run it, so read the newest',
});

function recordSync(oldestWaiting?: Date) {
  oldestWaitingGauge.set(oldestWaiting ? oldestWaiting.getTime() / 1000 : 0);
  lastSyncGauge.set(Date.now() / 1000);
}

function retractionGaveUp(path: RetractionPath, imageKey: string, error: unknown) {
  const shortfall = error instanceof RetractionShortfallError;
  logToAxiom({
    type: 'error',
    name: shortfall ? 'cdn-access-retraction-shortfall-gave-up' : 'cdn-access-retraction-gave-up',
    message: 'retraction ran out of attempts; kept for a human',
    path,
    imageKey,
    error: safeError(error),
    payload: { counts: shortfall ? error.counts : undefined },
  });
  retractionGaveUpCounter.inc({ path, reason: shortfall ? 'shortfall' : 'error' });
}

/** What the image server says a retraction deleted; also read from a 503 partial failure. */
export type PublicBlobRetraction = RetractionCounts & {
  /** Deleted blobs found by their image-key tag. 0 on a fresh delete means untagged blobs or an old server. */
  tagged: number;
  notCovered: number;
  /** The deleted blobs' public urls, for the edge purge. */
  urls: string[];
};

/** Null when the body does not say (`retractionCounts`). */
async function readRetraction(res: Response): Promise<PublicBlobRetraction | null> {
  try {
    const body = (await res.json()) as {
      retracted?: { variant?: string; url?: string }[] | null;
      notCovered?: string[] | null;
    };
    const counts = retractionCounts(body);
    if (!counts) return null;
    return {
      ...counts,
      tagged: (body.retracted ?? []).filter((b) => b.variant === 'tagged').length,
      notCovered: body.notCovered?.length ?? 0,
      urls: retractedBlobUrls(body),
    };
  } catch {
    return null;
  }
}

const isTimeout = (error: unknown) =>
  ['TimeoutError', 'AbortError'].includes((error as Error | undefined)?.name ?? '');

/**
 * Throws unless the image server accepted the call, after `CALL_ATTEMPTS` tries.
 *
 * A retraction sends each attempt in an `inRetractionSlot` slot, and only a non-2xx answer other
 * than 429 is retried. Anything else throws a `RetractionNotDoneError` at once for the caller to
 * leave to its next run: held back unsent, a 429 or a timeout (both set `gate`), or a connection
 * failure. A 429 on any other call throws `ImageServerBusyError` at once too.
 */
export async function callCdnAccess(url: string, call: CdnCall, options: CdnCallOptions = {}) {
  if (!env.IMAGE_CACHER_URL) throw new Error('IMAGE_CACHER_URL is not set');
  if (!env.IMAGE_CACHER_ADMIN_SECRET) throw new Error('IMAGE_CACHER_ADMIN_SECRET is not set');
  const { method, path } = cdnCallRequest(url, call, options);
  const attempts = options.attempts ?? CALL_ATTEMPTS;
  const headers = { 'X-Admin-Secret': env.IMAGE_CACHER_ADMIN_SECRET };

  const retract = call === 'retract';
  const send = () =>
    fetch(`${env.IMAGE_CACHER_URL}${path}`, {
      method,
      headers,
      // Never carry the admin secret across a redirect.
      redirect: 'error',
      signal: AbortSignal.timeout(retract ? IMAGE_CACHER_WAIT_MS : CALL_TIMEOUT_MS),
    });
  const sendRetraction = async () => {
    const res = await inRetractionSlot(async () => {
      await options.beforeSend?.();
      try {
        const res = await send();
        // Inside the slot: the next queued retraction must see the gate the moment this one frees it.
        if (res.status === 429 && options.gate) options.gate.busy = true;
        return res;
      } catch (error) {
        if (isTimeout(error)) {
          if (options.gate) options.gate.busy = true;
          throw new RetractionTimeoutError(error);
        }
        throw new RetractionConnectionError(error);
      }
    }, options.gate);
    if (res === HELD_BACK) throw new RetractionHeldBackError();
    return res;
  };

  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt > 0) await sleep(CALL_BACKOFF_MS[attempt - 1] ?? 2000);
    try {
      const res = retract ? await sendRetraction() : await send();
      if (res.ok) return retract ? await readRetraction(res) : undefined;
      if (res.status === 429) throw new ImageServerBusyError(res.headers.get('retry-after'));
      // A partial failure answers 503 with the counts: still a failure, logged for what it did.
      if (retract) {
        const partial = await readRetraction(res);
        if (partial) {
          const { urls: _urls, ...counts } = partial;
          logToAxiom({
            type: 'warning',
            name: 'cdn-access-retraction-partial',
            message: 'retraction answered an error status with counts',
            imageKey: url,
            status: res.status,
            payload: { counts },
          });
          // Purged here, on every attempt: a later answer cannot name blobs this one deleted.
          await purgeRetractedBlobs(url, partial.urls, options.purgeAs ?? 'takedown');
        }
      }
      lastError = new Error(`image server answered ${res.status}`);
    } catch (error) {
      if (error instanceof RetractionNotDoneError) throw error;
      lastError = error;
    }
  }
  throw lastError;
}

// ── state ───────────────────────────────────────────────────────────────────────────────────────

type StateRow = { url: string; state: 'Denied' | 'Retracted'; lastAssertedAt: Date };

type FactsRow = {
  id: number;
  url: string;
  ingestion: string;
  blockedFor: string | null;
  blockedAt: Date | null;
  lastTakedownActivityAt: Date | null;
  userId: number;
  csamReview: boolean;
  keptRow: boolean;
  ownerBanned: boolean;
  postId: number | null;
  postOwnerId: number | null;
  postUnpublished: boolean | null;
  postStamped: boolean | null;
  postUnpublishedBy: string | null;
  postModeratorReason: boolean | null;
  postPendingDelete: boolean | null;
  postCsamHoldRemoved: boolean | null;
  matureUnderageUnpublish: boolean | null;
  versionStatus: string | null;
  modelStatus: string | null;
};

type DeleteRow = { imageId: number; url: string; userId: number | null; csamReview: boolean };

type ShopArtworkRow = { key: string | null; userId: number | null; inUse: boolean };

/** What a takedown did with its listing's artwork keys: `queued` were recorded; the rest were not. */
export type ShopTakedownArtwork = {
  queued: number;
  unproven: number;
  otherOwner: number;
  inUse: number;
};

/**
 * Records the artwork keys of a listing just taken down, so every later look at those urls sees the
 * takedown, and queues them for the drain: the cosmetic's art and the listing's own cover. It records
 * the keys an issue record attributes to the owner (the cosmetic's creator, or the lister); any
 * others are referred to a moderator. A failed lookup throws once the rest is recorded, so the
 * takedown reports it and a retry records the rest.
 *
 * `JobQueue` is keyed by entity, and a listing has no `EntityType`: it queues as an `Image` under its
 * id negated, which no image has.
 */
export async function recordShopTakedownArtwork(shopItemId: number): Promise<ShopTakedownArtwork> {
  const art = await dbWrite.$queryRaw<ShopArtworkRow[]>`
    WITH art AS (
      SELECT c."data"->>'url' AS stored, ${keyIn(`c."data"->>'url'`)} AS key,
        COALESCE(c."createdById", s."addedById") AS "userId"
      FROM "CosmeticShopItem" s JOIN "Cosmetic" c ON c.id = s."cosmeticId"
      WHERE s.id = ${shopItemId}
      UNION
      SELECT s."meta"->>'coverUrl', ${keyIn(`s."meta"->>'coverUrl'`)}, s."addedById"
      FROM "CosmeticShopItem" s WHERE s.id = ${shopItemId}
    )
    SELECT a.key, a."userId",
      EXISTS (
        SELECT 1 FROM "Cosmetic" c JOIN "CosmeticShopItem" o ON o."cosmeticId" = c.id
        WHERE ${keyIn(`c."data"->>'url'`)} = a.key
          AND o.id <> ${shopItemId} AND NOT o.meta ? 'takedown'
      ) OR EXISTS (
        SELECT 1 FROM "CosmeticShopItem" o
        WHERE ${keyIn(`o."meta"->>'coverUrl'`)} = a.key
          AND o.id <> ${shopItemId} AND NOT o.meta ? 'takedown'
      ) OR EXISTS (
        SELECT 1 FROM "ItemDefinition" d WHERE ${keyIn(`d."imageUrl"`)} = a.key
      ) OR EXISTS (
        SELECT 1 FROM "Image" i WHERE i.url = a.key AND i."userId" IS DISTINCT FROM a."userId"
      ) AS "inUse"
    FROM art a WHERE a.stored IS NOT NULL
  `;

  const result: ShopTakedownArtwork = { queued: 0, unproven: 0, otherOwner: 0, inUse: 0 };
  const proven: { key: string; userId: number }[] = [];
  let lookupFailed = 0;
  for (const row of art) {
    if (row.inUse) result.inUse++;
    else if (row.key === null || row.userId === null) result.unproven++;
    else {
      // Only a record counts: an image row of the owner's is no proof the key was theirs.
      const records = await keyIssueRecords([row.key]).catch(() => null);
      const owner = records?.owners.get(row.key);
      if (!records || records.failed) lookupFailed++;
      if (owner !== undefined && owner !== row.userId) result.otherOwner++;
      else if (owner === undefined || !records || records.failed) result.unproven++;
      else proven.push({ key: row.key, userId: row.userId });
    }
  }

  // One statement: a key is never recorded without being queued.
  await dbWrite.$queryRaw`
    WITH recorded AS (
      INSERT INTO "ImageCdnShopTakedown" (url, "shopItemId", "userId")
      SELECT k, ${shopItemId}::int, o
      FROM unnest(${proven.map((p) => p.key)}::text[], ${proven.map((p) => p.userId)}::int[])
        AS t(k, o)
      ON CONFLICT DO NOTHING
      RETURNING url
    )
    SELECT queue_cdn_access_sync(${-shopItemId}::int, 'Image',
      jsonb_build_object('shopTakedown', true, 'urls', jsonb_agg(url)))::text AS queued
    FROM recorded
    HAVING count(*) > 0
  `;
  // Then every key the listing has recorded, read after that commit: a retry that proves fewer keys,
  // or a takedown running alongside this one, must not leave a recorded key off the queue row.
  await dbWrite.$queryRaw`
    SELECT queue_cdn_access_sync(${-shopItemId}::int, 'Image',
      jsonb_build_object('shopTakedown', true, 'urls', jsonb_agg(url)))::text AS queued
    FROM "ImageCdnShopTakedown" WHERE "shopItemId" = ${shopItemId}
    HAVING count(*) > 0
  `;
  result.queued = proven.length;
  if (result.unproven || result.otherOwner || result.inUse)
    logToAxiom({
      type: 'warning',
      name: 'shop-takedown-artwork-left-serving',
      message: 'takedown artwork referred to a moderator',
      shopItemId,
      ...result,
      lookupFailed,
    });
  if (lookupFailed) throw new Error(`artwork ownership lookup failed for ${lookupFailed} key(s)`);
  return result;
}

const ownerBannedSql = Prisma.sql`EXISTS (
  SELECT 1 FROM "User" ob WHERE ob.id = i."userId" AND ob."bannedAt" IS NOT NULL
)`;
const ownerExemptBlockSql = Prisma.sql`i."blockedFor" = ANY(${[
  ...OWNER_MEDIA_EXEMPT_BLOCKS,
]}::text[])`;

/**
 * Queues the images whose access follows the owner's ban (`desiredImageAccess`) for the sync. Call it
 * after `bannedAt` is committed, for a ban and an unban alike.
 */
export async function queueOwnerBanAccess(userId: number) {
  await dbWrite.$executeRaw`
    SELECT queue_cdn_access_sync(i.id, 'Image', NULL) FROM "Image" i
    WHERE i."userId" = ${userId} AND i.ingestion = 'Blocked'::"ImageIngestionStatus"
      AND ${ownerExemptBlockSql}
  `;
}

/** Banned owners per statement of `countMissingAccessRows`. */
const COUNT_OWNER_BATCH = 2000;

/** `i` has neither an "ImageCdnAccess" row nor a queued sync. */
const missingAccessSql = Prisma.sql`
  NOT EXISTS (SELECT 1 FROM "ImageCdnAccess" a WHERE a.url = i.url)
  AND NOT EXISTS (
    SELECT 1 FROM "JobQueue" q
    WHERE q.type = ${JobQueueType.CdnAccessSync}::"JobQueueType"
      AND q."entityType" = ${EntityType.Image}::"EntityType" AND q."entityId" = i.id
  )`;

/** One bounded statement on the replica: each owner's matching images. */
async function countPerOwner(fromWhere: Prisma.Sql) {
  const [, rows] = await dbRead.$transaction([
    dbRead.$executeRaw`SET LOCAL statement_timeout = '60s'`,
    dbRead.$queryRaw<{ userId: number; images: number }[]>`
      SELECT i."userId", count(*)::int AS images ${fromWhere} GROUP BY i."userId"`,
  ]);
  return rows;
}

/**
 * Counts the blocked images that ask for a deny and have neither an "ImageCdnAccess" row nor a queued
 * sync. Changes nothing. A deny set on the image server directly has no row here, so it counts too.
 * Counted in parts, because one statement over every blocked image outlasts its time limit.
 */
export async function countMissingAccessRows() {
  // The literal lets the planner use "Image_blocked_idx", which leaves out a missing block reason.
  const hard = await countPerOwner(Prisma.sql`
    FROM "Image" i
    WHERE i.ingestion = 'Blocked'::"ImageIngestionStatus" AND i."blockedFor" <> 'AiNotVerified'
      AND ${ownerExemptBlockSql} IS NOT TRUE AND ${missingAccessSql}`);

  const exempt: typeof hard = [];
  // By a list of owners, not a range of user ids: for a range the planner reads every blocked image.
  for (let after = 0; ; ) {
    const owners = await dbRead.$queryRaw<{ id: number }[]>`
      SELECT id FROM "User" WHERE "bannedAt" IS NOT NULL AND id > ${after}
      ORDER BY id LIMIT ${COUNT_OWNER_BATCH}`;
    if (!owners.length) break;
    after = owners[owners.length - 1].id;
    exempt.push(
      ...(await countPerOwner(Prisma.sql`
        FROM "Image" i
        WHERE i."userId" = ANY(${owners.map((owner) => owner.id)}::int[])
          AND i.ingestion = 'Blocked'::"ImageIngestionStatus"
          AND ${ownerExemptBlockSql} AND ${missingAccessSql}`))
    );
  }

  // No index serves this part and it can outlast its limit: null then, never a zero.
  const noReason = await countPerOwner(Prisma.sql`
    FROM "Image" i
    WHERE i.ingestion = 'Blocked'::"ImageIngestionStatus" AND i."blockedFor" IS NULL
      AND ${missingAccessSql}`).catch((error: unknown) => {
    logToAxiom({
      type: 'warning',
      name: 'cdn-access-missing-rows-no-reason-failed',
      message: 'the count of images blocked without a reason failed',
      error: safeError(error),
    });
    return null;
  });

  const images = (rows: typeof hard) => rows.reduce((sum, row) => sum + row.images, 0);
  return {
    blocked: images(hard),
    ownerBanned: images(exempt),
    noReason: noReason && images(noReason),
    owners: new Set([...hard, ...exempt, ...(noReason ?? [])].map((row) => row.userId)).size,
  };
}

/**
 * Of these owner-exempt blocks, the images flagged for review, listed on a report or whose owner is
 * named on one, sent and covered or not. A failed lookup keeps them all: that only leaves a deny in place.
 */
async function denyKept(images: { id: number; userId: number; csamReview: boolean }[]) {
  if (!images.length) return new Set<number>();
  try {
    const rows = await dbWrite.$queryRaw<{ id: number }[]>`
      SELECT x.id
      FROM unnest(${images.map((x) => x.id)}::int[], ${images.map((x) => x.userId)}::int[])
        AS x(id, "userId")
      WHERE ${Prisma.raw(ownerReportedText('x."userId"'))}
        OR EXISTS (SELECT 1 FROM "CsamReportListedImage" li WHERE li."imageIdNum" = x.id)
    `;
    return new Set([
      ...rows.map((r) => r.id),
      ...images.filter((x) => x.csamReview).map((x) => x.id),
    ]);
  } catch (error) {
    logToAxiom({
      type: 'error',
      name: 'cdn-access-deny-kept-lookup',
      message: 'report lookup failed; keeping every deny in place',
      error: safeError(error),
    });
    return new Set(images.map((x) => x.id));
  }
}

/** Every image row and takedown on these urls, with what `desiredUrlAccess` needs. Reads the primary. */
async function loadFacts(urls: string[]) {
  const byUrl = new Map<string, UrlAccessFacts>();
  if (!urls.length) return byUrl;
  const [rows, deleteRows, shopRows] = await Promise.all([
    dbWrite.$queryRaw<FactsRow[]>`
      SELECT
        i.id, i.url, i."userId", i.ingestion::text AS ingestion, i."blockedFor",
        i."needsReview" IS NOT DISTINCT FROM 'csam' AS "csamReview",
        ${scanKeepsRowSql('i')} AS "keptRow",
        ${ownerBannedSql} AS "ownerBanned",
        q."createdAt" AS "blockedAt",
        ma."lastActedAt" AS "lastTakedownActivityAt",
        p.id AS "postId",
        p."userId" AS "postOwnerId",
        p."publishedAt" IS NULL AS "postUnpublished",
        p.metadata ? 'unpublishedAt' AS "postStamped",
        p.metadata->>'unpublishedBy' AS "postUnpublishedBy",
        p.metadata ? 'unpublishedReason' AS "postModeratorReason",
        p.metadata->>'unpublishedReason' = ${POST_PENDING_DELETE_REASON} AS "postPendingDelete",
        ${Prisma.raw(postCsamHoldRemovedText('p.metadata'))} AS "postCsamHoldRemoved",
        (mv.meta->>'unpublishedReason' = ${MATURE_UNDERAGE_REASON}
          OR mo.meta->>'unpublishedReason' = ${MATURE_UNDERAGE_REASON}) AS "matureUnderageUnpublish",
        mv.status::text AS "versionStatus",
        mo.status::text AS "modelStatus"
      FROM "Image" i
      LEFT JOIN "JobQueue" q
        ON q."entityType" = 'Image' AND q."entityId" = i.id
        AND q.type = ${JobQueueType.BlockedImageDelete}::"JobQueueType"
      LEFT JOIN LATERAL (
        SELECT MAX(m."createdAt") AS "lastActedAt"
        FROM "ModActivity" m
        WHERE m."entityType" = 'image' AND m."entityId" = i.id
          AND m.activity = ANY(${[...MODERATOR_TAKEDOWN_ACTIVITIES]}::text[])
      ) ma ON true
      LEFT JOIN "Post" p ON p.id = i."postId"
      LEFT JOIN "ModelVersion" mv ON mv.id = p."modelVersionId"
      LEFT JOIN "Model" mo ON mo.id = mv."modelId"
      WHERE i.url = ANY(${urls})
    `,
    dbWrite.$queryRaw<DeleteRow[]>`
      SELECT "imageId", url, "userId", "csamReview"
      FROM "ImageCdnModeratorDelete" WHERE url = ANY(${urls})
    `,
    dbWrite.$queryRaw<{ url: string; userId: number | null }[]>`
      SELECT url, "userId" FROM "ImageCdnShopTakedown" WHERE url = ANY(${urls})
    `,
  ]);
  const [holds, coverage, sqlHeld, keepsDeny] = await Promise.all([
    ownerHolds([
      ...rows.map((r) => r.userId),
      ...[...deleteRows, ...shopRows].flatMap((r) => (r.userId === null ? [] : [r.userId])),
    ]),
    reportCoverage([
      ...rows.map((r) => ({ imageId: r.id, userId: r.userId })),
      ...deleteRows.flatMap((r) =>
        r.userId === null ? [] : [{ imageId: r.imageId, userId: r.userId }]
      ),
    ]),
    heldUrls(urls),
    denyKept(rows.filter((r) => r.ingestion === 'Blocked' && isOwnerExemptBlock(r.blockedFor))),
  ]);
  const { covered } = coverage;
  const entry = (url: string) => {
    let facts = byUrl.get(url);
    if (!facts) byUrl.set(url, (facts = { images: [], deletes: [] }));
    return facts;
  };
  for (const row of rows) {
    entry(row.url).images.push({
      ownerId: row.userId,
      ingestion: row.ingestion,
      blockedFor: row.blockedFor,
      blockedAt: row.blockedAt,
      lastTakedownActivityAt: row.lastTakedownActivityAt,
      keptRow: row.keptRow,
      ownerBanned: row.ownerBanned,
      keepsDeny: keepsDeny.has(row.id),
      held:
        row.csamReview ||
        holds.held(row.userId) ||
        (!covered(row.id, row.userId) &&
          (holds.reported(row.userId) ||
            !!row.postCsamHoldRemoved ||
            !!row.matureUnderageUnpublish)),
      post:
        row.postId === null
          ? null
          : {
              ownerId: row.postOwnerId as number,
              unpublished: !!row.postUnpublished,
              stamped: !!row.postStamped,
              unpublishedBy: row.postUnpublishedBy,
              moderatorReason: !!row.postModeratorReason,
              pendingDelete: !!row.postPendingDelete,
              versionStatus: row.versionStatus,
              modelStatus: row.modelStatus,
            },
    });
  }
  for (const row of deleteRows)
    entry(row.url).deletes.push({
      ownerId: row.userId,
      // A delete that does not say whose image it was cannot be checked for a hold.
      held:
        row.userId === null ||
        holds.held(row.userId) ||
        (!covered(row.imageId, row.userId) && (row.csamReview || holds.reported(row.userId))),
    });
  // The delete rule with no image a report could cover: a reported owner holds.
  for (const row of shopRows)
    entry(row.url).deletes.push({
      ownerId: row.userId,
      held: row.userId === null || holds.held(row.userId) || holds.reported(row.userId),
    });
  // Shadow read: the predicate only ever adds a hold here, until the two are shown to agree. A hold
  // leg added to the rows above belongs in heldUrlSql too, or every url it holds logs a parity line.
  const compare = sqlHeld.ok && !holds.failed && !coverage.failed;
  for (const [url, facts] of byUrl) {
    facts.sqlHeld = sqlHeld.held(url);
    if (!compare) continue;
    const tsHeld = facts.images.some((x) => x.held) || facts.deletes.some((x) => x.held);
    if (tsHeld !== facts.sqlHeld)
      logToAxiom({
        type: 'error',
        name: 'cdn-access-held-parity',
        message: 'held differs between loadFacts and heldUrlSql',
        payload: { urlHash: createHash('sha256').update(url).digest('hex').slice(0, 16), tsHeld },
      });
  }
  return byUrl;
}

/** `heldUrlSql` per url. A failed read holds every url and logs one line. */
async function heldUrls(urls: string[]): Promise<{ ok: boolean; held: (url: string) => boolean }> {
  try {
    const rows = await dbWrite.$queryRaw<{ url: string; held: boolean }[]>`
      SELECT u."url", ${Prisma.raw(heldUrlSql('u."url"'))} AS held
      FROM unnest(${urls}::text[]) AS u("url")
    `;
    const held = new Set(rows.filter((r) => r.held !== false).map((r) => r.url));
    return { ok: true, held: (url) => held.has(url) };
  } catch (error) {
    logToAxiom({
      type: 'error',
      name: 'cdn-access-held-predicate-failed',
      message: 'heldUrlSql lookup failed; treating every url as held',
      error: safeError(error),
    });
    return { ok: false, held: () => true };
  }
}

async function loadState(urls: string[]) {
  if (!urls.length) return new Map<string, StateRow>();
  const rows = await dbWrite.$queryRaw<StateRow[]>`
    SELECT url, state, "lastAssertedAt" FROM "ImageCdnAccess" WHERE url = ANY(${urls})
  `;
  return new Map(rows.map((r) => [r.url, r]));
}

/** The urls among `urls` the image server has been told to deny or retract. */
export async function cdnStateUrls(urls: string[]) {
  return new Set((await loadState(urls)).keys());
}

/** The `CsamReport.details` key written once a sent report's evidence copy has been verified. */
export const EVIDENCE_VERIFIED_KEY = VERIFIED_KEY;

/**
 * Which images a sent report with a verified evidence copy covers: it names the image's owner and
 * lists the image's id. A report releases only the images it covers, one with no image list covers
 * nothing, and a failed lookup covers nothing.
 */
async function reportCoverage(
  images: { imageId: number; userId: number }[]
): Promise<{ failed: boolean; covered: (imageId: number, userId: number) => boolean }> {
  const none = () => false;
  if (!images.length) return { failed: false, covered: none };
  try {
    const rows = await dbWrite.$queryRaw<{ imageId: number; userId: number }[]>`
      SELECT x."imageId", x."userId"
      FROM unnest(${images.map((x) => x.imageId)}::int[], ${images.map((x) => x.userId)}::int[])
        AS x("imageId", "userId")
      WHERE ${Prisma.raw(imageCoveredText('x."imageId"', 'x."userId"'))}
    `;
    const keys = new Set(rows.map((r) => `${r.imageId}:${r.userId}`));
    return { failed: false, covered: (imageId, userId) => keys.has(`${imageId}:${userId}`) };
  } catch (error) {
    logToAxiom({
      type: 'error',
      name: 'cdn-access-coverage-lookup',
      message: 'report coverage lookup failed; treating every image as uncovered',
      error: safeError(error),
    });
    return { failed: true, covered: none };
  }
}

type OwnerHolds = {
  /** Named on a CSAM report that is unsent, or sent without a verified evidence copy. */
  held: (userId: number) => boolean;
  /** Named on any CSAM report. */
  reported: (userId: number) => boolean;
  /** The lookup failed, so `held` and `reported` hold everyone. */
  failed: boolean;
};

/**
 * The hold standing of these users. A failed lookup holds everyone and releases no one: a hold only
 * ever caps a retraction at a deny, so failing closed costs nothing that cannot be redone.
 */
async function ownerHolds(userIds: number[]): Promise<OwnerHolds> {
  const ids = [...new Set(userIds)];
  const none = () => false;
  if (!ids.length) return { held: none, reported: none, failed: false };
  try {
    const rows = await dbWrite.$queryRaw<{ id: number; held: boolean; reported: boolean }[]>`
      SELECT u.id,
        ${Prisma.raw(ownerHeldText('u."id"'))} AS held,
        ${Prisma.raw(ownerReportedText('u."id"'))} AS reported
      FROM unnest(${ids}::int[]) AS u(id)
    `;
    const set = (key: 'held' | 'reported') => {
      const s = new Set(rows.filter((r) => r[key]).map((r) => r.id));
      return (userId: number) => s.has(userId);
    };
    return { held: set('held'), reported: set('reported'), failed: false };
  } catch (error) {
    logToAxiom({
      type: 'error',
      name: 'cdn-access-hold-lookup',
      message: 'owner report lookup failed; treating every owner as held',
      error: safeError(error),
    });
    return { held: () => true, reported: () => true, failed: true };
  }
}

/** The call that moves `current` to `desired`, or null when nothing needs to change. */
export function plannedCall(
  desired: CdnAccess,
  current: StateRow['state'] | undefined,
  { takedown = false }: { takedown?: boolean } = {}
): CdnCall | null {
  if (desired === 'retract') {
    if (current === 'Retracted') return null;
    // 🔴 A deny is never upgraded on its own: the hold that capped it may sit on a row since deleted,
    // which nothing here can see any more. Only a moderator delete or shop takedown on the url, or
    // this path's own deferral of a retraction past its per-run cap, retracts a denied url. Do not
    // restore the automatic upgrade.
    if (current === 'Denied' && !takedown) return null;
    return 'retract';
  }
  if (desired === 'deny') return current ? null : 'deny';
  return current ? 'allow' : null;
}

/**
 * The call a url needs, or null. A url with no image rows and no moderator delete was deleted
 * through the normal path, which invalidates on its own; whatever was asserted earlier stays until
 * the reconciler drops it.
 */
function callFor(
  url: string,
  facts: UrlAccessFacts | undefined,
  current: StateRow | undefined,
  { deferred = false }: { deferred?: boolean } = {}
) {
  if (!cdnImageKey(url)) return null;
  if (!facts || (!facts.images.length && !facts.deletes.length)) return null;
  const call = plannedCall(desiredUrlAccess(facts), current?.state, {
    takedown: facts.deletes.length > 0 || deferred,
  });
  return call === 'allow' && facts.images.some((x) => x.keepsDeny) ? null : call;
}

async function applyCall(
  url: string,
  call: CdnCall,
  gate: RetractionGate,
  claim: UrlClaim,
  purgeAs: PurgeBy = 'takedown'
) {
  const retraction = await callCdnAccess(url, call, { gate, beforeSend: claim.renew, purgeAs });
  if (call === 'allow') {
    await dbWrite.$executeRaw`DELETE FROM "ImageCdnAccess" WHERE url = ${url}`;
    return;
  }
  const state = call === 'retract' ? 'Retracted' : 'Denied';
  await dbWrite.$executeRaw`
    INSERT INTO "ImageCdnAccess" (url, state, "deniedAt", "retractedAt", "lastAssertedAt")
    -- Both stamps from one expression, so an outright retraction has them equal; an upgrade keeps the
    -- earlier deny time on conflict. The retracted-media reads tell the two apart by that equality.
    VALUES (${url}, ${state}, timezone('UTC', now()),
      CASE WHEN ${call === 'retract'}::boolean THEN timezone('UTC', now()) END, now())
    ON CONFLICT (url) DO UPDATE SET
      state = EXCLUDED.state,
      "retractedAt" = COALESCE(EXCLUDED."retractedAt", "ImageCdnAccess"."retractedAt"),
      "lastAssertedAt" = now()
  `;
  // After the state is recorded: the takedown stands whether or not this lands.
  if (call === 'retract') {
    const mark = purgeAs === 'retention' ? { retention: true as const } : {};
    await sendTakedownPersistOrRetry(url, { retract: false, purgeEdge: true, ...mark });
    if (retraction?.urls.length) await purgeRetractedBlobs(url, retraction.urls, purgeAs);
    if (retractionShortfall(retraction ?? null))
      await queueRetractionResend(url, retraction ?? null, mark);
  }
}

/** Whether the sync would retract `url` now: no hold and one owner, as `desiredUrlAccess` decides. */
async function stillRetracts(url: string) {
  const facts = (await loadFacts([url])).get(url);
  return !!facts && desiredUrlAccess(facts) === 'retract';
}

/** A takedown retraction with a shortfall: the deny stands, and the retry sends it again. Never throws. */
async function queueRetractionResend(
  url: string,
  retraction: PublicBlobRetraction | null,
  mark: Pick<TakedownPersistRetry, 'retention'>
) {
  const { urls: _urls, ...counts } = retraction ?? {};
  logToAxiom({
    type: 'error',
    name: 'cdn-access-takedown-retract-shortfall',
    message: 'takedown retraction answered with a shortfall; queued to send again',
    imageKey: url,
    payload: { counts: retraction ? counts : null },
  });
  const imageId = await imagesOnUrl(url).then(
    (found) => found.imageIds[0],
    () => undefined
  );
  await queueTakedownPersistRetry({
    imageId,
    url,
    retract: true,
    purgeEdge: true,
    resendRetraction: true,
    ...mark,
  });
}

type UrlClaim = {
  /** Extends the claim, or throws `ClaimLostError` when another run has taken the url since. */
  renew: () => Promise<void>;
};

/**
 * One writer per url at a time: a slower run must not apply a stale plan over a newer one, on the
 * image server or in the state table. Returns `{ claimed: false }` when another run holds it.
 *
 * A retraction renews the claim in its slot just before it is sent (`beforeSend`), so a plan whose
 * claim lapsed while it waited for a slot is never sent. The 5 minutes then has to cover only the
 * longest stretch between renewals: a `RETRACTION_SLOT_WAIT_MS` slot wait before the first, an
 * `IMAGE_CACHER_WAIT_MS` request plus backoff and the next slot wait between attempts, and after the
 * last the request, its persist (`CALL_ATTEMPTS` x `CALL_TIMEOUT_MS` plus backoff) and the CDN
 * purges (`purgeUrlsOrThrow`'s per-batch bound and its spacing, for the image host urls and the deleted blobs, once per
 * host if those cannot be queued).
 * Raise the claim TTL if those add up to more than it.
 */
async function withUrlClaim<T>(
  url: string,
  fn: (claim: UrlClaim) => Promise<T>
): Promise<{ claimed: false } | { claimed: true; value: T }> {
  const token = randomUUID();
  const claimed = await dbWrite.$executeRaw`
    INSERT INTO "ImageCdnAccessClaim" (url, token, "claimedUntil")
    VALUES (${url}, ${token}, now() + interval '5 minutes')
    ON CONFLICT (url) DO UPDATE
      SET token = EXCLUDED.token, "claimedUntil" = EXCLUDED."claimedUntil"
      WHERE "ImageCdnAccessClaim"."claimedUntil" < now()
  `;
  if (!claimed) return { claimed: false };
  const renew = async () => {
    const renewed = await dbWrite.$executeRaw`
      UPDATE "ImageCdnAccessClaim" SET "claimedUntil" = now() + interval '5 minutes'
      WHERE url = ${url} AND token = ${token}
    `;
    if (!renewed) throw new ClaimLostError();
  };
  try {
    return { claimed: true, value: await fn({ renew }) };
  } finally {
    await dbWrite.$executeRaw`
      DELETE FROM "ImageCdnAccessClaim" WHERE url = ${url} AND token = ${token}
    `;
  }
}

// ── takedown persist ────────────────────────────────────────────────────────────────────────────

export type TakedownPersistRetry = {
  url: string;
  /** Resend the retraction too: the request that failed carried both. */
  retract: boolean;
  /** Purge the url's CDN entries afterwards. */
  purgeEdge: boolean;
  /**
   * A takedown retraction answered with a shortfall: resent while the url is still Retracted, not
   * only once it is gone (see `retryTakedownPersist`).
   */
  resendRetraction?: boolean;
  /** A retention delete's: after the others, and its blob purge is queued as one. */
  retention?: true;
};
type PersistOptions = Omit<TakedownPersistRetry, 'url'>;
/** The retry row as stored. Absent fields read as a fresh row: no attempts yet, due now. */
type PersistRetryRow = TakedownPersistRetry & {
  /** Failures counted against `PERSIST_RETRY_MAX_ATTEMPTS`. */
  attempts?: number;
  /** Every backoff, counted or not; it picks the next wait. */
  backoffs?: number;
  /** ISO time before which the retry leaves the row alone. */
  nextAttemptAt?: string;
  /** Set when the attempts ran out: the row stays, unselected, for a human to look at. */
  gaveUpAt?: string;
  /** Written by `reserveTakedownRetractions`; cleared when its delete settles. */
  reservation?: string;
  /** What a row reserved over owed before (its own `retract` and schedule), handed back on settle. */
  reservedOver?: { retract?: boolean; purgeEdge?: boolean; nextAttemptAt?: string };
  /**
   * The persist landed and only the CDN purge is still owed: set when the purge is rate limited, and
   * kept through later failures. A newly queued failure or a reservation for a delete clears it.
   */
  purgeOnly?: boolean;
};
type UrlImage = { id: number | null; name: string | null; type: MediaType | null };

const PERSIST_RETRY_BATCH = 100;

async function imagesOnUrl(url: string) {
  const [images, deletes, shopTakedowns] = await Promise.all([
    dbWrite.$queryRaw<(UrlImage & { id: number })[]>`
      SELECT id, name, type::text AS type FROM "Image" WHERE url = ${url}`,
    dbWrite.$queryRaw<{ id: number }[]>`
      SELECT "imageId" AS id FROM "ImageCdnModeratorDelete" WHERE url = ${url}`,
    // A shop takedown has no image: its retry is keyed by its own row id, negated.
    dbWrite.$queryRaw<{ id: number }[]>`
      SELECT -id AS id FROM "ImageCdnShopTakedown" WHERE url = ${url}`,
  ]);
  return {
    // A moderator delete's row is gone, so only its key and id are left to name it by.
    images: [...images, ...deletes.map(({ id }) => ({ id, name: null, type: null }))],
    imageIds: uniq([...images, ...deletes, ...shopTakedowns].map((x) => x.id)),
  };
}

/**
 * Makes a takedown's deny persistent, then purges the url's cached copies from the CDN: a redirect
 * cached there before the deny would otherwise keep resolving until it expires. Throws on failure,
 * and with `RetractionShortfallError` after the purge when a retraction it carried fell short.
 */
async function sendTakedownPersist(
  url: string,
  { retract, purgeEdge, purgeOnly }: PersistOptions & { purgeOnly?: boolean },
  images: UrlImage[],
  retraction?: Pick<CdnCallOptions, 'gate' | 'beforeSend' | 'purgeAs'>
) {
  let answer: PublicBlobRetraction | null | undefined;
  if (!purgeOnly) {
    answer = await callCdnAccess(url, retract ? 'retract' : 'deny', {
      persist: true,
      ...retraction,
    });
    // Whatever `purgeEdge` says: only this answer names the deleted blobs, so a retry cannot purge them.
    // shortcut: outside the retry's `PurgeBudget`, bounded by the retraction slots; count it there if
    // purges start meeting 429s.
    if (answer?.urls.length)
      await purgeRetractedBlobs(url, answer.urls, retraction?.purgeAs ?? 'takedown');
  }
  const short = retract && !purgeOnly && retractionShortfall(answer ?? null);
  if (purgeEdge) {
    const targets = images.length ? images : [{ id: null, name: null, type: null }];
    try {
      await purgeUrlsOrThrow(
        uniq(
          targets.flatMap(({ id, name, type }) => getImageEdgePurgeUrls({ url, id, name, type }))
        )
      );
    } catch (error) {
      noteEdgePurgeBusy(error);
      // A shortfall outranks any failed purge: a busy purge's retry would resend only the purge.
      if (short)
        throw new RetractionShortfallError(
          answer ?? null,
          error instanceof CloudflarePurgeBusyError
        );
      throw error;
    }
  }
  if (short) throw new RetractionShortfallError(answer ?? null);
}

/**
 * Never throws: it runs after the takedown has been applied, and must not undo or fail it. A
 * failure is logged and queued for `retryTakedownPersists`.
 */
export async function sendTakedownPersistOrRetry(
  url: string,
  options: PersistOptions,
  { imageId }: { imageId?: number } = {}
) {
  let imageIds: number[] = imageId === undefined ? [] : [imageId];
  try {
    const found = await imagesOnUrl(url);
    imageIds = uniq([...imageIds, ...found.imageIds]);
    await sendTakedownPersist(url, options, found.images);
  } catch (error) {
    logToAxiom({
      type: 'warning',
      name: 'takedown-persist-failed',
      message: 'takedown persist failed; queued for retry',
      imageIds,
      imageKey: url,
      error: safeError(error),
    });
    await queueTakedownPersistRetry({ imageId: imageIds[0], url, ...options });
  }
}

/** Logs once that a new failure or reservation brought back a row the retry had given up on. */
async function logRevivedRetries(imageIds: number[]) {
  if (!imageIds.length) return;
  const revived = await dbWrite.$queryRaw<{ entityId: number }[]>`
    SELECT "entityId" FROM "JobQueue"
    WHERE type::text = ${JobQueueType.ImageCdnPersistRetry}
      AND "entityId" = ANY(${imageIds}::int[])
      AND data->>'gaveUpAt' IS NOT NULL
  `.catch(() => []);
  if (revived.length)
    logToAxiom({
      type: 'info',
      name: 'takedown-persist-retry-revived',
      message: 'a new takedown event restarted retries that had run out of attempts',
      imageIds: revived.map((r) => r.entityId),
    });
}

/**
 * Queues the retry. A row already queued for the image is merged into, not replaced: it keeps a
 * retraction or an edge purge it already owed (`retract`/`purgeEdge` are OR-ed), and a new event
 * restarts its attempts (clearing `gaveUpAt`) and makes it due now. One exception: a row another
 * delete has reserved keeps its reservation and lease, so it is not sent while that delete's own
 * retraction may still be in flight; the new obligation goes into its `reservedOver`, due now, so
 * that delete's settle hands it back instead of removing the row with it. `settles` names the
 * reservation this failure belongs to, which is released instead.
 *
 * Returns whether the row was written. 🔴 Must tolerate the enum label not existing: on a database
 * without it the insert fails, is logged, and this returns false.
 */
export async function queueTakedownPersistRetry({
  imageId,
  settles,
  ...data
}: TakedownPersistRetry & { imageId: number | undefined; settles?: string }): Promise<boolean> {
  try {
    if (imageId === undefined) throw new Error('no image id for this url');
    await logRevivedRetries([imageId]);
    await dbWrite.$executeRaw`
      INSERT INTO "JobQueue" ("entityId", "entityType", "type", "data")
      VALUES (${imageId}, ${EntityType.Image}::"EntityType",
              ${JobQueueType.ImageCdnPersistRetry}::"JobQueueType", ${JSON.stringify(data)}::jsonb)
      ON CONFLICT ("entityType", "entityId", "type") DO UPDATE SET data =
        (COALESCE("JobQueue".data, '{}'::jsonb)
          - 'attempts' - 'backoffs' - 'gaveUpAt' - 'nextAttemptAt' - 'reservation' - 'reservedOver'
          - 'purgeOnly' - 'retention')
        || (EXCLUDED.data - 'retention')
        -- A retention delete's only while everything queued for the image is.
        || CASE WHEN "JobQueue".data->'retention' = 'true'::jsonb
            AND EXCLUDED.data->'retention' = 'true'::jsonb
          THEN '{"retention": true}'::jsonb ELSE '{}'::jsonb END
        || jsonb_build_object(
          'retract', COALESCE(("JobQueue".data->>'retract')::boolean, false)
            OR COALESCE((EXCLUDED.data->>'retract')::boolean, false),
          'purgeEdge', COALESCE(("JobQueue".data->>'purgeEdge')::boolean, false)
            OR COALESCE((EXCLUDED.data->>'purgeEdge')::boolean, false))
        || CASE
          WHEN "JobQueue".data->>'reservation' IS NOT NULL
            AND "JobQueue".data->>'reservation' IS DISTINCT FROM ${settles ?? null}::text
          THEN jsonb_strip_nulls(jsonb_build_object(
            'reservation', "JobQueue".data->'reservation',
            'nextAttemptAt', "JobQueue".data->'nextAttemptAt',
            'reservedOver', (COALESCE("JobQueue".data->'reservedOver', '{}'::jsonb) - 'nextAttemptAt')
              || jsonb_build_object(
                'retract', COALESCE(("JobQueue".data->'reservedOver'->>'retract')::boolean, false)
                  OR COALESCE((EXCLUDED.data->>'retract')::boolean, false),
                'purgeEdge', COALESCE(("JobQueue".data->'reservedOver'->>'purgeEdge')::boolean, false)
                  OR COALESCE((EXCLUDED.data->>'purgeEdge')::boolean, false))))
          ELSE '{}'::jsonb
        END
    `;
    return true;
  } catch (error) {
    logToAxiom({
      type: 'error',
      name: 'takedown-persist-retry-not-queued',
      message: 'takedown persist retry was not queued',
      imageId,
      imageKey: data.url,
      error: safeError(error),
    });
    return false;
  }
}

/** Minutes before the nth further attempt; every attempt after the last listed waits the last. */
const PERSIST_RETRY_BACKOFF_MIN = [1, 5, 15, 60];
export const PERSIST_RETRY_MAX_ATTEMPTS = 24;

const persistRetryDue = (attempts: number, now: number) =>
  new Date(now + (PERSIST_RETRY_BACKOFF_MIN[attempts - 1] ?? 60) * 60_000).toISOString();

/** Long enough to outlast a chunk of retracting deletes and their persist, well inside a run. */
export const TAKEDOWN_RESERVATION_LEASE_MS = 30 * 60 * 1000;

/**
 * Leaves a retraction for the takedown retry before the hard delete it belongs to, so a run that
 * dies between deleting the rows and queueing their failures still leaves each retraction queued.
 * The row is not due for `leaseMs`; the run settles it sooner (`settleTakedownReservations`, or a
 * failure's own retry row replaces it). Only urls the image server serves are reserved; returns
 * null when there were none. Throws when the rows cannot be written: the caller must then not
 * hard-delete those images.
 */
export async function reserveTakedownRetractions(
  rows: { id: number; url: string | null | undefined }[],
  { leaseMs = TAKEDOWN_RESERVATION_LEASE_MS } = {}
) {
  const served = rows.filter((r) => r.url && cdnImageKey(r.url));
  if (!served.length) return null;
  const reservation = randomUUID();
  const nextAttemptAt = new Date(Date.now() + leaseMs).toISOString();
  const entries = served.map(({ id, url }) => ({
    id,
    data: { url, retract: true, purgeEdge: false, nextAttemptAt, reservation },
  }));
  await logRevivedRetries(served.map((r) => r.id));
  // A row already queued for the image takes this reservation's token and lease, so the per-minute
  // retry cannot send it while this delete's retraction is in flight, and settling finds it. What it
  // owed before is kept in `reservedOver` (its own `retract` and schedule) for settling to hand back;
  // a leftover reservation from a run that died owed nothing else, so it gets none. A new
  // reservation is a new event: attempts restart and a given-up row is revived.
  await dbWrite.$executeRaw`
    INSERT INTO "JobQueue" ("entityId", "entityType", "type", "data")
    SELECT (e->>'id')::int, ${EntityType.Image}::"EntityType",
           ${JobQueueType.ImageCdnPersistRetry}::"JobQueueType", e->'data'
    FROM jsonb_array_elements(${JSON.stringify(entries)}::jsonb) AS e
    ON CONFLICT ("entityType", "entityId", "type") DO UPDATE SET data =
      (COALESCE("JobQueue".data, '{}'::jsonb) - 'attempts' - 'backoffs' - 'gaveUpAt' - 'purgeOnly'
        - 'retention')
      || jsonb_build_object(
        'url', EXCLUDED.data->'url',
        'retract', true,
        'nextAttemptAt', EXCLUDED.data->'nextAttemptAt',
        'reservation', EXCLUDED.data->'reservation')
      || jsonb_strip_nulls(jsonb_build_object('reservedOver',
        CASE
          WHEN "JobQueue".data->>'reservation' IS NOT NULL THEN "JobQueue".data->'reservedOver'
          ELSE jsonb_strip_nulls(jsonb_build_object(
            'retract', COALESCE(("JobQueue".data->>'retract')::boolean, false),
            'nextAttemptAt', "JobQueue".data->'nextAttemptAt'))
        END))
  `;
  return reservation;
}

/**
 * Releases the reservations of these images that still carry `reservation`, once their delete
 * settled: retracted, nothing to retract, or the delete kept the image. A reservation of its own is
 * removed; one with a `reservedOver` (made over an existing retry, or merged into by another
 * delete's failure since) gives the row back what it owes there: its `retract`, edge purge and
 * schedule.
 */
export async function settleTakedownReservations(imageIds: number[], reservation: string) {
  if (!imageIds.length) return;
  const mine = Prisma.sql`
    type::text = ${JobQueueType.ImageCdnPersistRetry}
    AND "entityType" = ${EntityType.Image}::"EntityType"
    AND "entityId" = ANY(${imageIds}::int[])
    AND data->>'reservation' = ${reservation}
  `;
  await dbWrite.$executeRaw`
    DELETE FROM "JobQueue" WHERE ${mine} AND data->'reservedOver' IS NULL
  `;
  await dbWrite.$executeRaw`
    UPDATE "JobQueue" SET data =
      (data - 'reservation' - 'reservedOver' - 'nextAttemptAt' - 'retract')
      || jsonb_build_object(
        'retract', COALESCE((data->'reservedOver'->>'retract')::boolean, false),
        'purgeEdge', COALESCE((data->>'purgeEdge')::boolean, false)
          OR COALESCE((data->'reservedOver'->>'purgeEdge')::boolean, false))
      || jsonb_strip_nulls(jsonb_build_object('nextAttemptAt', data->'reservedOver'->'nextAttemptAt'))
    WHERE ${mine} AND data->'reservedOver' IS NOT NULL
  `;
}

type RetryTotals = {
  queued: number;
  sent: number;
  skipped: number;
  failed: number;
  busy: number;
  throttled: number;
  gaveUp: number;
};

/**
 * Works the persist retry queue. Deny-only rows and rows that resend a retraction are selected and
 * run separately, so retractions the image server is holding back never take a deny's place. In each,
 * and in the CDN purge budget, retention deletes share as `splitTurns` says.
 *
 * Each due row gets one attempt per run. Sent or no longer a takedown (a url lifted since: persisting
 * it would deny a restored image): the row is removed. Held back unsent by the run's gate, a full
 * limiter, or the run's CDN purge budget (`CDN_ACCESS_SYNC_MAX_RETRACTS_PER_RUN` purging rows, none
 * after the CDN reports busy): the row is left as it is. Anything else waits out a backoff (1, 5, 15, 60 minutes, then
 * hourly); a timeout, a connection failure or an error status also spends one of
 * `PERSIST_RETRY_MAX_ATTEMPTS` attempts, a 429 or a lost url claim does not. Out of attempts, the row
 * is marked given up, logged as an error and kept for a human.
 */
export async function retryTakedownPersists({ limit = PERSIST_RETRY_BATCH } = {}) {
  const totals: RetryTotals = {
    queued: 0,
    sent: 0,
    skipped: 0,
    failed: 0,
    busy: 0,
    throttled: 0,
    gaveUp: 0,
  };
  const gate = newRetractionGate();
  const due = await Promise.all(
    [false, true].map(async (retract) => {
      // Compared as text: casting a label the database does not know yet throws.
      const rows = await dbWrite.$queryRaw<PersistRetryQueued[]>`
        SELECT "entityId", data FROM (
          SELECT "entityId", data, row_number() OVER (
            PARTITION BY COALESCE(data->'retention' = 'true'::jsonb, false)
            ORDER BY COALESCE((data->>'nextAttemptAt')::timestamptz, "createdAt"), "createdAt"
          ) AS rn
          FROM "JobQueue"
          WHERE type::text = ${JobQueueType.ImageCdnPersistRetry}
            AND (COALESCE(data->>'retract', 'false') = 'true') = ${retract}
            AND data->>'gaveUpAt' IS NULL
            AND COALESCE((data->>'nextAttemptAt')::timestamptz, '-infinity'::timestamptz) <= now()
        ) q
        WHERE rn <= ${limit}
        ORDER BY rn
      `;
      return splitTurns(rows, limit, isRetentionRetry);
    })
  );
  const budgeted = splitTurns(
    // Alternated, so neither select's rows take every purge.
    compact(zip(...due).flat()).filter((row) => row.data?.purgeEdge),
    env.CDN_ACCESS_SYNC_MAX_RETRACTS_PER_RUN,
    isRetentionRetry
  );
  const purges: PurgeBudget = { rows: new Set(budgeted), busy: false };
  await Promise.all(
    due.map(async (rows) => {
      totals.queued += rows.length;
      await limitConcurrency(
        rows.map((row) => () => retryTakedownPersist(row, gate, purges, totals)),
        CALL_CONCURRENCY
      );
    })
  );
  return totals;
}

type PersistRetryQueued = { entityId: number; data: PersistRetryRow | null };
const isRetentionRetry = (row: PersistRetryQueued) => row.data?.retention === true;

/** The rows a run may purge the CDN for, and none once the CDN has said it is busy. */
type PurgeBudget = { rows: Set<PersistRetryQueued>; busy: boolean };

async function retryTakedownPersist(
  row: PersistRetryQueued,
  gate: RetractionGate,
  purges: PurgeBudget,
  totals: RetryTotals
) {
  const data = row.data;
  const matchRow = Prisma.sql`
    type::text = ${JobQueueType.ImageCdnPersistRetry}
    AND "entityType" = ${EntityType.Image}::"EntityType"
    AND "entityId" = ${row.entityId}
    AND data IS NOT DISTINCT FROM ${row.data === null ? null : JSON.stringify(row.data)}::jsonb
  `;
  if (data?.url) {
    const url = data.url;
    let outcome: 'sent' | 'skipped';
    try {
      const result = await withUrlClaim(url, async (claim) => {
        // A deny persist needs the url still retracted (or deleted by a moderator): an image
        // restored and then deleted by its owner is not a takedown.
        const [facts] = await dbWrite.$queryRaw<
          { retracted: boolean; denyStands: boolean; gone: boolean }[]
        >`
          SELECT
            EXISTS (SELECT 1 FROM "ImageCdnAccess" WHERE url = ${url} AND state = 'Retracted')
              AS "retracted",
            EXISTS (SELECT 1 FROM "ImageCdnAccess" WHERE url = ${url} AND state = 'Retracted')
              OR EXISTS (SELECT 1 FROM "ImageCdnModeratorDelete" WHERE url = ${url})
              OR EXISTS (SELECT 1 FROM "ImageCdnShopTakedown" WHERE url = ${url})
              AS "denyStands",
            NOT EXISTS (SELECT 1 FROM "Image" WHERE url = ${url}) AS "gone"
        `;
        // 🔴 A retraction is resent only for a url no image row uses any more: the hard delete it
        // belongs to went through, and that delete refuses a held image. An image the delete kept is
        // still there, so it never gets one here, whatever the row says; at most its deny persists.
        // The one exception is a takedown retraction that fell short (`resendRetraction`): resent
        // while the url is still Retracted and the sync would still retract it now, so a hold or a
        // second owner that came since caps it at deny. Pinned by "a retry row without the resend
        // marker keeps the gone-only guard" and "a held owner stops a resend".
        const retract =
          data.retract === true &&
          (!!facts?.gone ||
            (data.resendRetraction === true && !!facts?.retracted && (await stillRetracts(url))));
        if (!data.purgeOnly && !retract && !facts?.denyStands) return 'skipped' as const;
        if (data.purgeEdge && (purges.busy || !purges.rows.has(row))) return 'held' as const;
        await sendTakedownPersist(url, { ...data, retract }, (await imagesOnUrl(url)).images, {
          gate,
          beforeSend: claim.renew,
          purgeAs: data.retention === true ? 'retention' : 'takedown-retry',
        });
        return 'sent' as const;
      });
      if (!result.claimed) {
        totals.busy++;
        return;
      }
      // Left as it is for a later run, like a retraction the gate holds back.
      if (result.value === 'held') {
        totals.throttled++;
        return;
      }
      outcome = result.value;
    } catch (error) {
      // Held back unsent by this run's own gate or a full limiter: nothing happened, so nothing
      // changes. A lost claim means another run has the url now, so it backs off instead.
      if (error instanceof RetractionHeldBackError && !(error instanceof ClaimLostError)) {
        totals.throttled++;
        return;
      }
      if (error instanceof RetractionNotDoneError) totals.throttled++;
      if (
        error instanceof CloudflarePurgeBusyError ||
        (error instanceof RetractionShortfallError && error.purgeBusy)
      )
        purges.busy = true;
      // Only a failure says something about the row: a timeout, a connection failure, an error
      // status. A 429 (image server or CDN) is load shedding and a lost claim is another run's turn;
      // these back off without spending an attempt, so a long busy spell cannot use the cap up.
      const busy =
        error instanceof ImageServerBusyError || error instanceof CloudflarePurgeBusyError;
      const counts = !busy && !(error instanceof ClaimLostError);
      const attempts = (data.attempts ?? 0) + (counts ? 1 : 0);
      const backoffs = (data.backoffs ?? 0) + 1;
      const gaveUp = attempts >= PERSIST_RETRY_MAX_ATTEMPTS;
      const next: PersistRetryRow = {
        ...data,
        attempts,
        backoffs,
        ...(gaveUp
          ? { gaveUpAt: new Date().toISOString() }
          : { nextAttemptAt: persistRetryDue(backoffs, Date.now()) }),
      };
      // A reservation still here outlived its delete's run; this retry owns the row now.
      delete next.reservation;
      delete next.reservedOver;
      // Only the purge refused it: resending the persist (and any retraction) would repeat work done.
      if (error instanceof CloudflarePurgeBusyError)
        Object.assign(next, { retract: false, purgeOnly: true });
      if (gaveUp) totals.gaveUp++;
      else if (error instanceof CloudflarePurgeBusyError) totals.throttled++;
      else if (!(error instanceof RetractionNotDoneError)) totals.failed++;
      const shortfall = error instanceof RetractionShortfallError;
      if (gaveUp && (data.retract || shortfall))
        retractionGaveUp(data.resendRetraction ? 'takedown' : 'deleted-takedown', url, error);
      logToAxiom({
        type: gaveUp || shortfall ? 'error' : 'warning',
        name: gaveUp ? 'takedown-persist-retry-exhausted' : 'takedown-persist-retry-failed',
        message: gaveUp
          ? 'takedown persist retry ran out of attempts; kept for a human'
          : 'takedown persist retry failed; backing off',
        imageId: row.entityId,
        imageKey: url,
        attempts,
        error: safeError(error),
        payload: { counts: shortfall ? error.counts : undefined },
      });
      await dbWrite.$executeRaw`
        UPDATE "JobQueue" SET data = ${JSON.stringify(next)}::jsonb WHERE ${matchRow}
      `;
      return;
    }
    totals[outcome]++;
  }
  await dbWrite.$executeRaw`DELETE FROM "JobQueue" WHERE ${matchRow}`;
}

const DELETE_PERSIST_BUDGET_MS = 60_000;
const DELETE_PERSIST_CONCURRENCY = 10;

/**
 * Persists the takedowns `remove-blocked-images` has just hard-deleted. It runs after their storage
 * deletes, never between a row's delete and its object's, and is bounded: one attempt each, and
 * none started past the budget. Whatever does not land is queued for the retry, which resends the
 * retraction too. A row whose retraction did not land is queued without an attempt, since the retry
 * sends both. A url another row still uses is left alone, as `deleteImageFromS3` does. `unqueued`
 * names the images whose retry could not be written: their reservation is all that is left.
 */
export async function persistDeletedTakedowns(
  rows: { id: number; url: string; retraction?: ImageCacherOutcome }[],
  {
    budgetMs = DELETE_PERSIST_BUDGET_MS,
    reservation,
  }: {
    budgetMs?: number;
    /** The reservation these deletes made: a failure here releases it into a due retry. */
    reservation?: string;
  } = {}
) {
  const deadline = Date.now() + budgetMs;
  const totals = { sent: 0, queued: 0, skipped: 0, notAttempted: 0, retractionPending: 0 };
  const unqueued: number[] = [];
  await limitConcurrency(
    rows.map(({ id, url, retraction }) => async () => {
      try {
        if (!cdnImageKey(url)) {
          totals.skipped++;
          return;
        }
        const [shared] = await dbWrite.$queryRaw<{ shared: boolean }[]>`
          SELECT EXISTS (SELECT 1 FROM "Image" WHERE url = ${url}) AS shared`;
        if (shared?.shared) {
          totals.skipped++;
          return;
        }
        if (retraction !== undefined && retraction !== 'confirmed') {
          totals.retractionPending++;
          throw new Error(`retraction ${retraction}`);
        }
        if (Date.now() >= deadline) {
          totals.notAttempted++;
          throw new Error('persist budget spent');
        }
        await callCdnAccess(url, 'deny', { persist: true, attempts: 1 });
        totals.sent++;
        return;
      } catch (error) {
        // Per row at warn: the retry is the remedy, and an outage would otherwise be one error per
        // image. The budget running out is reported once, below.
        logToAxiom({
          type: 'warning',
          name: 'takedown-persist-failed',
          message: 'takedown persist failed; queued for retry',
          imageIds: [id],
          imageKey: url,
          error: safeError(error),
        });
      }
      totals.queued++;
      const written = await queueTakedownPersistRetry({
        imageId: id,
        url,
        retract: true,
        purgeEdge: false,
        settles: reservation,
      });
      if (!written) unqueued.push(id);
    }),
    DELETE_PERSIST_CONCURRENCY
  );
  if (totals.notAttempted)
    logToAxiom({
      type: 'error',
      name: 'takedown-persist-budget-spent',
      message: 'takedown persist budget ran out; the rest were queued for retry without an attempt',
      notAttempted: totals.notAttempted,
      budgetMs,
    });
  return { ...totals, unqueued };
}

// ── queue drain ─────────────────────────────────────────────────────────────────────────────────

type QueueRow = {
  entityType: 'Image' | 'Post';
  entityId: number;
  createdAt: Date;
  deferred: boolean;
  /** Queued for an image that was deleted, not one that still exists. */
  deletion: boolean;
  /** A deletion marked as a retention delete: it yields to the rest. */
  retention: boolean;
  data: {
    url?: string;
    moderatorDelete?: boolean;
    retention?: string;
    userId?: number;
    csamReview?: boolean;
    /** Queued by `recordShopTakedownArtwork`, with the listing's artwork keys. */
    shopTakedown?: boolean;
    urls?: string[];
    seq?: string;
    deferred?: string | null;
    /** Url → when (database clock) the per-run cap deferred its retraction; see `pacedUrls`. */
    pacedUrls?: Record<string, string>;
    retractFailures?: RetractFailures;
  } | null;
};

/** Consecutive failed retractions of a deferred row, for the `seq` they were counted under. */
type RetractFailures = { seq: string | null; count: number; since: string; alerted: boolean };

export const CDN_ACCESS_SYNC_BATCH = 500;
const earliest = (dates: Date[]) =>
  dates.length ? new Date(Math.min(...dates.map((d) => d.getTime()))) : undefined;
const CALL_CONCURRENCY = 8;
const QUEUE_AGE_ALERT_MS = 15 * 60 * 1000;
const DEFERRED_AGE_ALERT_MS = 24 * 60 * 60 * 1000;
const RETRACT_FAILING_ALERT_COUNT = 5;
const RETRACT_FAILING_ALERT_MS = 60 * 60 * 1000;

/**
 * A row whose retraction the per-run cap held back, and that has not been queued again since: the
 * marker is the `seq` it was deferred at, and a re-queue writes a new `seq`.
 */
const IS_DEFERRED = Prisma.raw(
  `COALESCE(data ? 'deferred' AND data->'deferred' IS NOT DISTINCT FROM data->'seq', false)`
);

const IS_DELETION = Prisma.raw(`COALESCE(data->>'moderatorDelete' = 'true', false)`);
/**
 * The mark is the `seq` of the delete that set it, so anything that queues the row again clears it.
 * Anything but the exact mark reads as a takedown.
 */
const IS_RETENTION = Prisma.raw(
  `COALESCE(data->>'moderatorDelete' = 'true' AND data->'retention' = data->'seq', false)`
);

/**
 * Takes `take` of `rows`: takedowns first, retention deletes in what is left. Retention deletes
 * keep about a fifth when `take` is above 1, so neither group can hold up the other. Each group keeps
 * its order.
 */
function splitTurns<T>(rows: T[], take: number, isRetention: (row: T) => boolean) {
  const retention = rows.filter(isRetention);
  const takedowns = rows.filter((row) => !isRetention(row));
  const retentionTake = Math.min(
    retention.length,
    Math.max(Math.ceil((take - 1) / 5), take - takedowns.length)
  );
  return [...takedowns.slice(0, take - retentionTake), ...retention.slice(0, retentionTake)];
}

/** One of each owner's items in turn, so one large account cannot fill every slot. */
function ownerTurns<T>(items: T[], ownerOf: (item: T) => number | string | null) {
  const seen = new Map<number | string | null, number>();
  return items
    .map((item) => {
      const owner = ownerOf(item);
      const turn = seen.get(owner) ?? 0;
      seen.set(owner, turn + 1);
      return { item, turn };
    })
    .sort((a, b) => a.turn - b.turn)
    .map(({ item }) => item);
}

/** Text keeps the microseconds a JS Date drops, so a marker and a read compare exactly. */
async function dbClock() {
  const [row] = await dbWrite.$queryRaw<{ at: string }[]>`SELECT clock_timestamp()::text AS at`;
  return row.at;
}

/**
 * A row's `pacedUrls` with each url stamped by the read that deferred it, not by this write: a
 * read that saw a hold after the deferral, but before this write, must still win.
 */
const pacedWith = (paced: [url: string, at: string][]) => Prisma.sql`
  COALESCE(data->'pacedUrls', '{}'::jsonb) || COALESCE((
    SELECT jsonb_object_agg(x.url, x.at::timestamptz)
    FROM unnest(${paced.map(([url]) => url)}::text[], ${paced.map(([, at]) => at)}::text[])
      AS x(url, at)
  ), '{}'::jsonb)`;

/**
 * Drains `CdnAccessSync`. Each url's desired state is recomputed from the current rows, so the queue
 * row only says "look again"; order and duplicates do not matter. A queue row is removed only once
 * every url it covers is in its desired state, so a failed call is retried on the next run.
 */
export async function syncCdnAccess({ limit = CDN_ACCESS_SYNC_BATCH } = {}) {
  // New rows first, so a deferred backlog cannot hold up a first deny; a share of the batch stays
  // with deferred rows so their retractions still advance under a full batch of new rows. In each of
  // the two, retention deletes share the batch as `splitTurns` says, and the other rows alternate
  // between images that still exist, oldest first, and deletions, in turns by owner.
  const candidates = await dbWrite.$queryRaw<QueueRow[]>`
    SELECT "entityType", "entityId", "createdAt", data, deferred, deletion, retention
    FROM (
      SELECT t.*,
        row_number() OVER (
          PARTITION BY deferred, retention, deletion
          ORDER BY turn, "createdAt", "entityType", "entityId"
        ) AS rn
      FROM (
        SELECT "entityType"::text AS "entityType", "entityId", "createdAt", data,
          ${IS_DEFERRED} AS deferred,
          ${IS_DELETION} AS deletion,
          ${IS_RETENTION} AS retention,
          CASE WHEN ${IS_DELETION} THEN row_number() OVER (
            PARTITION BY ${IS_DEFERRED}, ${IS_RETENTION}, data->>'userId'
            ORDER BY "createdAt", "entityType", "entityId"
          ) ELSE 1 END AS turn
        FROM "JobQueue"
        WHERE type = ${JobQueueType.CdnAccessSync}::"JobQueueType"
      ) t
    ) q
    WHERE rn <= ${limit}
    ORDER BY deferred, retention, rn, deletion
  `;
  const newRows = candidates.filter((q) => !q.deferred);
  const waiting = candidates.filter((q) => q.deferred);
  const waitingTake = Math.min(
    waiting.length,
    Math.max(Math.ceil(limit / 5), limit - newRows.length)
  );
  const isRetentionRow = (q: QueueRow) => q.retention;
  const queue = [
    ...splitTurns(newRows, limit - waitingTake, isRetentionRow),
    ...splitTurns(waiting, waitingTake, isRetentionRow),
  ];
  if (!queue.length) {
    recordSync();
    return { queued: 0, calls: 0, failed: 0 };
  }

  const imageIds = queue.filter((q) => q.entityType === 'Image').map((q) => q.entityId);
  const postIds = queue.filter((q) => q.entityType === 'Post').map((q) => q.entityId);
  const imageRows = imageIds.length
    ? await dbWrite.$queryRaw<{ id: number; url: string }[]>`
        SELECT id, url FROM "Image" WHERE id = ANY(${imageIds})`
    : [];
  const postImageRows = postIds.length
    ? await dbWrite.$queryRaw<{ postId: number; url: string }[]>`
        SELECT "postId", url FROM "Image" WHERE "postId" = ANY(${postIds})`
    : [];
  const urlByImage = new Map(imageRows.map((r) => [r.id, r.url]));

  const urlsFor = (q: QueueRow): string[] => {
    if (q.data?.shopTakedown) return q.data.urls ?? [];
    if (q.entityType === 'Post')
      return postImageRows.filter((r) => r.postId === q.entityId).map((r) => r.url);
    const url = urlByImage.get(q.entityId);
    if (url) return [url];
    if (q.data?.moderatorDelete && q.data.url) return [q.data.url];
    return [];
  };
  const urlsByRow = queue.map(urlsFor);
  const urls = [...new Set(urlsByRow.flat())];

  // A moderator delete arrives after its row is gone, so its url and owner travel in the queue row.
  // Recorded before any call, so every later look at the url still sees the takedown.
  for (const q of queue) {
    if (q.entityType !== 'Image' || urlByImage.has(q.entityId)) continue;
    if (!q.data?.moderatorDelete || !q.data.url) continue;
    await dbWrite.$executeRaw`
      INSERT INTO "ImageCdnModeratorDelete" ("imageId", url, "userId", "csamReview")
      VALUES (${q.entityId}::int, ${q.data.url}, ${q.data.userId ?? null}::int,
              ${q.data.csamReview !== false})
      ON CONFLICT ("imageId") DO NOTHING
    `;
  }

  const readAt = await dbClock();
  const [facts, state] = await Promise.all([loadFacts(urls), loadState(urls)]);

  const pending = new Set<string>();
  // Retractions past this run's cap, with the read that deferred each: denied for now, and
  // retracted by a later run.
  const deferred = new Map<string, string>();
  const maxRetracts = env.CDN_ACCESS_SYNC_MAX_RETRACTS_PER_RUN;
  // Retractions the image server never took: held back unsent, or refused busy (429).
  let retractsNotSent = 0;
  let calls = 0;
  let failed = 0;
  // After a 429 or a timeout the rest of the run's retractions wait for the next run; denies and
  // lifts still go.
  const gate = newRetractionGate();
  const deferredUrls = new Set(queue.flatMap((q, i) => (q.deferred ? urlsByRow[i] : [])));
  // A row deferred before per-url markers existed carries none. Each of its urls that still wants a
  // retraction is taken as this path's own pacing, once, and written as a marker, so a later read
  // that sees a hold drops it as it would any other. Remove once a deploy-time count finds no such row.
  for (const [i, q] of queue.entries()) {
    if (!q.data || !('deferred' in q.data) || 'pacedUrls' in q.data) continue;
    const legacy = urlsByRow[i].filter((url) => {
      const f = facts.get(url);
      return !!f && desiredUrlAccess(f) === 'retract';
    });
    const [converted] = await dbWrite.$queryRaw<{ data: QueueRow['data'] }[]>`
      UPDATE "JobQueue"
      SET data = jsonb_set(data, '{pacedUrls}', COALESCE((
        SELECT jsonb_object_agg(u, ${readAt}::timestamptz) FROM unnest(${legacy}::text[]) u
      ), '{}'::jsonb))
      WHERE type = ${JobQueueType.CdnAccessSync}::"JobQueueType"
        AND "entityType" = ${q.entityType}::"EntityType"
        AND "entityId" = ${q.entityId}
        -- Re-queued since the read: left for the next run, which reads facts after the re-queue.
        AND data IS NOT DISTINCT FROM ${JSON.stringify(q.data)}::jsonb
      RETURNING data
    `;
    if (converted) q.data = converted.data;
  }

  // Urls whose retraction this path itself deferred past the cap, re-queued since or not: their deny
  // is this path's own pacing, so they may still upgrade. Kept per url, not per row: a post row can
  // also cover a url denied by a hold, and that deny must never upgrade on its own.
  const pacedUrls = new Set(queue.flatMap((q) => Object.keys(q.data?.pacedUrls ?? {})));
  const plannedCall = new Map(
    urls.map((url) => [
      url,
      callFor(url, facts.get(url), state.get(url), { deferred: pacedUrls.has(url) }),
    ])
  );
  const toCall = urls.filter((url) => plannedCall.get(url));
  // Url → the read showing it no longer wants a retraction (a hold caps it, or it was lifted). Only a
  // marker written before that read is removed: one an overlapping run wrote since rests on a newer
  // read. A retracted url keeps its marker, inert: only a lift moves it on, and that clears it.
  const unpaceAt = new Map<string, string>();
  for (const url of urls) {
    const f = facts.get(url);
    if (!f || desiredUrlAccess(f) !== 'retract') unpaceAt.set(url, readAt);
  }
  // The cap is shared as the batch is (`splitTurns`), by the same queue rows: takedowns first, a Creator
  // Shop one included, with about a fifth kept for retention deletes. In each group owners take turns, counted
  // apart so an owner's deletions never hold back their takedown, with an owner's deferrals ahead of
  // their new rows. The others are denied.
  const existingUrls = new Set(queue.flatMap((q, i) => (q.deletion ? [] : urlsByRow[i])));
  const takedownUrls = new Set(queue.flatMap((q, i) => (q.retention ? [] : urlsByRow[i])));
  const isRetentionUrl = (url: string) => !takedownUrls.has(url);
  // Takedowns are called first, so a gate that closes mid-run holds back retention deletes before them.
  const planned = [
    ...toCall.filter((url) => !isRetentionUrl(url)),
    ...toCall.filter(isRetentionUrl),
  ];
  const wantsRetract = planned.filter((url) => plannedCall.get(url) === 'retract');
  const ownerOfUrl = (url: string) => {
    const f = facts.get(url);
    return f?.images[0]?.ownerId ?? f?.deletes[0]?.ownerId ?? null;
  };
  const deferredFirst = [
    ...wantsRetract.filter((url) => deferredUrls.has(url)),
    ...wantsRetract.filter((url) => !deferredUrls.has(url)),
  ];
  const mayRetract = new Set(
    splitTurns(
      [
        ...ownerTurns(
          deferredFirst.filter((url) => !isRetentionUrl(url)),
          (url) => `${existingUrls.has(url)}:${ownerOfUrl(url)}`
        ),
        ...ownerTurns(deferredFirst.filter(isRetentionUrl), ownerOfUrl),
      ],
      maxRetracts,
      isRetentionUrl
    )
  );
  let denyFailed = 0;
  let liftFailed = 0;
  const retractFailed = new Set<string>();
  const retractSent = new Set<string>();
  await limitConcurrency(
    planned.map((url) => async () => {
      let call: CdnCall | null = null;
      try {
        const result = await withUrlClaim(url, async (claim) => {
          const freshAt = await dbClock();
          const [fresh, freshState] = await Promise.all([loadFacts([url]), loadState([url])]);
          const f = fresh.get(url);
          if (!f || desiredUrlAccess(f) !== 'retract') unpaceAt.set(url, freshAt);
          else unpaceAt.delete(url);
          call = callFor(url, f, freshState.get(url), { deferred: pacedUrls.has(url) });
          if (!call) return;
          if (call === 'retract' && !mayRetract.has(url)) {
            deferred.set(url, freshAt);
            if (freshState.get(url)?.state === 'Denied') return;
            call = 'deny';
          }
          calls++;
          await applyCall(url, call, gate, claim, isRetentionUrl(url) ? 'retention' : 'takedown');
          if (call === 'retract') retractSent.add(url);
        });
        if (!result.claimed) pending.add(url);
      } catch (error) {
        pending.add(url);
        failed++;
        const failedCall = call as CdnCall | null;
        if (failedCall === 'deny') denyFailed++;
        if (failedCall === 'allow') liftFailed++;
        // As in the persist retry: held back unsent, a lost claim and load shedding are not failures.
        const notSent =
          error instanceof RetractionHeldBackError || error instanceof ImageServerBusyError;
        if (failedCall === 'retract' && notSent) retractsNotSent++;
        if (failedCall === 'retract' && !notSent && !(error instanceof CloudflarePurgeBusyError))
          retractFailed.add(url);
        logToAxiom({
          type: error instanceof RetractionNotDoneError ? 'warning' : 'error',
          name: 'cdn-access-sync',
          message: 'image server call failed; will retry',
          imageKey: url,
          call,
          error: safeError(error),
        });
      }
    }),
    CALL_CONCURRENCY
  );

  // A url planned from a read taken while another run was mid-call may have moved since; its queue
  // row stays so the next run plans it again under a claim.
  const plannedSet = new Set(planned);
  const quiet = urls.filter((url) => !plannedSet.has(url));
  if (quiet.length) {
    const now = await dbWrite.$queryRaw<{ url: string; state: string | null; claimed: boolean }[]>`
      SELECT u.url, s.state,
        EXISTS (
          SELECT 1 FROM "ImageCdnAccessClaim" k WHERE k.url = u.url AND k."claimedUntil" > now()
        ) AS claimed
      FROM unnest(${quiet}::text[]) AS u(url)
      LEFT JOIN "ImageCdnAccess" s ON s.url = u.url
    `;
    for (const row of now)
      if (row.claimed || (row.state ?? undefined) !== state.get(row.url)?.state)
        pending.add(row.url);
  }

  const settled = (url: string) => !pending.has(url) && !deferred.has(url);
  const pacedIn = (urls: string[]) =>
    urls.flatMap((url): [string, string][] => {
      const at = deferred.get(url);
      return at ? [[url, at]] : [];
    });
  const done = queue.filter((_, i) => urlsByRow[i].every(settled));
  // A row keeps its first-deferral time, even after a re-queue, so the oldest deferral goes first.
  const rotate = queue.filter(
    (q, i) =>
      !q.deferred && !urlsByRow[i].every(settled) && urlsByRow[i].every((url) => !pending.has(url))
  );
  // Kept in the row's data under the current `seq`: a re-queue starts a new count, and a retraction
  // of the row that goes through ends it (null clears it).
  const failuresNext = new Map<QueueRow, RetractFailures | null>();
  queue.forEach((q, i) => {
    if (!q.data || !('deferred' in q.data)) return;
    const seq = q.data.seq ?? null;
    const prior = q.data.retractFailures?.seq === seq ? q.data.retractFailures : undefined;
    if (urlsByRow[i].some((url) => retractFailed.has(url)))
      failuresNext.set(q, {
        seq,
        count: (prior?.count ?? 0) + 1,
        since: prior?.since ?? new Date().toISOString(),
        alerted: prior?.alerted ?? false,
      });
    else if (q.data.retractFailures && urlsByRow[i].some((url) => retractSent.has(url)))
      failuresNext.set(q, null);
  });

  for (const q of rotate) {
    await dbWrite.$executeRaw`
      UPDATE "JobQueue"
      SET "createdAt" = CASE WHEN data ? 'deferred' THEN "createdAt" ELSE now() END,
          data = (COALESCE(data, '{}'::jsonb) - ${
            failuresNext.get(q) === null ? 'retractFailures' : ''
          }::text) || jsonb_build_object('deferred', data->'seq', 'pacedUrls', ${pacedWith(
      pacedIn(urlsByRow[queue.indexOf(q)])
    )})
      WHERE type = ${JobQueueType.CdnAccessSync}::"JobQueueType"
        AND "entityType" = ${q.entityType}::"EntityType"
        AND "entityId" = ${q.entityId}
        AND data IS NOT DISTINCT FROM ${q.data === null ? null : JSON.stringify(q.data)}::jsonb
    `;
  }
  for (const q of done) {
    // Matched on `data` too: a trigger that fired again mid-run rewrote it, and that row must stay.
    await dbWrite.$executeRaw`
      DELETE FROM "JobQueue"
      WHERE type = ${JobQueueType.CdnAccessSync}::"JobQueueType"
        AND "entityType" = ${q.entityType}::"EntityType"
        AND "entityId" = ${q.entityId}
        AND data IS NOT DISTINCT FROM ${q.data === null ? null : JSON.stringify(q.data)}::jsonb
    `;
  }

  // A failing url stays pending, so only a cleared count can belong to a rotated or removed row.
  const rotated = new Set(rotate);
  const removed = new Set(done);
  let retractFailing = 0;
  for (const [q, next] of failuresNext) {
    if (removed.has(q) || (!next && rotated.has(q))) continue;
    const due =
      !!next &&
      !next.alerted &&
      (next.count >= RETRACT_FAILING_ALERT_COUNT ||
        Date.now() - new Date(next.since).getTime() > RETRACT_FAILING_ALERT_MS);
    const written = await dbWrite.$executeRaw`
      UPDATE "JobQueue"
      SET data = ${
        next
          ? Prisma.sql`data || jsonb_build_object(
              'retractFailures', ${JSON.stringify({ ...next, alerted: next.alerted || due })}::jsonb
            )`
          : Prisma.sql`data - 'retractFailures'`
      }
      WHERE type = ${JobQueueType.CdnAccessSync}::"JobQueueType"
        AND "entityType" = ${q.entityType}::"EntityType"
        AND "entityId" = ${q.entityId}
        AND data IS NOT DISTINCT FROM ${JSON.stringify(q.data)}::jsonb
    `;
    if (!due || !written || !next) continue;
    retractFailing++;
    logToAxiom({
      type: 'error',
      name: 'cdn-access-sync-retract-failing',
      message: 'a deferred takedown retraction keeps failing',
      entityType: q.entityType,
      entityId: q.entityId,
      failures: next.count,
      since: next.since,
    });
  }

  // A re-queued row still carries its first-deferral time, so its wait counts from the re-queue.
  const waitedSince = (q: QueueRow) =>
    q.data && 'deferred' in q.data && q.data.seq ? new Date(q.data.seq) : q.createdAt;
  // The rotation skips a row with a url still pending, a row already deferred, and one a trigger
  // re-queued mid-run; each must still record what this run deferred.
  for (const [i, q] of queue.entries()) {
    const paced = pacedIn(urlsByRow[i]);
    if (removed.has(q) || !paced.length) continue;
    await dbWrite.$executeRaw`
      UPDATE "JobQueue"
      SET data = jsonb_set(COALESCE(data, '{}'::jsonb), '{pacedUrls}', ${pacedWith(paced)})
      WHERE type = ${JobQueueType.CdnAccessSync}::"JobQueueType"
        AND "entityType" = ${q.entityType}::"EntityType"
        AND "entityId" = ${q.entityId}
    `;
  }
  const unpace = [...unpaceAt].filter(([url]) => !deferred.has(url));
  if (unpace.length)
    await dbWrite.$executeRaw`
      UPDATE "JobQueue"
      SET data = jsonb_set(data, '{pacedUrls}', (data->'pacedUrls') - ARRAY(
        SELECT x.url
        FROM unnest(${unpace.map(([url]) => url)}::text[], ${unpace.map(([, at]) => at)}::text[])
          AS x(url, at)
        WHERE (data->'pacedUrls'->>x.url)::timestamptz < x.at::timestamptz))
      WHERE type = ${JobQueueType.CdnAccessSync}::"JobQueueType"
        AND data ? 'pacedUrls' AND data->'pacedUrls' ?| ${unpace.map(([url]) => url)}::text[]
    `;

  const oldest = earliest(queue.filter((q) => !q.deferred).map(waitedSince));
  if (failed && oldest && Date.now() - oldest.getTime() > QUEUE_AGE_ALERT_MS)
    logToAxiom({
      type: 'error',
      name: 'cdn-access-sync-stale',
      message: 'takedown CDN queue has rows older than 15 minutes',
      oldest: oldest.toISOString(),
      failed,
    });

  const oldestDeferred = earliest(
    queue.filter((q) => q.data && 'deferred' in q.data).map((q) => q.createdAt)
  );
  if (oldestDeferred && Date.now() - oldestDeferred.getTime() > DEFERRED_AGE_ALERT_MS)
    logToAxiom({
      type: 'error',
      name: 'cdn-access-sync-deferred-stale',
      message: 'takedown CDN queue has a retraction deferred for over 24 hours',
      oldest: oldestDeferred.toISOString(),
      deferredInBatch: waitingTake,
    });

  if (denyFailed || liftFailed)
    logToAxiom({
      type: 'error',
      name: 'cdn-access-sync-call-failed',
      message: 'takedown CDN deny or lift calls failed; will retry',
      denyFailed,
      liftFailed,
    });

  // Deletions are left out of this gauge. The batch holds the oldest of the other rows.
  recordSync(earliest(queue.filter((q) => !q.deletion && !removed.has(q)).map(waitedSince)));

  // Counted once `applyCall` returns: the image server accepted the retraction.
  const retracts = retractSent.size;
  if (retracts || retractsNotSent || retractFailed.size || deferred.size)
    logToAxiom({
      type: 'info',
      name: 'cdn-access-sync-retracts',
      message: 'retractions sent this run',
      retracts,
      deferred: deferred.size,
      maxRetracts,
      payload: { retractsNotSent, retractsFailed: retractFailed.size },
    });

  return {
    queued: queue.length,
    calls,
    failed,
    throttled: gate.busy,
    retracts,
    deferred: deferred.size,
    removed: done.length,
    retractFailing,
  };
}

// ── hard deletes ────────────────────────────────────────────────────────────────────────────────

/** What a hard-deleted url gets: a retraction, or why not. */
export type HardDeleteStep =
  | 'retract'
  | 'already-retracted'
  | 'live-row'
  | 'takedown'
  | 'shop-artwork'
  | 'storage-pending';

/**
 * When a refused url is looked at again: a live row weekly, so standing refusals never crowd out fresh
 * deletes; a pending storage delete soon, as `image-storage-deletes` retries a failed one each run.
 */
const REFUSAL_REVISIT = {
  'live-row': '7 days',
  'shop-artwork': '1 day',
  'storage-pending': '15 minutes',
} as const;

/**
 * `storagePending`: a variant asked for while the original is still in the bucket is derived again,
 * after the retraction, so wait for storage to delete it.
 *
 * 🔴 Holds are not read here, on purpose: a hard delete's bytes are purged even when `heldUrlSql` or an
 * owner hold would cap a takedown at deny. Preservation is the evidence archiver's job. Pinned by
 * "retracts a hard delete whose owner is held". Do not add a hold check without the moderation lead.
 */
export function hardDeleteStep({
  facts,
  shopArtwork,
  state,
  storagePending,
}: {
  facts: UrlAccessFacts | undefined;
  shopArtwork: boolean;
  state: StateRow['state'] | undefined;
  storagePending: boolean;
}): HardDeleteStep {
  if (facts?.images.length) return 'live-row';
  if (facts?.deletes.length) return 'takedown';
  if (shopArtwork) return 'shop-artwork';
  if (state === 'Retracted') return 'already-retracted';
  if (storagePending) return 'storage-pending';
  return 'retract';
}

/**
 * Purges a retracted url's edge copies: its image host urls and the deleted blobs, which the edge
 * caches past their own headers. The retraction is sent once; a failed purge is queued and resent by
 * `retryRetractedEdgePurges`. The rows are gone, so the image host urls are keyed by id only.
 * The blob purges are always queued.
 */
async function purgeHardDeleteEdge(url: string, ids: number[], blobUrls: string[]) {
  const hostUrls = uniq(
    [null, ...ids].flatMap((id) => getImageEdgePurgeUrls({ url, id, name: null, type: null }))
  );
  const purged = await Promise.all([
    purgeRetractedEdge(url, hostUrls, 'hard-delete'),
    purgeRetractedBlobs(url, blobUrls, 'hard-delete'),
  ]);
  return purged.every(Boolean);
}

/** Diagnostic only, so it never throws: the retraction is already sent and marked. */
async function warnIfLiveRowTookKey(url: string) {
  try {
    if (!(await loadFacts([url])).get(url)?.images.length) return;
    logToAxiom({
      type: 'error',
      name: 'cdn-access-hard-delete-live-row-retracted',
      message: 'a live row took the key while its hard-delete retraction was in flight',
      imageKey: url,
    });
  } catch {
    // The check is lost; the retraction it would have logged about is not.
  }
}

/**
 * Retracts the derived public copies of hard-deleted urls (`ImageCdnHardDelete`), at most `limit` urls
 * a run, due first. Runs after the takedown drain, so these never delay a takedown's retraction.
 */
export async function retractHardDeletes({
  limit = env.CDN_ACCESS_SYNC_MAX_HARD_DELETE_RETRACTS_PER_RUN,
} = {}) {
  const due = await dbWrite.$queryRaw<{ url: string }[]>`
    SELECT url FROM "ImageCdnHardDelete"
    WHERE "retractedAt" IS NULL AND "nextAttemptAt" <= now()
      AND attempts < ${PERSIST_RETRY_MAX_ATTEMPTS}
    GROUP BY url ORDER BY min("nextAttemptAt"), url LIMIT ${limit}
  `;
  const totals: Record<HardDeleteStep | 'failed' | 'busy' | 'purgeFailed', number> = {
    retract: 0,
    'already-retracted': 0,
    'live-row': 0,
    takedown: 0,
    'shop-artwork': 0,
    'storage-pending': 0,
    failed: 0,
    busy: 0,
    purgeFailed: 0,
  };
  const gate = newRetractionGate();

  await limitConcurrency(
    due.map(({ url }) => async () => {
      // The rows this look read; one recorded since is due as it was.
      let seen: number[] | null = null;
      try {
        const result = await withUrlClaim(url, async (claim) => {
          const recorded = await dbWrite.$queryRaw<{ imageId: number }[]>`
            SELECT "imageId" FROM "ImageCdnHardDelete"
            WHERE url = ${url} AND "retractedAt" IS NULL`;
          const ids = recorded.map((r) => r.imageId);
          seen = ids;
          const look = async () => {
            const [facts, state, shop, [storage]] = await Promise.all([
              loadFacts([url]),
              loadState([url]),
              shopArtworkUrls([url]),
              // The storage job drops its row once the original is deleted or kept; a failed delete stays.
              dbWrite.$queryRaw<{ pending: boolean }[]>`
                SELECT EXISTS (SELECT 1 FROM "JobQueue"
                  WHERE type = ${JobQueueType.ImageStorageDelete}::"JobQueueType"
                    AND "entityType" = ${EntityType.Image}::"EntityType"
                    AND "entityId" = ANY(${ids}::int[])) AS pending`,
            ]);
            return hardDeleteStep({
              facts: facts.get(url),
              shopArtwork: shop.has(url),
              state: state.get(url)?.state,
              storagePending: !!storage?.pending,
            });
          };
          // Another run marked them while this one waited for the claim.
          if (!ids.length) return;
          const step = await look();
          let retraction: Awaited<ReturnType<typeof callCdnAccess>> | undefined;
          if (step === 'retract')
            // Looked at again after the slot wait: an owner can re-add their own key (`createImage`
            // checks who it was issued to, not whether a row has it).
            retraction = await callCdnAccess(url, 'retract', {
              gate,
              purgeAs: 'hard-delete',
              beforeSend: async () => {
                await claim.renew();
                if ((await look()) !== 'retract') throw new HardDeleteChangedError();
              },
            });
          // Left owed and retried like a failure. The deletes it names did succeed, so they are purged.
          if (step === 'retract' && retractionShortfall(retraction ?? null)) {
            if (!(await purgeHardDeleteEdge(url, ids, retraction?.urls ?? [])))
              totals.purgeFailed++;
            throw new RetractionShortfallError(retraction ?? null);
          }
          // Marked straight after the send, before anything that can throw, so it is sent once.
          if (step === 'retract' || step === 'already-retracted')
            await dbWrite.$executeRaw`
              UPDATE "ImageCdnHardDelete" SET "retractedAt" = now()
              WHERE "imageId" = ANY(${ids}::int[]) AND "retractedAt" IS NULL`;
          // The takedown path owns a taken-down url, so its facts are dropped. Any other refusal is
          // kept, as a live row can go by a delete that records nothing (keep-files), and looked at
          // again later (`REFUSAL_REVISIT`).
          else if (step === 'takedown')
            await dbWrite.$executeRaw`
              DELETE FROM "ImageCdnHardDelete" WHERE "imageId" = ANY(${ids}::int[])`;
          else
            await dbWrite.$executeRaw`
              UPDATE "ImageCdnHardDelete"
              SET "nextAttemptAt" = now() + ${REFUSAL_REVISIT[step]}::interval
              WHERE "imageId" = ANY(${ids}::int[]) AND "retractedAt" IS NULL`;
          if (step === 'retract') {
            const urls = retraction?.urls ?? [];
            logToAxiom({
              type: 'info',
              name: 'cdn-access-retraction',
              message: 'retracted the public copies of a hard-deleted image',
              imageKey: url,
              payload: { requestedBy: 'hard-delete', ...(retraction ?? {}) },
            });
            await warnIfLiveRowTookKey(url);
            if (!(await purgeHardDeleteEdge(url, ids, urls))) totals.purgeFailed++;
          }
          totals[step]++;
        });
        if (!result.claimed) totals.busy++;
      } catch (error) {
        // Held back unsent, a lost claim and load shedding wait for the next run as they are.
        const notSent =
          error instanceof RetractionHeldBackError || error instanceof ImageServerBusyError;
        if (notSent) totals.busy++;
        else {
          totals.failed++;
          // Only the rows this look read (all owed rows if it failed before reading them).
          // A row already out of attempts is left as it is, so it gives up once.
          const bumped = await dbWrite.$queryRaw<{ attempts: number }[]>`
            WITH scope AS (
              SELECT "imageId" FROM "ImageCdnHardDelete"
              WHERE url = ${url} AND "retractedAt" IS NULL
                AND attempts < ${PERSIST_RETRY_MAX_ATTEMPTS}
                AND (${seen}::int[] IS NULL OR "imageId" = ANY(${seen}::int[]))
            )
            UPDATE "ImageCdnHardDelete"
            SET attempts = attempts + 1,
              -- Capped before the cast, so a long run of failures never overflows an int.
              "nextAttemptAt" = now() + make_interval(mins => LEAST(1440, power(2, LEAST(attempts + 1, 11)))::int)
            WHERE "imageId" IN (SELECT "imageId" FROM scope)
            RETURNING attempts
          `;
          const attempts = Math.max(0, ...bumped.map((r) => r.attempts));
          const shortfall = error instanceof RetractionShortfallError;
          logToAxiom({
            type: shortfall || attempts === RETRACT_FAILING_ALERT_COUNT ? 'error' : 'warning',
            name: shortfall
              ? 'cdn-access-hard-delete-retract-shortfall'
              : 'cdn-access-hard-delete-retract-failed',
            message: shortfall
              ? 'hard-delete retraction answered with a shortfall; will retry'
              : 'hard-delete retraction failed; will retry',
            imageKey: url,
            attempts,
            error: safeError(error),
            payload: { counts: shortfall ? error.counts : undefined },
          });
          // Out of attempts: the due read skips it from now on, and it stays owed for a human.
          if (bumped.some((r) => r.attempts === PERSIST_RETRY_MAX_ATTEMPTS))
            retractionGaveUp('hard-delete', url, error);
        }
      }
    }),
    CALL_CONCURRENCY
  );
  return { looked: due.length, ...totals };
}

// ── reconciler ──────────────────────────────────────────────────────────────────────────────────

/** The image server's deny lasts 31 days; re-assert well inside that. */
export const REASSERT_AFTER_DAYS = 20;
/**
 * Re-asserts per run. A bulk load comes due on one day; the cap spreads it over the following days,
 * which the 11 days between `REASSERT_AFTER_DAYS` and the deny's expiry leave room for. Upgrades and
 * lifts are not capped.
 */
export const REASSERT_CAP_PER_RUN = 25_000;
const RECONCILE_PAGE = 1000;

type ReconcileStep = CdnCall | 'reassert';

/** Whether a `CdnAccessSync` row still covers the url, so the drain will look at it again. */
async function syncQueued(url: string) {
  const [row] = await dbWrite.$queryRaw<{ queued: boolean }[]>`
    SELECT
      EXISTS (
        SELECT 1 FROM "JobQueue" q JOIN "Image" i ON i.id = q."entityId"
        WHERE q.type = ${JobQueueType.CdnAccessSync}::"JobQueueType"
          AND q."entityType" = ${EntityType.Image}::"EntityType" AND i.url = ${url}
      ) OR EXISTS (
        SELECT 1 FROM "JobQueue" q JOIN "Image" i ON i."postId" = q."entityId"
        WHERE q.type = ${JobQueueType.CdnAccessSync}::"JobQueueType"
          AND q."entityType" = ${EntityType.Post}::"EntityType" AND i.url = ${url}
      ) OR EXISTS (
        SELECT 1 FROM "JobQueue" q
        WHERE q.type = ${JobQueueType.CdnAccessSync}::"JobQueueType"
          AND q."entityType" = ${EntityType.Image}::"EntityType"
          AND (q.data->>'url' = ${url} OR q.data->'urls' ? ${url})
      ) AS queued
  `;
  return !!row?.queued;
}

/**
 * Daily pass over every url this path has denied: re-asserts a deny before it can expire, retracts a
 * denied url only on a moderator delete or shop takedown (`plannedCall`), lifts a deny the queue
 * missed, and forgets urls with no image rows and no moderator delete left (their deletion
 * invalidated on its own).
 */
export async function reconcileCdnAccess({
  now = new Date(),
  reassertCap = REASSERT_CAP_PER_RUN,
} = {}) {
  let reassertBudget = reassertCap;
  const reassertBefore = new Date(now.getTime() - REASSERT_AFTER_DAYS * 24 * 60 * 60 * 1000);
  const totals = {
    checked: 0,
    reasserted: 0,
    upgraded: 0,
    lifted: 0,
    dropped: 0,
    busy: 0,
    failed: 0,
    // Upgrades left for the next daily run: the state row still says Denied, so it plans them again.
    throttled: 0,
    // Upgrades left to the drain, which paces retractions; its queue row still covers the url.
    leftToSync: 0,
  };
  const gate = newRetractionGate();
  const stepFor = (
    row: StateRow,
    facts: UrlAccessFacts | undefined,
    canReassert: boolean
  ): ReconcileStep | null =>
    callFor(row.url, facts, row) ??
    (row.lastAssertedAt < reassertBefore && canReassert ? 'reassert' : null);

  let after = '';
  for (;;) {
    const page = await dbWrite.$queryRaw<StateRow[]>`
      SELECT url, state, "lastAssertedAt" FROM "ImageCdnAccess"
      WHERE url > ${after} ORDER BY url LIMIT ${RECONCILE_PAGE}
    `;
    if (!page.length) break;
    after = page[page.length - 1].url;
    totals.checked += page.length;
    const facts = await loadFacts(page.map((r) => r.url));

    await limitConcurrency(
      page.map((row) => async () => {
        if (!facts.has(row.url)) {
          // Re-checked in the statement: a moderator delete recorded since the read keeps the row.
          totals.dropped += await dbWrite.$executeRaw`
            DELETE FROM "ImageCdnAccess" a
            WHERE a.url = ${row.url}
              AND NOT EXISTS (SELECT 1 FROM "Image" i WHERE i.url = a.url)
              AND NOT EXISTS (SELECT 1 FROM "ImageCdnModeratorDelete" d WHERE d.url = a.url)
              AND NOT EXISTS (SELECT 1 FROM "ImageCdnShopTakedown" t WHERE t.url = a.url)
              AND NOT EXISTS (
                SELECT 1 FROM "ImageCdnHardDelete" h WHERE h.url = a.url AND h."retractedAt" IS NULL
              )
          `;
          return;
        }
        const planned = stepFor(row, facts.get(row.url), reassertBudget > 0);
        if (!planned) return;
        if (planned === 'reassert') reassertBudget--;

        let attempted: ReconcileStep | null = null;
        try {
          const result = await withUrlClaim(row.url, async (claim) => {
            const [fresh, freshState] = await Promise.all([
              loadFacts([row.url]),
              loadState([row.url]),
            ]);
            const current = freshState.get(row.url);
            // Lifted by the drain since the page was read.
            if (!current) return null;
            const step = stepFor(current, fresh.get(row.url), planned === 'reassert');
            if (step === 'retract' && (await syncQueued(row.url))) {
              totals.leftToSync++;
              return null;
            }
            attempted = step;
            if (step === 'reassert') {
              // Re-assert only; a retraction does not need repeating.
              await callCdnAccess(row.url, 'deny');
              await dbWrite.$executeRaw`
                UPDATE "ImageCdnAccess" SET "lastAssertedAt" = now() WHERE url = ${row.url}`;
            } else if (step) await applyCall(row.url, step, gate, claim);
            return step;
          });
          if (!result.claimed) totals.busy++;
          else if (result.value === 'allow') totals.lifted++;
          else if (result.value === 'retract') totals.upgraded++;
          else if (result.value) totals.reasserted++;
        } catch (error) {
          const notDone = error instanceof RetractionNotDoneError;
          if (notDone) totals.throttled++;
          else totals.failed++;
          logToAxiom({
            type: notDone ? 'warning' : 'error',
            name: 'cdn-access-reconcile',
            message: 'image server call failed',
            imageKey: row.url,
            call: attempted,
            error: safeError(error),
          });
        }
      }),
      CALL_CONCURRENCY
    );
  }
  return totals;
}
