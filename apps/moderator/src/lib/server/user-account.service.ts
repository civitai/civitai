import { sql, type RawBuilder } from '@civitai/db/kysely';
import { notOwnerWrittenSql } from '@civitai/shared/minor-review-activity';
import { BOX_OPENING_REWARD_STATUS, MOD_GRANT_SOURCE_PREFIX } from '@civitai/shared/mystery-box';
import { dbRead } from './db';
import type { FpCommentState } from '$lib/fp-comment';
import { getFpCommentStates } from './fp-comment-state';
import { getClickhouse } from './clickhouse';
import { clickhouseDate, isClickhouseDateTime } from './clickhouse-date';
import { utcMs } from '$lib/format';
import { getBuzz } from './buzz';
import { getNotifications } from './notifications';
import { getModeratorDb } from './moderator-db';
import { MAX_INT4, usersByIds } from './users.service';
import {
  RATING_ACTIVITIES,
  activityGroup,
  isFamilyGroup,
  type ModActivityCount,
  type ModActivityCursor,
} from '$lib/mod-activity';
import { takePage } from './keyset-page';
import { escapeLike } from './like';
import { withModerators } from './mod-activity';
import { MIN_FLAGGED } from '$lib/reactions';
import type { BuzzTransaction } from '../../routes/retool/user-lookup/buzz-history';
import { USER_ACCOUNT_TYPES as USER_ACCOUNT_TYPE_LIST } from './buzz-accounts';
import {
  getPlacementParties,
  placementIdOf,
  type PlacementParties,
} from './placement-flows.service';

// Everything behind `/api/user-account`, plus the two endpoints that exist only because their query is
// slow enough to need its own: `/api/user-mod-activity` and `/api/user-buzz-history`.
//
// One file per endpoint is the rule for this page's services — see user-signals.service.ts.

// Every list here is server-limited, and a limit rendered as a total is a lie the UI cannot detect:
// "Model comments (25)" on an account with 4,000. Fetching one more row than asked for is how a caller
// learns the difference — `getTrainingRuns` already did this and the rest did not.
export type Capped<T> = { items: T[]; truncated: boolean };

const capped = <T>(rows: T[], limit: number): Capped<T> => ({
  items: rows.slice(0, limit),
  truncated: rows.length > limit,
});

// REVIEWS + COMMENTS (Retool's ReviewList / ComboComments). Reads only; the bulk actions are
// `bulkReviewAction` / `bulkCommentAction` in user-actions.service.ts.
export type UserReview = {
  id: number;
  createdAt: Date;
  rating: number | null;
  modelId: number | null;
  modelName: string | null;
  tosViolation: boolean | null;
  exclude: boolean | null;
  nsfw: boolean | null;
  /** The review TEXT. Retool's pane searched it, and deleting a review on rating and date alone is
   *  deciding without reading it. */
  details: string | null;
  modelCreatorId: number;
  modelCreator: string | null;
};

const REVIEWS_PER_PAGE = 50;

/** The panel's page and filters. The filters run here rather than in the browser so they cover every
 *  review, not just the page on screen — "every review on this owner's models" is the question. */
export type ReviewQuery = {
  page: number;
  owner?: number;
  rating?: number;
  tos?: boolean;
  nsfw?: boolean;
  exclude?: boolean;
  q?: string;
};

export type ReviewOwner = { id: number; username: string | null; count: number };

export type ReviewPage = {
  items: UserReview[];
  perPage: number;
  /** Matching the filters. */
  total: number;
  /** Every review this user wrote, unfiltered. */
  all: number;
  /** Most-reviewed first, across every review — the top entry is the boosting or bombing target. */
  owners: ReviewOwner[];
};

const OWNER_OPTIONS = 200;

const positiveInt = (raw: string | null) => {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 && n <= MAX_INT4 ? n : undefined;
};
const yesNo = (raw: string | null) => (raw === 'yes' ? true : raw === 'no' ? false : undefined);

/** A malformed value is no filter rather than a 400, which would render as a panel that never loads. */
export function parseReviewQuery(params: URLSearchParams): ReviewQuery {
  const rating = positiveInt(params.get('rating'));
  return {
    page: positiveInt(params.get('page')) ?? 1,
    owner: positiveInt(params.get('owner')),
    rating: rating && rating <= 5 ? rating : undefined,
    tos: yesNo(params.get('tos')),
    nsfw: yesNo(params.get('nsfw')),
    exclude: yesNo(params.get('exclude')),
    q: params.get('q')?.trim() || undefined,
  };
}

// A null flag counts as "no", as the panel has always shown it.
const flag = (column: 'tosViolation' | 'nsfw' | 'exclude', value: boolean) =>
  sql<boolean>`coalesce(${sql.ref(`rr.${column}`)}, false) = ${value}`;

// Shared by the list, its total and the image counts, so all three see the same rows.
const filteredReviews = (userId: number, f: ReviewQuery) =>
  dbRead
    .selectFrom('ResourceReview as rr')
    .innerJoin('Model as m', 'm.id', 'rr.modelId')
    .innerJoin('User as u', 'u.id', 'm.userId')
    .where('rr.userId', '=', userId)
    .$if(f.owner !== undefined, (qb) => qb.where('m.userId', '=', f.owner!))
    .$if(f.rating !== undefined, (qb) => qb.where('rr.rating', '=', f.rating!))
    .$if(f.tos !== undefined, (qb) => qb.where(flag('tosViolation', f.tos!)))
    .$if(f.nsfw !== undefined, (qb) => qb.where(flag('nsfw', f.nsfw!)))
    .$if(f.exclude !== undefined, (qb) => qb.where(flag('exclude', f.exclude!)))
    .$if(!!f.q, (qb) => qb.where(plainTextSql(sql`rr.details`), 'ilike', `%${escapeLike(f.q!)}%`));

// `plainText` from `$lib/format`, step for step and in the same order, so a search matches the text
// the panel shows. Change one, change both.
const plainTextSql = (html: RawBuilder<unknown>) => sql<string>`regexp_replace(
  replace(replace(replace(replace(replace(replace(
    regexp_replace(coalesce(${html}, ''), '<[^>]*>', ' ', 'g'),
  '&nbsp;', ' '), '&amp;', '&'), '&lt;', '<'), '&gt;', '>'), '&quot;', '"'), '&#39;', ''''),
  '\\s+', ' ', 'g')`;

// `id` breaks a `createdAt` tie, which the two page queries would otherwise resolve differently.
const reviewPage = (userId: number, query: ReviewQuery) =>
  filteredReviews(userId, query)
    .orderBy('rr.createdAt', 'desc')
    .orderBy('rr.id', 'desc')
    .limit(REVIEWS_PER_PAGE)
    .offset((query.page - 1) * REVIEWS_PER_PAGE);

export async function getReviews(userId: number, query: ReviewQuery): Promise<ReviewPage> {
  const [items, matched, owners] = await Promise.all([
    reviewPage(userId, query)
      .select([
        'rr.id',
        'rr.createdAt',
        'rr.rating',
        'rr.modelId',
        'm.name as modelName',
        'rr.tosViolation',
        'rr.exclude',
        'rr.nsfw',
        'rr.details',
        'm.userId as modelCreatorId',
        'u.username as modelCreator',
      ])
      .execute(),
    filteredReviews(userId, query)
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .executeTakeFirstOrThrow(),
    dbRead
      .selectFrom('ResourceReview as rr')
      .innerJoin('Model as m', 'm.id', 'rr.modelId')
      .leftJoin('User as u', 'u.id', 'm.userId')
      .where('rr.userId', '=', userId)
      .groupBy(['m.userId', 'u.username'])
      .select((eb) => ['m.userId as id', 'u.username', eb.fn.countAll<string>().as('count')])
      .orderBy('count', 'desc')
      .execute(),
  ]);
  const counted = owners.map((o) => ({ ...o, count: Number(o.count) }));
  return {
    items,
    perPage: REVIEWS_PER_PAGE,
    total: Number(matched.n),
    all: counted.reduce((sum, o) => sum + o.count, 0),
    owners: counted.slice(0, OWNER_OPTIONS),
  };
}

/**
 * Review id → how many of the reviewer's own images use the reviewed version, for the page and filters
 * in `query`. Retool's SubmittedReviewImageCount.
 *
 * Its own endpoint, not part of `/api/user-account`: per review it walks every image that uses the
 * version, which is slow for reviewers of popular versions. Driving it from the reviewer's images
 * instead is slower for prolific reviewers, so neither shape wins.
 *
 * The body of the `ResourceReviewHelper` VIEW, inlined and correlated to the row — NEVER join the view
 * itself. It groups over every review and the qual does not push through, so both a join and a keyed
 * `IN (…)` lookup time out. (The main app hit the same wall: resourceReview.service.ts.)
 */
export async function getReviewImageCounts(
  userId: number,
  query: ReviewQuery
): Promise<Record<number, number>> {
  const rows = await reviewPage(userId, query)
    .select((eb) => [
      'rr.id',
      eb
        .selectFrom('ImageResourceNew as ir')
        .innerJoin('Image as i', (join) =>
          join.onRef('i.id', '=', 'ir.imageId').onRef('i.userId', '=', 'rr.userId')
        )
        .select((agg) => agg.fn.count('i.id').distinct().as('count'))
        .whereRef('ir.modelVersionId', '=', 'rr.modelVersionId')
        .as('imageCount'),
    ])
    .execute();
  return Object.fromEntries(rows.map((row) => [row.id, Number(row.imageCount ?? 0)]));
}

// Reviews RECEIVED on this user's models (Retool's ReceivedReviews, behind the tab that was never
// ported). A different question from reviews written: a creator drawing a burst of 1★ reviews, or one
// whose models are reviewed only by a handful of accounts, is what this surfaces.
export type ReceivedReview = {
  id: number;
  createdAt: Date;
  rating: number | null;
  exclude: boolean | null;
  details: string | null;
  modelId: number | null;
  modelName: string | null;
  reviewerId: number;
  reviewer: string | null;
};

export async function getReceivedReviews(
  userId: number,
  limit = 100
): Promise<Capped<ReceivedReview>> {
  return (
    dbRead
      .selectFrom('ResourceReview as rr')
      .innerJoin('Model as m', 'm.id', 'rr.modelId')
      .innerJoin('User as u', 'u.id', 'rr.userId')
      .select([
        'rr.id',
        'rr.createdAt',
        'rr.rating',
        'rr.exclude',
        'rr.details',
        'rr.modelId',
        'm.name as modelName',
        'rr.userId as reviewerId',
        'u.username as reviewer',
      ])
      .where('m.userId', '=', userId)
      // Retool showed a creator's own reviews of their own models among the reviews they received; they
      // are self-authored and carry no signal about how the model was received.
      .where('rr.userId', '!=', userId)
      .orderBy('rr.createdAt', 'desc')
      .limit(limit + 1)
      .execute()
      .then((rows) => capped(rows, limit))
  );
}

// BOUNTIES (Retool's BountyList / BountyEntryList — a whole tab pair that was never ported). Both
// sides matter: bounties this user funded, and entries they submitted to others'.
export type UserBounty = {
  id: number;
  name: string;
  createdAt: Date;
  expiresAt: Date;
  complete: boolean;
  type: string;
  description: string | null;
  /** Summed across benefactors — Retool's join emitted one row per benefactor, so a bounty with three
   *  backers appeared three times, each showing only that backer's share. */
  unitAmount: number;
};

export async function getBounties(userId: number, limit = 100): Promise<Capped<UserBounty>> {
  const rows = await dbRead
    .selectFrom('Bounty as b')
    .leftJoin('BountyBenefactor as bb', 'bb.bountyId', 'b.id')
    .select((eb) => [
      'b.id',
      'b.name',
      'b.createdAt',
      'b.expiresAt',
      'b.complete',
      'b.type',
      'b.description',
      eb.fn.coalesce(eb.fn.sum<string>('bb.unitAmount'), sql<string>`0`).as('unitAmount'),
    ])
    .where('b.userId', '=', userId)
    .groupBy([
      'b.id',
      'b.name',
      'b.createdAt',
      'b.expiresAt',
      'b.complete',
      'b.type',
      'b.description',
    ])
    .orderBy('b.createdAt', 'desc')
    .limit(limit + 1)
    .execute();
  return capped(
    rows.map((r) => ({ ...r, unitAmount: Number(r.unitAmount) })),
    limit
  );
}

export type UserBountyEntry = {
  id: number;
  bountyId: number;
  bountyName: string;
  createdAt: Date;
  description: string | null;
};

export async function getBountyEntries(
  userId: number,
  limit = 25
): Promise<Capped<UserBountyEntry>> {
  return dbRead
    .selectFrom('BountyEntry as be')
    .innerJoin('Bounty as b', 'b.id', 'be.bountyId')
    .select(['be.id', 'be.bountyId', 'b.name as bountyName', 'be.createdAt', 'be.description'])
    .where('be.userId', '=', userId)
    .orderBy('be.createdAt', 'desc')
    .limit(limit + 1)
    .execute()
    .then((rows) => capped(rows, limit));
}

export type UserComment = {
  id: number;
  createdAt: Date;
  content: string;
  tosViolation: boolean | null;
  /** What the comment is ON. A reply carries its entity on its own row. */
  entityType: string;
  entityId: number;
  fp?: FpCommentState;
};

/** What each comment hangs off, by id. A comment with no row has no entry. */
export async function commentParents(
  commentIds: number[]
): Promise<Map<number, { type: string; id: number }>> {
  if (!commentIds.length) return new Map();
  const rows = await dbRead
    .selectFrom('CommentV3')
    .select(['id', 'entityType', 'entityId'])
    .where('id', 'in', commentIds)
    .execute();
  return new Map(rows.map((r) => [r.id, { type: r.entityType, id: r.entityId }]));
}

/** `at` is `createdAt::text`, which keeps CommentV3's microseconds; a JS Date would round them to
 *  milliseconds and the boundary would skip the rows sharing that millisecond. */
export const isCommentCursorAt = (at: string) =>
  /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{1,6})?[+-]\d{2}(:\d{2})?$/.test(at);

/** The user's live comments, matching `q` against the shown text when given. Tombstones keep their
 *  `userId`, so are excluded. */
const userComments = (userId: number, q?: string) =>
  dbRead
    .selectFrom('CommentV3')
    .where('userId', '=', userId)
    .where('deletedAt', 'is', null)
    .$if(!!q, (qb) => qb.where(plainTextSql(sql`content`), 'ilike', `%${escapeLike(q!)}%`));

/** Every comment the user wrote, on any surface, a page at a time. */
export async function getComments(
  userId: number,
  limit = 50,
  before?: ModActivityCursor,
  q?: string
): Promise<Capped<UserComment> & { next: ModActivityCursor | null }> {
  const rows = await userComments(userId, q)
    .select(['id', 'createdAt', 'content', 'tosViolation', 'entityType', 'entityId'])
    .select(sql<string>`"createdAt"::text`.as('cursorAt'))
    .$if(!!before, (qb) =>
      qb.where(sql<boolean>`("createdAt", "id") < (${before!.at}::timestamptz, ${before!.id})`)
    )
    .orderBy('createdAt', 'desc')
    .orderBy('id', 'desc')
    .limit(limit + 1)
    .execute();
  const { items, nextCursor } = takePage(
    rows,
    limit,
    (r): ModActivityCursor => ({ at: r.cursorAt, id: r.id })
  );
  const fp = await getFpCommentStates(
    items.filter((r) => r.entityType === 'featurePage').map((r) => r.id)
  );
  return {
    items: items.map(({ cursorAt: _, ...r }) => ({ ...r, fp: fp.get(r.id) })),
    truncated: !!nextCursor,
    next: nextCursor ?? null,
  };
}

export async function countComments(userId: number, q?: string): Promise<number> {
  const row = await userComments(userId, q)
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .executeTakeFirstOrThrow();
  return Number(row.n);
}

// REACTIONS GIVEN, grouped by the creator whose images were reacted to (Retool's ReactionsGrouped).
//
// Two lists in one query: the top `limit` by volume, plus up to `flagLimit` whose mix is majority
// Laugh/Cry/Dislike over `MIN_FLAGGED`. Volume alone misses harassment — on the account this was
// built for, the reported target sat at 64 of 21,840 reactions, outside the top ten.
//
// A per-minute burst count was tried and dropped: it does not discriminate (152 of 3,307 targets had
// a 20+/minute burst — what thumbing through a gallery looks like) and cost 22s against 4.4s.
// `ClickHouse.reactions.time` is NOT an alternative source for cadence: it is batch-flushed, so 43
// reactions 1.4s apart here share five timestamps there and read as a bot.
//
// `ReactionsAll` (every raw reaction row) is not ported: unbounded, and the top of this list answers
// what the raw rows were being scanned for.
//
// Reads a 744M-row table, so it stays off the page load — ~150ms at 22K reactions, 4.4s on the
// heaviest account sampled, bounded by the ImageReaction_userId index; the FILTERs and min/max ride
// the scan the count already pays for. `UserStat.reactionCountAllTime` is NOT this number: it counts
// reactions RECEIVED (51,775 received against 312 given, same account). The window functions total
// every group before the outer WHERE trims them, so the totals cost no extra round trip.

export type ReactionTarget = {
  userId: number;
  username: string | null;
  count: number;
  like: number;
  heart: number;
  laugh: number;
  cry: number;
  dislike: number;
  first: Date;
  last: Date;
  /** Laugh+Cry+Dislike as a fraction of `count`, 0..1. Computed here because the ranking needs it,
   *  and returned so the panel cannot arrive at a second answer to "which reactions are negative". */
  negativeShare: number;
  /** Majority Laugh/Cry/Dislike over `MIN_FLAGGED`. The PATTERN, not how the row was selected — a
   *  creator in the volume top-N carrying the same mix is flagged too. */
  flagged: boolean;
};
export type ReactionSummary = {
  total: number;
  creators: number;
  targets: ReactionTarget[];
  /** Every creator matching `flagged`, not just the `flagLimit` returned — rendering the cap as the
   *  total would read as the whole victim list. */
  flaggedTotal: number;
  /** Reactions this account GAVE AND TOOK BACK. `ImageReaction` is the live set, so an un-reacted row
   *  is simply gone from it — an account that reacted 350 times and removed all 350 is indistinguishable
   *  in Postgres from one that never reacted, and the panel rendered both as "None." Null when the
   *  event log could not be read, which must not read as zero. */
  removed: RemovedReactions | null;
};

/** From the ClickHouse `reactions` event log, which keeps the Create and the Delete. */
export type RemovedReactions = {
  days: number;
  given: number;
  removed: number;
  creators: number;
  /** Create→Delete pairs, and how many of those were undone inside a minute. Buzz is awarded on the
   *  Create and not clawed back, so a pair held for seconds is the earning pattern rather than a change
   *  of mind — the distinction the raw counts cannot make. */
  pairs: number;
  removedWithinAMinute: number;
  medianHeldSeconds: number | null;
};

type ReactionRow = ReactionTarget & { total: number; creators: number; flaggedTotal: number };

// flagLimit is generous because on a harassment account this half of the list IS the finding: the
// example that prompted it had 22 qualifying creators, the reported one fifteenth by share.
export async function getReactionTargets(
  userId: number,
  limit = 10,
  flagLimit = 20
): Promise<ReactionSummary> {
  const { rows } = await sql<ReactionRow>`
    WITH agg AS (
      SELECT i."userId" AS "targetId",
        count(*)::int AS count,
        count(*) FILTER (WHERE ir.reaction = 'Like')::int AS "like",
        count(*) FILTER (WHERE ir.reaction = 'Heart')::int AS heart,
        count(*) FILTER (WHERE ir.reaction = 'Laugh')::int AS laugh,
        count(*) FILTER (WHERE ir.reaction = 'Cry')::int AS cry,
        count(*) FILTER (WHERE ir.reaction = 'Dislike')::int AS dislike,
        min(ir."createdAt") AS first,
        max(ir."createdAt") AS last,
        (sum(count(*)) OVER ())::int AS total,
        (count(*) OVER ())::int AS creators
      FROM "ImageReaction" ir
      JOIN "Image" i ON i.id = ir."imageId"
      WHERE ir."userId" = ${userId}
      GROUP BY 1
    ), scored AS (
      SELECT a.*,
        (a.count >= ${MIN_FLAGGED} AND (a.laugh + a.cry + a.dislike) * 2 > a.count) AS flagged,
        ((a.laugh + a.cry + a.dislike)::float8 / a.count) AS "negativeShare"
      FROM agg a
    ), ranked AS (
      SELECT s.*,
        -- PARTITION BY flagged keeps the mix ranking inside the qualifying set; over every group,
        -- browse-heavy creators with a few hundred incidental Laughs take the slots and the
        -- 38-of-40 target never appears. Share, not absolute, for the same reason: 100% of 25
        -- outranks 55% of 400.
        (row_number() OVER (
           PARTITION BY s.flagged
           ORDER BY s."negativeShare" DESC, s.count DESC, s."targetId"
         ))::int AS by_negative,
        -- Ties are broken on targetId so a reload cannot silently swap which creators are shown.
        (row_number() OVER (ORDER BY s.count DESC, s."targetId"))::int AS by_count,
        (count(*) FILTER (WHERE s.flagged) OVER ())::int AS "flaggedTotal"
      FROM scored s
    )
    SELECT k."targetId" AS "userId", u.username, k.count, k."like", k.heart, k.laugh, k.cry,
           k.dislike, k.first, k.last, k."negativeShare", k.total, k.creators, k.flagged,
           k."flaggedTotal"
    FROM ranked k
    LEFT JOIN "User" u ON u.id = k."targetId"
    WHERE k.by_count <= ${limit}
       OR (k.flagged AND k.by_negative <= ${flagLimit})
    ORDER BY k.count DESC
  `.execute(dbRead);

  return {
    total: rows[0]?.total ?? 0,
    creators: rows[0]?.creators ?? 0,
    flaggedTotal: rows[0]?.flaggedTotal ?? 0,
    targets: rows.map(({ total: _t, creators: _c, flaggedTotal: _f, ...target }) => target),
    removed: await getRemovedReactions(userId),
  };
}

const REMOVED_REACTION_DAYS = 90;

/**
 * Did this account react and then take it back? `ImageReaction` keeps only live rows, so an account
 * that reacted 350 times and removed all 350 reads identically to one that never reacted — the case
 * this was reported for. Best-effort: ClickHouse being down annotates the panel, it does not blank it.
 */
async function getRemovedReactions(userId: number): Promise<RemovedReactions | null> {
  try {
    // Bounded on `time`, the table's sort key — `userId` is not indexed, so an unbounded read is all
    // 825M rows.
    const scope = `
      FROM default.reactions
      WHERE userId = ${userId}
        AND time > now() - INTERVAL ${REMOVED_REACTION_DAYS} DAY
        AND type IN ('Image_Create', 'Image_Delete')
    `;

    const ch = getClickhouse();
    // Two queries because the counts are over EVENTS and the hold times are over IMAGES — one row per
    // entityId, which the counts must not be collapsed to.
    const [[totals], [held]] = await Promise.all([
      ch.$query<{ given: string; removed: string; creators: string }>(`
        SELECT
          countIf(type = 'Image_Create') AS given,
          countIf(type = 'Image_Delete') AS removed,
          uniqExactIf(ownerId, type = 'Image_Create') AS creators
        ${scope}
      `),
      ch.$query<{ pairs: string; within: string; median: number | null }>(`
        SELECT count() AS pairs, countIf(seconds <= 60) AS within, median(seconds) AS median
        FROM (
          SELECT dateDiff(
            'second',
            minIf(time, type = 'Image_Create'),
            minIf(time, type = 'Image_Delete')
          ) AS seconds
          ${scope}
          GROUP BY entityId
          -- Both halves, so a still-live reaction contributes no pair.
          HAVING countIf(type = 'Image_Create') > 0 AND countIf(type = 'Image_Delete') > 0
        )
      `),
    ]);
    if (!totals) return null;
    return {
      days: REMOVED_REACTION_DAYS,
      given: Number(totals.given),
      removed: Number(totals.removed),
      creators: Number(totals.creators),
      pairs: Number(held?.pairs ?? 0),
      removedWithinAMinute: Number(held?.within ?? 0),
      medianHeldSeconds:
        held?.median === null || held?.median === undefined ? null : Math.round(held.median),
    };
  } catch (e) {
    console.error('[user-lookup] removed reactions unavailable', e);
    return null;
  }
}

export type UserCosmeticRow = {
  /** `${cosmeticId}:${claimKey}` — UserCosmetic's key is (userId, cosmeticId, claimKey), so the
   *  cosmetic id alone is not unique per user and collides for repeat claims. */
  key: string;
  /** Both halves of the key are carried separately: claimKey can itself contain a colon (it holds the
   *  buzzTransactionId on a shop grant), so removal must not re-split `key`. */
  cosmeticId: number;
  claimKey: string;
  name: string;
  type: string;
  equipped: boolean;
  obtainedAt: Date | null;
};

export async function getCosmetics(userId: number, limit = 50): Promise<Capped<UserCosmeticRow>> {
  const rows = await dbRead
    .selectFrom('UserCosmetic as uc')
    .innerJoin('Cosmetic as c', 'c.id', 'uc.cosmeticId')
    // `equippedAt` is the canonical "is this equipped" test, matching the main app. `equippedToId` is
    // the entity it is attached to, and is NULL for profile-level cosmetics that ARE equipped.
    .select(['uc.cosmeticId', 'uc.claimKey', 'c.name', 'c.type', 'uc.equippedAt', 'uc.obtainedAt'])
    .where('uc.userId', '=', userId)
    .orderBy('uc.obtainedAt', 'desc')
    .limit(limit + 1)
    .execute();
  return capped(
    rows.map((r) => ({
      key: `${r.cosmeticId}:${r.claimKey}`,
      cosmeticId: r.cosmeticId,
      claimKey: r.claimKey,
      name: r.name,
      type: String(r.type),
      equipped: r.equippedAt !== null,
      obtainedAt: r.obtainedAt,
    })),
    limit
  );
}

// BUZZ balances (Retool's GetAccountBuzz + GetGenBuzz + GetGreenBuzz — three queries, three colours;
// only yellow had been ported). An external HTTP call, so it never rides the page load. Best-effort:
// Buzz being down should not blank the rest of the panel.
export type UserBuzz = {
  balance: number;
  lifetimeBalance: number;
  /** Blue (generation) and green. Null when that account could not be read. */
  blue: number | null;
  green: number | null;
  /** Lifetime per colour. Retool showed all three; `getUserAccounts` returns balances only, so these
   *  come from the per-type account read. */
  blueLifetime: number | null;
  greenLifetime: number | null;
} | null;

export async function getBuzzBalance(userId: number): Promise<UserBuzz> {
  // `allSettled`, not `all`, because the failures are not equivalent: yellow is the balance a moderator
  // acts on and its loss blanks the panel, while a missing colour renders as `—` beside a yellow figure
  // that is still true. Typed reads throughout: untyped `/account/{id}` returns Yellow + Blue summed,
  // overstating Yellow by the user's generation balance.
  const [yellow, blue, green] = await Promise.allSettled([
    getBuzz().getUserBuzzByAccountType(userId, 'yellow'),
    getBuzz().getUserBuzzByAccountType(userId, 'blue'),
    getBuzz().getUserBuzzByAccountType(userId, 'green'),
  ]);

  if (yellow.status === 'rejected') {
    console.error('[user-lookup] buzz balance unavailable', yellow.reason);
    return null;
  }
  for (const colour of [blue, green]) {
    if (colour.status === 'rejected')
      console.error('[user-lookup] buzz colour balances unavailable', colour.reason);
  }

  const blueAcct = blue.status === 'fulfilled' ? blue.value : null;
  const greenAcct = green.status === 'fulfilled' ? green.value : null;

  return {
    balance: yellow.value.balance,
    lifetimeBalance: yellow.value.lifetimeBalance,
    blue: blueAcct?.balance ?? null,
    green: greenAcct?.balance ?? null,
    blueLifetime: blueAcct?.lifetimeBalance ?? null,
    greenLifetime: greenAcct?.lifetimeBalance ?? null,
  };
}

// COSMETIC SHOP PURCHASES (Retool's GetPurchases). Read from `UserCosmeticShopPurchases` rather than
// Retool's UserCosmetic→CosmeticShopItem join: that join matches any owned cosmetic that happens to
// have a shop listing, including ones granted rather than bought, and it cannot see `refunded` — so an
// already-refunded purchase looked identical to a live one, which is the one fact the refund flow
// needs.
export type ShopPurchase = {
  /** The purchase PK, and also the `claimKey` on the granted UserCosmetic row. */
  buzzTransactionId: string;
  cosmeticId: number | null;
  title: string;
  unitAmount: number;
  purchasedAt: Date;
  refunded: boolean;
};

export async function getShopPurchases(userId: number, limit = 50): Promise<Capped<ShopPurchase>> {
  return dbRead
    .selectFrom('UserCosmeticShopPurchases as p')
    .innerJoin('CosmeticShopItem as csi', 'csi.id', 'p.shopItemId')
    .select([
      'p.buzzTransactionId',
      'p.cosmeticId',
      'csi.title',
      'p.unitAmount',
      'p.purchasedAt',
      'p.refunded',
    ])
    .where('p.userId', '=', userId)
    .orderBy('p.purchasedAt', 'desc')
    .limit(limit + 1)
    .execute()
    .then((rows) => capped(rows, limit));
}

// MYSTERY BOXES a moderator granted this user. A grant has no purchase row, so they are found by
// sourceKey prefix.
export type GrantedBox = {
  sourceKey: string;
  boxName: string;
  /** When it was granted, or, once opened, when it was opened. */
  at: Date;
  state: 'held' | 'opened' | 'takenBack';
  /** What it gave, once opened. */
  reward: string | null;
};

export async function getGrantedBoxes(userId: number, limit = 50): Promise<Capped<GrantedBox>> {
  const prefix = `${escapeLike(MOD_GRANT_SOURCE_PREFIX)}%`;
  const [held, opened] = await Promise.all([
    dbRead
      .selectFrom('Item as i')
      .innerJoin('ItemDefinition as box', 'box.id', 'i.itemDefinitionId')
      .select(['i.sourceKey', 'box.name as boxName', 'i.createdAt as at'])
      .where('i.holderType', '=', 'user')
      .where('i.holderId', '=', userId)
      .where('i.sourceKey', 'like', prefix)
      .orderBy('i.createdAt', 'desc')
      .limit(limit + 1)
      .execute(),
    dbRead
      .selectFrom('BoxOpening as o')
      .innerJoin('ItemDefinition as box', 'box.id', 'o.boxDefinitionId')
      .leftJoin('ItemDefinition as reward', 'reward.id', 'o.rewardDefinitionId')
      .select([
        'o.boxSourceKey as sourceKey',
        'box.name as boxName',
        'o.createdAt as at',
        'o.rewardStatus',
        'reward.name as reward',
      ])
      .where('o.userId', '=', userId)
      .where('o.boxSourceKey', 'like', prefix)
      .orderBy('o.createdAt', 'desc')
      .limit(limit + 1)
      .execute(),
  ]);
  const rows: GrantedBox[] = [
    ...held.map((row) => ({ ...row, state: 'held' as const, reward: null })),
    ...opened.map(({ rewardStatus, ...row }) => ({
      ...row,
      state:
        rewardStatus === BOX_OPENING_REWARD_STATUS.granted
          ? ('opened' as const)
          : ('takenBack' as const),
    })),
  ].sort((a, b) => b.at.getTime() - a.at.getTime());
  return capped(rows, limit);
}

// Every badge, with whether this user holds it, for the grant picker.
export type GrantBadge = { id: number; name: string; data: unknown; owned: boolean };

// Every badge, not a page of them: the picker is a search-in-place grid, and a limit silently makes
// the rest ungrantable (the newest badges, the ones moderators are asked about, go first).
export async function getGrantBadges(userId: number): Promise<GrantBadge[]> {
  return (
    dbRead
      .selectFrom('Cosmetic as c')
      .select((eb) => [
        'c.id',
        'c.name',
        'c.data',
        eb
          .exists(
            eb
              .selectFrom('UserCosmetic as uc')
              .select('uc.cosmeticId')
              .whereRef('uc.cosmeticId', '=', 'c.id')
              .where('uc.userId', '=', userId)
            // Any claim key, as the shop counts ownership: a bought copy is keyed by its transaction,
            // and `grantCosmetic` would add a second one beside it.
          )
          .$castTo<boolean>()
          .as('owned'),
      ])
      .where('c.type', '=', 'Badge')
      // Newest first — a moderator asked to grant a badge is almost always asked about a recent one.
      .orderBy('c.id', 'desc')
      .execute()
  );
}

// NOTIFICATIONS the user has been sent (Retool's GetNotifications / ViewNotifications, which read the
// notifications database directly). This app has no connection to it, so it goes through the same
// service client the rest of the monorepo uses.
//
// Best-effort: the notifications app being down should not blank the panel it shares.
export type UserNotification = {
  id: number;
  type: string;
  category: string;
  createdAt: Date;
  read: boolean;
  /** The panel exists to answer "I was never warned". Type and date do not answer it — the body does.
   *  Enriched by the monolith downstream, so what is here is the raw payload. */
  details: Record<string, unknown>;
};

export async function getUserNotifications(
  userId: number,
  limit = 25
): Promise<Capped<UserNotification> | null> {
  try {
    const rows = await getNotifications().queryNotifications({ userId, limit: limit + 1 });
    return capped(
      rows.map((r) => ({
        id: r.id,
        type: r.type,
        category: r.category,
        createdAt: r.createdAt,
        read: r.read,
        details: r.details ?? {},
      })),
      limit
    );
  } catch (e) {
    console.error('[user-lookup] notifications unavailable', e);
    return null;
  }
}

// GENERATIONS OF THIS USER'S RESOURCES (Retool's GetModelVersions + GensPerResource, run as two steps).
// The reward-farming signal: a creator whose resources are generated with almost exclusively by a
// handful of accounts, or whose counts spike, is what this surfaces.
export type ResourceGeneration = {
  modelVersionId: number;
  modelId: number;
  modelName: string;
  versionName: string | null;
  count: number;
};

export async function getResourceGenerations(
  userId: number,
  days = 30,
  limit = 15
): Promise<ResourceGeneration[]> {
  const versions = await dbRead
    .selectFrom('ModelVersion as mv')
    .innerJoin('Model as m', 'm.id', 'mv.modelId')
    .select([
      'mv.id as modelVersionId',
      'm.id as modelId',
      'm.name as modelName',
      'mv.name as versionName',
    ])
    .where('m.userId', '=', userId)
    // Bounded because the id list is interpolated into ClickHouse unescaped and a prolific creator has
    // thousands of versions. Newest first — those are the ones a farming check is about.
    .orderBy('mv.id', 'desc')
    .limit(500)
    .execute();
  if (!versions.length) return [];

  const ids = versions.map((v) => v.modelVersionId).join(', ');
  const rows = await getClickhouse().$query<{ modelVersionId: string; count: string }>(`
    SELECT modelVersionId, sum(count) AS count
    FROM daily_resource_generation_counts
    WHERE createdDate >= subtractDays(toStartOfDay(now()), ${days})
      -- Upper bound because a legacy import left rows dated 2079 and 2120 holding a
      -- version's whole all-time total; they satisfy any open-ended window and would
      -- make a farming check read a lifetime count as this week's.
      AND createdDate <= today()
      AND modelVersionId IN (${ids})
    GROUP BY modelVersionId
    ORDER BY count DESC
    LIMIT ${limit}
  `);

  const byVersion = new Map(versions.map((v) => [v.modelVersionId, v]));
  return rows.flatMap((r) => {
    const v = byVersion.get(Number(r.modelVersionId));
    return v ? [{ ...v, count: Number(r.count) }] : [];
  });
}

// MODERATOR ACTIVITY (ticket §1.2e — "what was done to this account, and who did it")
//
// ModActivity keys content actions by CONTENT id, not user id, so there are two shapes: rows that point
// at the user directly (`user`, `impersonate`), and rows that point at something they own, reached by
// joining their content. Both use the (entityType, entityId, createdAt) index added when the table was
// made append-only.
//
// History only accrues from that migration forward — earlier rows were deduped in place by the unique
// index it dropped, so older accounts will look sparser than they were.
export type ModActivityRow = {
  id: number;
  activity: string;
  entityType: string;
  entityId: number | null;
  createdAt: Date;
  moderatorId: number | null;
  moderatorUsername: string | null;
  /** The entity's owner wrote it (an owner's own minor flag or review request), not a moderator. */
  byOwner: boolean;
};

const ACTIVITY_CONTENT = [
  ['image', 'Image'],
  ['model', 'Model'],
  ['article', 'Article'],
] as const;

const DIRECT_ACTIVITY_TYPES = ['user', 'impersonate'] as const;

/** Every filter applies in SQL, never over the result: the sources below are each limited and then
 *  merged, so narrowing afterwards shrinks a window the discarded rows already truncated. */
export type ModActivityScope = {
  userId: number;
  bucket?: 'enforcement' | 'rating';
  /** An `activityGroup` key: `buzz:send` matches every send, `minor:true` only itself. */
  activity?: string;
  entityType?: string;
  before?: ModActivityCursor;
};

/** One query per place an account's activity can live, all over `ModActivity` so they share filters.
 *
 *  Owned content is matched with `= ANY(ARRAY(subquery))`, not a join. The largest creator owns ~860k
 *  images, and a join lets the planner walk the global `createdAt` index backwards until it finds
 *  enough of them — 6s for a rare activity and worse for each older page. The array pins the plan to
 *  the account's own ids on the (entityType, entityId, createdAt) index: ~1s there, ~20ms for most. */
function activitySources({ userId, bucket, activity, entityType, before }: ModActivityScope) {
  const wants = (type: string) => !entityType || entityType === type;
  const direct = DIRECT_ACTIVITY_TYPES.filter(wants);
  const sources = direct.length
    ? [
        dbRead
          .selectFrom('ModActivity as ma')
          .where('ma.entityType', 'in', direct)
          .where('ma.entityId', '=', userId),
      ]
    : [];
  for (const [type, table] of ACTIVITY_CONTENT) {
    if (!wants(type)) continue;
    const owned = dbRead
      .selectFrom(table as 'Image')
      .select('id')
      .where('userId', '=', userId);
    sources.push(
      dbRead
        .selectFrom('ModActivity as ma')
        .where('ma.entityType', '=', type)
        .where(sql<boolean>`ma."entityId" = ANY(ARRAY(${owned}))`)
    );
  }

  // Only a key `activityGroup` itself produces for a family matches as a prefix, so the page and the
  // summary's counts select the same rows — a bare `buzz` must not sweep in every send and deduct.
  const family = !!activity && isFamilyGroup(activity);
  return sources.map((qb) =>
    qb
      .$if(bucket === 'enforcement', (q) =>
        q
          .where('ma.activity', 'not in', RATING_ACTIVITIES)
          // An owner's own minor flag or review request is not enforcement: unfiltered, an owner
          // could push every moderator action off the capped history the next strike is decided on.
          .where(sql.raw<boolean>(notOwnerWrittenSql('ma')))
      )
      .$if(bucket === 'rating', (q) => q.where('ma.activity', 'in', RATING_ACTIVITIES))
      .$if(!!activity, (q) =>
        q.where((eb) =>
          family
            ? eb.or([
                eb('ma.activity', '=', activity!),
                eb('ma.activity', 'like', `${escapeLike(activity!)}:%`),
              ])
            : eb('ma.activity', '=', activity!)
        )
      )
      // A row-value comparison against the same (createdAt, id) ordering the pages are read in; two
      // OR'd predicates are the classic way to drop or repeat the boundary row.
      .$if(!!before, (q) =>
        q.where(sql<boolean>`(ma."createdAt", ma.id) < (${before!.at}::timestamp, ${before!.id})`)
      )
  );
}

const newestFirst = (a: { createdAt: Date; id: number }, b: { createdAt: Date; id: number }) =>
  b.createdAt.getTime() - a.createdAt.getTime() || b.id - a.id;

export async function getModActivity(
  userId: number,
  limit = 40,
  bucket?: 'enforcement' | 'rating'
): Promise<ModActivityRow[]> {
  return (await readModActivity({ userId, bucket }, limit)).map(({ cursorAt: _, ...row }) => row);
}

export async function getModActivityPage(
  scope: ModActivityScope,
  pageSize = 50
): Promise<{ rows: ModActivityRow[]; next: ModActivityCursor | null }> {
  const { items, nextCursor } = takePage(
    await readModActivity(scope, pageSize + 1),
    pageSize,
    (r): ModActivityCursor => ({ at: r.cursorAt, id: r.id })
  );
  return { rows: items.map(({ cursorAt: _, ...row }) => row), next: nextCursor ?? null };
}

/** What the account's history holds, for the filter options — read from the whole history, not from
 *  a page, or an action older than the page could never be selected. */
export async function getModActivitySummary(
  userId: number,
  bucket?: 'enforcement' | 'rating'
): Promise<ModActivityCount[]> {
  const rows = (
    await Promise.all(
      activitySources({ userId, bucket }).map((qb) =>
        qb
          .select(['ma.activity', 'ma.entityType'])
          .select((eb) => eb.fn.countAll<string>().as('count'))
          .groupBy(['ma.activity', 'ma.entityType'])
          .execute()
      )
    )
  ).flat();

  const counts = new Map<string, ModActivityCount>();
  for (const r of rows) {
    const activity = activityGroup(r.activity);
    const entityType = r.entityType ?? '';
    const key = `${activity}\u0000${entityType}`;
    const entry = counts.get(key) ?? { activity, entityType, count: 0 };
    entry.count += Number(r.count);
    counts.set(key, entry);
  }
  return [...counts.values()];
}

async function readModActivity(
  scope: ModActivityScope,
  limit: number
): Promise<(ModActivityRow & { cursorAt: string })[]> {
  const rows = (
    await Promise.all(
      activitySources(scope).map((qb) =>
        qb
          .select([
            // `id` is the UI's key and the cursor's tie-break — ModActivity is append-only now, so two
            // rows can share (createdAt, activity, entityId).
            'ma.id',
            'ma.activity',
            'ma.entityType',
            'ma.entityId',
            'ma.createdAt',
            'ma.userId',
          ])
          .select(sql<string>`to_char(ma."createdAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS')`.as('cursorAt'))
          .select(sql<boolean>`NOT ${sql.raw(notOwnerWrittenSql('ma'))}`.as('byOwner'))
          .orderBy('ma.createdAt', 'desc')
          .orderBy('ma.id', 'desc')
          .limit(limit)
          .execute()
      )
    )
  )
    .flat()
    .sort(newestFirst)
    .slice(0, limit);

  return (await withModerators(rows)).map((r) => ({ ...r, entityType: r.entityType ?? '' }));
}

// RETOOL-ERA MODERATION HISTORY (`ReToolActions`, 131k rows).
//
// This table has NO target column — the account is embedded in free text, e.g.
// `BAN: User tipclub5org1 12895025` or `Strike 1 on user 674388`. So the only way to attribute a row to
// an account is to match the id inside the string, with a word boundary so 1290051 does not also match
// 12900510. Format-agnostic on purpose: the phrasing varies by app and by year, and a prefix-based
// parser misses the older rows entirely.
//
// Seq scan by necessity (no index supports this, and one on a free-text column would not help a
// substring match) — measured at ~80ms over the full table, which is fine for a single lookup and is
// why it is a separate call rather than part of the account bundle.
//
// `User` is a Retool DISPLAY NAME, not a Civitai account, and only 5 of 37 map to one. It is shown
// as-is; a name -> userId mapping is a separate migration.
export type RetoolActivityRow = {
  id: number;
  at: Date;
  moderator: string | null;
  app: string | null;
  action: string | null;
};

export async function getRetoolActivity(userId: number, limit = 25): Promise<RetoolActivityRow[]> {
  const rows = await getModeratorDb()
    .selectFrom('ReToolActions')
    .select(['id', 'Event as at', 'User as moderator', 'App as app', 'ActionType as action'])
    // 🔴 The id must follow a SUBJECT LABEL, not merely be a standalone number. `ActionType` is free
    // text and many rows carry more than one — `ToS 5 images from <id>`, `Strike 2 on user <id>`,
    // `Banned 47 accounts` — so a bare word-boundary match attributed every image COUNT and strike
    // number to whichever account shares that value: a low id matched thousands of unrelated rows.
    // Anchoring costs nothing — on real subject ids both forms return identical rows.
    //
    // `from ` requires digits immediately after, which is what excludes `ToS N images from modelId
    // <id>` — that number is a MODEL id, not this account.
    //
    // `\\y` and not `\y`: in a template literal `\y` is an unrecognised escape and collapses to a bare
    // `y`, so the pattern silently became `y<id>y` and matched nothing.
    .where(
      sql<boolean>`"ActionType" ~ ('(from |[Uu]ser |[Uu]serID |on user |for user |to \\()' || ${String(
        userId
      )} || '\\y')`
    )
    .orderBy('Event', 'desc')
    .limit(limit)
    .execute();
  return rows as RetoolActivityRow[];
}

// IMAGE REMOVALS, from ClickHouse `default.images`. ModActivity finds image actions through the account's
// current Image rows, and a blocked image is hard-deleted from Postgres after 7 days, so its removal
// drops off that list. This log is keyed by owner and survives the delete.
//
// Owner is recorded from 2024 on; 2023 rows carry ownerId 0 and cannot be attributed. `ownerId` is not
// in the sort key (time, imageId, userId), but the table is small enough that the scan measured
// 164–237ms on the two largest accounts (~39k and ~33k removals).
//
// A non-owner `Delete` is not always a moderator: several frequent actors are not moderators today
// (former moderators, or collaborators), so the actor's current role is returned for the UI to show.
export type ImageRemovalRow = {
  key: string;
  type: 'DeleteTOS' | 'Delete' | 'Restore';
  at: string;
  imageId: number;
  actorId: number;
  actorUsername: string | null;
  actorIsModerator: boolean;
  tosReason: string | null;
  violationType: string | null;
};

export type ImageRemovalCounts = { tos: number; deletedByOthers: number; restored: number };

export type ImageRemovalCursor = { at: string; imageId: number };

const REMOVALS_SCOPE = (userId: number) => `ownerId = ${userId}
  AND (type IN ('DeleteTOS', 'Restore') OR (type = 'Delete' AND userId != ownerId))`;

/**
 * Ends every page on a whole (time, imageId) group. No column is unique per row — one image can be
 * removed and restored in the same second, and a DeleteTOS can repeat — so a plain keyset cursor drops
 * whichever row of a tie falls past the page edge. A page runs over `pageSize` by at most the size
 * of its last group. Not a whole second: a bulk removal logs hundreds of rows in one second.
 */
export async function getImageRemovals(
  userId: number,
  before?: ImageRemovalCursor,
  pageSize = 50
): Promise<{
  rows: ImageRemovalRow[];
  next: ImageRemovalCursor | null;
  counts: ImageRemovalCounts;
}> {
  // The ClickHouse helper interpolates with NO escaping.
  if (before && !(isClickhouseDateTime(before.at) && Number.isInteger(before.imageId)))
    throw new Error('[image-removals] malformed cursor');
  const scope = REMOVALS_SCOPE(userId);
  const olderThan = before
    ? `AND (time, imageId) < (toDateTime('${before.at}'), ${before.imageId})`
    : '';
  const ch = getClickhouse();

  const [keys, countRows] = await Promise.all([
    ch.$query<{ time: string; imageId: string }>(`
      SELECT time, imageId FROM default.images WHERE ${scope} ${olderThan}
      ORDER BY time DESC, imageId DESC LIMIT ${pageSize + 1}
    `),
    ch.$query<{ tos: string; deletedByOthers: string; restored: string }>(`
      SELECT countIf(type = 'DeleteTOS') AS tos, countIf(type = 'Delete') AS deletedByOthers,
             countIf(type = 'Restore') AS restored
      FROM default.images WHERE ${scope}
    `),
  ]);
  const counts = {
    tos: Number(countRows[0]?.tos ?? 0),
    deletedByOthers: Number(countRows[0]?.deletedByOthers ?? 0),
    restored: Number(countRows[0]?.restored ?? 0),
  };
  if (!keys.length) return { rows: [], next: null, counts };

  const edge = keys[Math.min(pageSize, keys.length) - 1];
  const boundary = { at: edge.time, imageId: Number(edge.imageId) };
  // Enum order puts Restore after the removals, so DESC lists a same-second restore above its removal.
  const rows = await ch.$query<{
    type: ImageRemovalRow['type'];
    time: string;
    imageId: string;
    userId: string;
    tosReason: string | null;
    violationType: string | null;
  }>(`
    SELECT type, time, imageId, userId, tosReason, violationType
    FROM default.images
    WHERE ${scope} ${olderThan}
      AND (time, imageId) >= (toDateTime('${boundary.at}'), ${boundary.imageId})
    ORDER BY time DESC, imageId DESC, type DESC
  `);

  const actors = await usersByIds(rows.map((r) => Number(r.userId)));
  return {
    rows: rows.map((r, i) => {
      const actorId = Number(r.userId);
      const actor = actors.get(actorId);
      return {
        // The table has no row id and a (time, imageId, type) triple can repeat; the page is replaced
        // whole on every move, so a positional suffix is stable enough.
        key: `${r.time}:${r.imageId}:${r.type}:${i}`,
        type: r.type,
        at: clickhouseDate(r.time),
        imageId: Number(r.imageId),
        actorId,
        actorUsername: actor?.username ?? null,
        actorIsModerator: !!actor?.isModerator,
        tosReason: r.tosReason,
        violationType: r.violationType,
      };
    }),
    // A page that filled up may have older rows; when the extra row shared the boundary group it is
    // already on this page, and the next fetch simply comes back empty.
    next: keys.length > pageSize ? boundary : null,
    counts,
  };
}

// TRAINING RUNS (Retool's NewSubmittedTrainsBrett). The summary line is what a moderator acts on: what
// was trained, from what, how far it got, how much it cost and whether it is public.
//
// `params` is Retool's ~20 hyperparameters, which this file previously dropped as debugging detail. The
// mod team asked for them back ("display the metadata of the training"), so the whole object is carried
// rather than a chosen subset: the key set varies by engine — around 30 across the corpus, with
// `ecosystem`/`lr`/`epochs` on newer runs and `unetLR`/`maxTrainEpochs` on older ones — so enumerating
// columns would silently drop whatever a new engine adds.
export type TrainingRun = {
  modelVersionId: number;
  modelId: number;
  modelName: string | null;
  name: string | null;
  baseModel: string | null;
  trainingType: string | null;
  status: string | null;
  numImages: number | null;
  sharedDataset: boolean;
  currentEpoch: number | null;
  maxEpochs: number | null;
  buzzCost: number | null;
  startedAt: string | null;
  submittedAt: string | null;
  completedAt: string | null;
  engine: string | null;
  params: Record<string, unknown> | null;
  /** Submissions against this ONE version. A retrain reuses the row, so a version is not a run. */
  submitCount: number | null;
  history: { time: string; status: string }[] | null;
};

export async function getTrainingRuns(
  userId: number,
  limit = 25,
  { charges = true }: { charges?: boolean } = {}
): Promise<{ runs: TrainingRun[]; truncated: boolean; charges: TrainingCharges | null }> {
  const rows = await dbRead
    .selectFrom('Model as m')
    .innerJoin('ModelVersion as mv', 'mv.modelId', 'm.id')
    // Retool filtered `type = 'Training Data' OR type IS NULL` in the WHERE, which drops a version whose
    // only files are of another type. Moving it into the join keeps the run visible with no file.
    //
    // DISTINCT ON because the join is one-to-many: 287 trained versions carry more than one Training
    // Data file (max 7). Retool got away with it by presenting a FILE table; this presents RUNS, so
    // without the dedupe one run rendered up to seven times, produced a duplicate {#each} key, and ate
    // the row budget — 25 rows could be 19 distinct runs.
    .distinctOn('mv.id')
    .leftJoin('ModelFile as mf', (join) =>
      join.onRef('mf.modelVersionId', '=', 'mv.id').on('mf.type', '=', 'Training Data')
    )
    .select([
      'mv.id as modelVersionId',
      'm.id as modelId',
      'm.name as modelName',
      'mv.name',
      'mv.trainingStatus',
      sql<string | null>`mv."trainingDetails"::json ->> 'baseModel'`.as('baseModel'),
      sql<string | null>`mv."trainingDetails"::json ->> 'type'`.as('trainingType'),
      sql<string | null>`mv."trainingDetails"::json -> 'params' ->> 'engine'`.as('engine'),
      sql<Record<string, unknown> | null>`mv."trainingDetails"::jsonb -> 'params'`.as('params'),
      sql<
        number | null
      >`nullif(mv."trainingDetails"::json -> 'params' ->> 'maxTrainEpochs', '')::int`.as(
        'maxEpochs'
      ),
      sql<number | null>`nullif(mf.metadata::json ->> 'numImages', '')::int`.as('numImages'),
      sql<string | null>`mf.metadata::json ->> 'shareDataset'`.as('sharedDataset'),
      sql<number | null>`json_array_length(mf.metadata::json -> 'trainingResults' -> 'epochs')`.as(
        'currentEpoch'
      ),
      // Cost is the sum of the `credit` entries in transactionData; older rows carry only a
      // transactionId with no amount, and those read as unknown rather than zero.
      sql<number | null>`(
        SELECT sum((x.val ->> 'amount')::int)
        FROM jsonb_array_elements(mf.metadata::jsonb -> 'trainingResults' -> 'transactionData') AS x(val)
        WHERE x.val ->> 'type' = 'credit'
      )`.as('buzzCost'),
      sql<string | null>`coalesce(
        mf.metadata::json -> 'trainingResults' ->> 'startedAt',
        mf.metadata::json -> 'trainingResults' ->> 'start_time'
      )`.as('startedAt'),
      sql<string | null>`mf.metadata::json -> 'trainingResults' ->> 'submittedAt'`.as(
        'submittedAt'
      ),
      sql<string | null>`coalesce(
        mf.metadata::json -> 'trainingResults' ->> 'completedAt',
        mf.metadata::json -> 'trainingResults' ->> 'end_time'
      )`.as('completedAt'),
      // Guarded on the type rather than run bare: `jsonb_array_elements` raises on a non-array, which
      // would take down the whole /api/user-account payload, not just this panel.
      sql<{ time: string; status: string }[] | null>`
        CASE WHEN jsonb_typeof(mf.metadata::jsonb -> 'trainingResults' -> 'history') = 'array'
             THEN mf.metadata::jsonb -> 'trainingResults' -> 'history' END
      `.as('history'),
      sql<number | null>`
        CASE WHEN jsonb_typeof(mf.metadata::jsonb -> 'trainingResults' -> 'history') = 'array' THEN (
          SELECT count(*)::int
          FROM jsonb_array_elements(mf.metadata::jsonb -> 'trainingResults' -> 'history') AS h(val)
          WHERE h.val ->> 'status' = 'Submitted'
        ) END
      `.as('submitCount'),
    ])
    .where('mv.uploadType', '=', 'Trained')
    .where('m.userId', '=', userId)
    // DISTINCT ON fixes the leading ORDER BY; `mf.id desc` picks the newest file per version.
    .orderBy('mv.id', 'desc')
    .orderBy('mf.id', 'desc')
    .limit(limit + 1)
    .execute();

  // 2,248 users have more than 25 trained versions. Capping without saying so let the panel offer
  // "Show all 25" on an account with hundreds — the opposite of what a mass-production check needs.
  const truncated = rows.length > limit;
  const runs = rows.slice(0, limit).map((r) => ({
    modelVersionId: r.modelVersionId,
    modelId: r.modelId,
    modelName: r.modelName,
    name: r.name,
    baseModel: r.baseModel,
    trainingType: r.trainingType,
    status: r.trainingStatus === null ? null : String(r.trainingStatus),
    numImages: r.numImages,
    sharedDataset: r.sharedDataset === 'true',
    currentEpoch: r.currentEpoch,
    maxEpochs: r.maxEpochs,
    buzzCost: r.buzzCost === null ? null : Number(r.buzzCost),
    startedAt: r.startedAt,
    submittedAt: r.submittedAt,
    completedAt: r.completedAt,
    engine: r.engine,
    submitCount: r.submitCount === null ? null : Number(r.submitCount),
    history: r.history,
    params: r.params,
  }));

  return { runs, truncated, charges: charges ? await getTrainingCharges(userId, runs) : null };
}

export type TrainingChargeRow = {
  id: string;
  date: string;
  buzz: number;
  /** The run's own id in the orchestrator, `<userId>-<timestamp>`. Carried on every charge since
   *  2024-10; older ones have none. It is all the identity a deleted run has left. */
  workflowId: string | null;
};

export type TrainingCharges = {
  count: number;
  buzz: number;
  first: string | null;
  last: string | null;
  /** Charges with no surviving run — the deleted ones, newest first. Capped; `truncated` says so. */
  unmatched: TrainingChargeRow[];
  truncated: boolean;
};

/** Widest gap seen between a charge and the run's own `submittedAt` is under a second; a minute of slack
 *  absorbs clock skew without being wide enough to swallow a genuinely separate submission. */
const CHARGE_MATCH_MS = 60_000;

const MAX_UNMATCHED = 200;

/**
 * Charges this account was billed that no surviving run accounts for — the deleted runs.
 *
 * 🔴 Dates arrive in both shapes (zone-marked from `getTrainingCharges`, raw ClickHouse elsewhere) and
 * are compared, not displayed — parsing one as local shifts it and matches nothing, which fails as
 * "all runs deleted" on a healthy account. Pinned by a test.
 */
export function unaccountedCharges(
  charges: TrainingChargeRow[],
  submitTimes: (string | null)[]
): TrainingChargeRow[] {
  const submitted = submitTimes.flatMap((time) => {
    const ms = time ? utcMs(time) : NaN;
    return Number.isNaN(ms) ? [] : [ms];
  });
  return charges.filter((charge) => {
    const ms = utcMs(charge.date);
    if (Number.isNaN(ms)) return true;
    return !submitted.some((t) => Math.abs(t - ms) <= CHARGE_MATCH_MS);
  });
}

/**
 * Every training this account has PAID for, from the Buzz ledger, minus the ones a surviving run
 * already accounts for.
 *
 * The rows above cannot answer "how many trainings has this account run": `remove-old-drafts` issues a
 * raw `DELETE FROM "Model"` for any Draft model untouched for 30 days, so a run that was never published
 * takes its version, its training file and its whole record with it. One ledger entry is written per
 * submission (verified: an account holding 24 charges and one surviving version, with the survivor's
 * `submittedAt` matching its charge to the second), and ClickHouse keeps them back to 2023 unpruned.
 *
 * So the ledger is the run LIST, not just a count: every charge is a submission, and the ones that match
 * no surviving run are exactly the runs whose record was deleted.
 *
 * Fails soft. This is a footnote on one panel, and the endpoint that calls it is a single `Promise.all`
 * over twelve queries — a ClickHouse blip must not take the other eleven panels down with it.
 */
async function getTrainingCharges(
  userId: number,
  runs: TrainingRun[]
): Promise<TrainingCharges | null> {
  try {
    const rows = await getClickhouse().$query<{
      id: string;
      date: string;
      buzz: string;
      workflowId: string;
    }>(`
      SELECT
        transactionId AS id,
        date,
        amount AS buzz,
        JSONExtractString(details, 'workflowId') AS workflowId
      FROM buzzTransactions
      WHERE type = 'training' AND fromAccountId = ${Math.trunc(userId)}
    `);
    if (!rows.length) return null;
    // Sorted here, not in the query: `ORDER BY date DESC` on this 1.5B-row table measured 13-30s+
    // against 0.4-0.55s without it. There was no LIMIT, so only the order moves.
    const at = (date: string) => utcMs(date) || 0;
    rows.sort((a, b) => at(b.date) - at(a.date));

    // A retrain reuses the version, so one run can account for several charges — every `Submitted` in
    // its history is one. `submittedAt` covers the ~8% of files with no history array.
    const submitTimes = runs.flatMap((run) => [
      ...(run.history ?? []).filter((h) => h.status === 'Submitted').map((h) => h.time),
      run.submittedAt,
    ]);

    const unmatched = unaccountedCharges(
      rows.map((r) => ({
        id: r.id,
        date: clickhouseDate(r.date),
        buzz: Number(r.buzz),
        workflowId: r.workflowId || null,
      })),
      submitTimes
    );

    return {
      count: rows.length,
      buzz: rows.reduce((sum, r) => sum + Number(r.buzz), 0),
      first: clickhouseDate(rows[rows.length - 1]?.date ?? '') || null,
      last: clickhouseDate(rows[0]?.date ?? '') || null,
      unmatched: unmatched.slice(0, MAX_UNMATCHED),
      truncated: unmatched.length > MAX_UNMATCHED,
    };
  } catch {
    return null;
  }
}

// BUZZ HISTORY (Retool's Receipts + Payments, which were two queries and two tables on the page).
//
// `buzzTransactions` is 1.5B rows partitioned by month, so the window bound prunes partitions as well as
// rows — Retool bounded it too (`buzzDateTime`). Even bounded to 90 days this measures ~2.5s: the table
// sorts by date ASCENDING and this reads it descending. Hence its own endpoint.
const BUZZ_COLORS: Record<string, string> = {
  user: 'Yellow',
  yellow: 'Yellow',
  generation: 'Blue',
  blue: 'Blue',
  green: 'Green',
};

/** See `USER_ACCOUNT_TYPES` in `buzz-accounts.ts`. */
const USER_ACCOUNT_TYPES = new Set<string>(USER_ACCOUNT_TYPE_LIST);

const counterpartyLabel = (accountType: string, id: number) =>
  id === 0 ? 'Civitai' : accountType || `account ${id}`;

type BuzzRow = {
  transactionId: string;
  date: string;
  amount: string;
  accountType: string;
  type: string;
  description: string;
  externalTransactionId: string;
  counterpartyId: string;
  counterpartyType: string;
};

/**
 * Two queries, each with its own cap, because the sides are wildly asymmetric: an account earning
 * reaction rewards takes thousands of receipts a week against a handful of payments. Selecting both
 * sides under ONE cap lets the busy side consume the whole of it — measured on user 2557503, all 200
 * rows of a 90-day window were receipts spanning the most recent two days, so every one of its 128
 * payments was invisible and the 10k Buzz Creator Shop fee that prompted this was unfindable.
 */
/**
 * 🔴 `$query` interpolates and does NOT escape, so a type reaching the SQL is validated here rather
 * than trusted. A closed list would go stale as transaction types are added — every value this column
 * holds is a bare identifier, so the shape is the check, and anything else is dropped to "no filter"
 * rather than passed through.
 */
const buzzTypeFilter = (type?: string) =>
  type && /^[A-Za-z]{1,32}$/.test(type) ? `AND type = '${type}'` : '';

const buzzSideQuery = (
  userId: number,
  direction: 'in' | 'out',
  days: number,
  limit: number,
  type?: string
) => {
  const mine = direction === 'in' ? 'toAccount' : 'fromAccount';
  const theirs = direction === 'in' ? 'fromAccount' : 'toAccount';
  return `
    SELECT
      transactionId,
      date,
      amount,
      -- OUR side, not the counterparty's. Which colour of Buzz this account received or spent is the
      -- point; the other side's type is a different fact. Reading the wrong side mislabels the most
      -- common row on the table (a yellow-to-blue reward reads as Yellow when Blue was received), and
      -- Yellow vs Blue is exactly the distinction a farming investigation turns on. Matches the main
      -- app's buzz.service.ts.
      ${mine}Type AS accountType,
      ${theirs}Type AS counterpartyType,
      type,
      description,
      externalTransactionId,
      ${theirs}Id AS counterpartyId
    FROM default.buzzTransactions
    WHERE date > now() - INTERVAL ${days} DAY
      AND ${mine}Id = ${userId}
      ${buzzTypeFilter(type)}
    ORDER BY date DESC
    LIMIT ${limit + 1}
  `;
};

/**
 * The types this account actually has on this side of the ledger, over the whole window rather than
 * the page.
 *
 * The dropdown used to be built from the loaded rows, which made it a list of what survived the cap —
 * so a type pushed out by reward volume could not even be selected, let alone reached. An aggregate,
 * so it costs nothing next to the row fetch: measured at tens of milliseconds on the heaviest account.
 */
const buzzTypesQuery = (userId: number, direction: 'in' | 'out', days: number) => `
  SELECT DISTINCT type
  FROM default.buzzTransactions
  WHERE date > now() - INTERVAL ${days} DAY
    AND ${direction === 'in' ? 'toAccount' : 'fromAccount'}Id = ${userId}
  ORDER BY type
`;

const placementOf = (
  p: PlacementParties | undefined,
  users: Map<number, { username: string | null }>
): BuzzTransaction['placement'] =>
  p
    ? {
        id: p.placementId,
        surface: p.surface,
        placerId: p.placerId,
        placerName: users.get(p.placerId)?.username ?? null,
        ownerId: p.ownerId,
        ownerName: users.get(p.ownerId)?.username ?? null,
      }
    : null;

/**
 * ONE side of the ledger — payments (money out) or receipts (money in).
 *
 * Per side, not per request, because the two columns carry independent filters and a shared request
 * made every one of them reload the other: changing the receipts type blanked the payments column and
 * re-ran its query for an answer that had not changed.
 *
 * Retool ran these as two queries too (`Payments` / `Receipts`), shown side by side with their own
 * filters. One merged list cannot answer "what did this account spend" without the reader sorting it by
 * eye, which is the question a farming or chargeback investigation actually asks.
 */
export async function getBuzzLedgerSide(
  userId: number,
  side: 'payments' | 'receipts',
  days = 90,
  {
    limit = 200,
    includeBank = true,
    type,
  }: {
    limit?: number;
    /** `includeBank` is an access decision, not a filter — see the caller. */
    includeBank?: boolean;
    /** Narrows server-side, ahead of the cap. */
    type?: string;
  } = {}
): Promise<{
  rows: BuzzTransaction[];
  days: number;
  limit: number;
  truncated: boolean;
}> {
  const direction = side === 'receipts' ? 'in' : 'out';
  const ch = getClickhouse();
  // The cap applies AFTER the type filter, which is the whole point: selecting a type re-queries for
  // `limit` rows OF THAT TYPE rather than narrowing the mixed page already fetched. An account taking
  // thousands of rewards a week filled the cap inside two days, so every older purchase, tip or
  // chargeback was unreachable at any window — filtering could only ever shrink what was already there.
  const rows = await ch.$query<BuzzRow>(buzzSideQuery(userId, direction, days, limit, type));

  const truncated = rows.length > limit;
  const page = rows.slice(0, limit);

  // A counterparty id is only a USER id when the counterparty is a user-held account. Other account
  // types reuse the same integer space: `creatorProgramBank`'s account ids are also real, unrelated
  // user ids — resolving them would name an innocent creator as the counterparty of every Creator
  // Program transfer.
  const resolvable = page.filter((r) => USER_ACCOUNT_TYPES.has(r.counterpartyType));
  // A placement's legs run through the escrow account, so the counterparty on the row is account 0;
  // the placement itself names who paid and who was paid. Only escrow rows are read as legs, so no
  // other row's reference can borrow a placement's parties.
  const escrowRef = (r: BuzzRow) =>
    Number(r.counterpartyId) === 0 ? r.externalTransactionId : null;
  // The labels are extra: if this read fails the rows still show, without them.
  const placements = await getPlacementParties(page.map(escrowRef)).catch((e) => {
    console.error('[user-lookup] placement parties unavailable', e);
    return new Map<number, PlacementParties>();
  });
  const ids = [
    ...new Set([
      ...resolvable.map((r) => Number(r.counterpartyId)),
      ...[...placements.values()].flatMap((p) => [p.placerId, p.ownerId]),
    ]),
  ].filter((id) => id > 0);
  const byId = await usersByIds(ids);

  const mapped: BuzzTransaction[] = page.map((r) => {
    const id = Number(r.counterpartyId);
    const isUser = USER_ACCOUNT_TYPES.has(r.counterpartyType) && id > 0;
    return {
      transactionId: r.transactionId,
      // ClickHouse returns `YYYY-MM-DD HH:MM:SS` with no zone; `new Date()` would read that as LOCAL
      // time and shift every row by the viewer's offset, putting it on a different day from the IP and
      // prompt timestamps it is meant to line up with.
      date: clickhouseDate(r.date),
      direction,
      amount: Number(r.amount),
      color: BUZZ_COLORS[r.accountType] ?? r.accountType,
      type: r.type,
      description: r.description,
      counterpartyId: id,
      counterpartyName: isUser ? byId.get(id)?.username ?? null : null,
      counterpartyLabel: isUser ? null : counterpartyLabel(r.counterpartyType, id),
      externalTransactionId: r.externalTransactionId || null,
      placement: placementOf(placements.get(placementIdOf(escrowRef(r)) ?? 0), byId),
    };
  });

  // Retool restricted `bank` rows to admins. Filtered after mapping rather than in the ClickHouse
  // WHERE so `truncated` still describes the real window — a moderator who cannot see bank rows must
  // not also be told the window was shorter than it was.
  const visible = includeBank ? mapped : mapped.filter((t) => t.type !== 'bank');

  return {
    days,
    limit,
    truncated,
    rows: visible,
  };
}

/** One `CsamReport` row, reduced to what the classification says. The report's `images` and the
 *  NCMEC contact fields are deliberately not selected — this answers "what was this account reported
 *  for and did it go out", which is the question the header chip raises, without putting the material
 *  itself in a moderation console. */
export type CsamReportRow = {
  id: number;
  createdAt: Date;
  type: string;
  reportedByUsername: string | null;
  reportSentAt: Date | null;
  archivedAt: Date | null;
  contentRemovedAt: Date | null;
  reportId: number | null;
  minorDepiction: string | null;
  contents: string[];
  /** Entry count only. `details->'userActivity'` is the account's whole session log — one report here
   *  carried 89,550 entries, each with an IP — so it is summarised rather than sent. */
  userActivityCount: number;
  imageCount: number;
  modelVersionCount: number;
};

export async function getCsamReports(userId: number): Promise<CsamReportRow[]> {
  const rows = await dbRead
    .selectFrom('CsamReport as cr')
    .leftJoin('User as u', 'u.id', 'cr.reportedById')
    .select([
      'cr.id',
      'cr.createdAt',
      sql<string>`cr.type::text`.as('type'),
      'u.username as reportedByUsername',
      'cr.reportSentAt',
      'cr.archivedAt',
      'cr.contentRemovedAt',
      'cr.reportId',
      sql<string | null>`cr.details->>'minorDepiction'`.as('minorDepiction'),
      sql<string[] | null>`cr.details->'contents'`.as('contents'),
      // jsonb_array_length errors on a non-array, and these columns are sometimes an object or null.
      sql<number>`CASE WHEN jsonb_typeof(cr.details->'userActivity') = 'array'
        THEN jsonb_array_length(cr.details->'userActivity') ELSE 0 END`.as('userActivityCount'),
      sql<number>`CASE WHEN jsonb_typeof(cr.images) = 'array' THEN jsonb_array_length(cr.images) ELSE 0 END`.as(
        'imageCount'
      ),
      sql<number>`CASE WHEN jsonb_typeof(cr.details->'modelVersionIds') = 'array'
        THEN jsonb_array_length(cr.details->'modelVersionIds') ELSE 0 END`.as('modelVersionCount'),
    ])
    .where('cr.userId', '=', userId)
    .orderBy('cr.createdAt', 'desc')
    .execute();

  return rows.map((r) => ({
    ...r,
    contents: Array.isArray(r.contents) ? r.contents : [],
    userActivityCount: Number(r.userActivityCount ?? 0),
    imageCount: Number(r.imageCount ?? 0),
    modelVersionCount: Number(r.modelVersionCount ?? 0),
  }));
}

// PAYOUTS. Asked for as "show a list of their payouts, (Tipalti connection needed?)" — the answer is no.
// Tipalti is the processor, but every request and its state is a row here, so this needs no integration.
//
// Two tables because there are two eras and they are not the same object: `BuzzWithdrawalRequest` is the
// creator-programme path (buzz converted at a platform fee, sent via a provider) and `CashWithdrawal` is
// the cash-balance one. Merged into one timeline, tagged, because "has this account been paid, and did
// anything fail" is one question.
export type Payout = {
  key: string;
  kind: 'buzz' | 'cash';
  /** Nullable: `CashWithdrawal.createdAt` has no NOT NULL, unlike the buzz table's. */
  createdAt: Date | null;
  status: string;
  /** Buzz for a `buzz` row, cents for a `cash` one — the two are not addable, hence the kind. */
  requested: number;
  /** What actually moved, when it did. Null on a request nothing has been transferred against. */
  transferred: number | null;
  provider: string | null;
  note: string | null;
};

export async function getPayouts(userId: number, limit = 50): Promise<Capped<Payout>> {
  const [buzz, cash] = await Promise.all([
    dbRead
      .selectFrom('BuzzWithdrawalRequest')
      .select([
        'id',
        'createdAt',
        sql<string>`status::text`.as('status'),
        'requestedBuzzAmount as requested',
        'transferredAmount as transferred',
        sql<string | null>`"requestedToProvider"::text`.as('provider'),
      ])
      .where('userId', '=', userId)
      .orderBy('createdAt', 'desc')
      .limit(limit + 1)
      .execute(),
    dbRead
      .selectFrom('CashWithdrawal')
      .select([
        'id',
        'createdAt',
        sql<string>`status::text`.as('status'),
        'amount as requested',
        sql<string | null>`method::text`.as('provider'),
        'note',
      ])
      .where('userId', '=', userId)
      .orderBy('createdAt', 'desc')
      .limit(limit + 1)
      .execute(),
  ]);

  const rows: Payout[] = [
    ...buzz.map((r) => ({
      // Ids are text and the two tables can collide, so the key carries its source.
      key: `buzz:${r.id}`,
      kind: 'buzz' as const,
      createdAt: r.createdAt,
      status: r.status,
      requested: Number(r.requested ?? 0),
      transferred: r.transferred === null ? null : Number(r.transferred),
      provider: r.provider,
      note: null,
    })),
    ...cash.map((r) => ({
      key: `cash:${r.id}`,
      kind: 'cash' as const,
      createdAt: r.createdAt,
      status: r.status,
      requested: Number(r.requested ?? 0),
      transferred: null,
      provider: r.provider,
      note: r.note,
    })),
    // Undated rows sort last rather than crashing the comparator or silently leading the list.
  ].sort((a, b) => (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0));

  return capped(rows, limit);
}

/**
 * The transaction types this account has on each side of the ledger, across the whole window.
 *
 * Separate from the rows, and depending on neither the cap nor the selected type, so the filter stays
 * populated and selectable while the rows it controls are still loading — a moderator who picked the
 * wrong type should not have to wait out a query against 1.5B rows before picking another.
 *
 * Built from the loaded page instead, the list described what survived the cap: a type pushed out by
 * reward volume could not be offered, and offering it is the only thing that would have fetched it.
 */
export async function getBuzzLedgerTypes(
  userId: number,
  days = 90,
  { includeBank = true }: { includeBank?: boolean } = {}
): Promise<{ payments: string[]; receipts: string[] }> {
  const ch = getClickhouse();
  const [out, inbound] = await Promise.all([
    ch.$query<{ type: string }>(buzzTypesQuery(userId, 'out', days)),
    ch.$query<{ type: string }>(buzzTypesQuery(userId, 'in', days)),
  ]);

  // Bank rows are withheld from the rows, so the filter must not offer a type whose every row it would
  // then withhold — that reads as an empty result rather than as a permission.
  const offerable = (rows: { type: string }[]) =>
    rows.map((r) => r.type).filter((t) => includeBank || t !== 'bank');

  return { payments: offerable(out), receipts: offerable(inbound) };
}
