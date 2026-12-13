import { CompiledQuery, type Kysely } from 'kysely';
import type { DB } from '@civitai/db-schema/kysely';
import { csamQueueHeldText } from '@civitai/shared/held-url';

/**
 * Feature Pages comment reads and writes: the live read's visibility facts, author erasure, and what
 * the hide-all runbook still needs of the old mirror table. Every read joins "CommentV3" by primary
 * key: an "entityType" equality alone on "CommentV3" would scan the whole table.
 */

const rows = async <R>(db: Kysely<DB>, text: string, parameters: unknown[] = []) =>
  (await db.executeQuery<R>(CompiledQuery.raw(text, parameters))).rows;

/**
 * Whether the comment author `u` (a "User" alias, possibly from a LEFT JOIN) is in standing: there,
 * not deleted, banned or muted. False, never null, for a missing author.
 */
const fpAuthorInStanding = (u: string) =>
  `(${u}.id IS NOT NULL AND ${u}."deletedAt" IS NULL AND ${u}."bannedAt" IS NULL AND NOT ${u}.muted)`;

export type FpMirrorFactsRow = {
  commentId: number;
  userId: number;
  requestId: string;
  urn: string | null;
  goneCause: 'author' | 'moderator' | 'refused' | null;
  version: number;
  pushedState: string | null;
  pushedDigest: string | null;
  platformDigest: string | null;
  pendingDigest: string | null;
  pushAttempts: number;
  nextPushAt: Date | null;
  commentExists: boolean;
  hidden: boolean | null;
  tosViolation: boolean | null;
  deletedAt: Date | null;
  content: string | null;
  createdAt: Date | null;
  topicId: number | null;
  /** The comment it answers, if any; its urn is parentUrn once that one is on the platform. */
  parentId: number | null;
  subjectUrn: string | null;
  parentUrn: string | null;
  authorExists: boolean;
  authorDeletedAt: Date | null;
  authorInStanding: boolean;
  username: string | null;
  csamHeld: boolean;
  /**
   * The mirror row's own updatedAt when read: a record applies its schedule only if unchanged. As
   * text: a Date keeps milliseconds only, and the column holds microseconds.
   */
  mirrorUpdatedAt: string;
  postAttemptedAt: Date | null;
  subjectMissingAt: Date | null;
  removeWantedAt: Date | null;
  restrictedAt: Date | null;
  postSeq: number;
  goneAt: Date | null;
  /** The text's own event time (post or edit): the `at` a text post carries. */
  contentAt: Date | null;
  /** The current hide is the scan's own: a moderator hide sent now is sent for the scan. */
  scanHide: boolean;
  /** The `at` of the last moderator hide sent. */
  modHideSentAt: Date | null;
  /** Whose hide that was: 'foreign' (hidden there first by another) stays until shown again. */
  modHideOrigin: string | null;
  /** The text version a moderator lifted the scan's hide for. */
  liftGrantedVersion: number | null;
  /**
   * A moderator lifted the last moderator hide sent from here, after it was sent: a moderator's own
   * hide, or the scan's for this text version. Never another's.
   */
  liftGranted: boolean;
};

/** SQL: the current hide of comment `c` is the scan's own (mirror row `m`). */
const FP_SCAN_HIDE = `COALESCE(c."hiddenAt" = m."scanHiddenAt" AND NOT c."tosViolation", false)`;

const FACTS = `
  SELECT m."commentId", m."userId", m."requestId", m.urn, m."goneCause", m.version, m."pushedState",
         m."pushedDigest", m."platformDigest", m."pendingDigest", m."pushAttempts", m."nextPushAt",
         m."updatedAt"::text AS "mirrorUpdatedAt", m."postAttemptedAt", m."subjectMissingAt",
         m."removeWantedAt", m."restrictedAt", m."postSeq", m."goneAt", m."contentAt",
         m."modHideSentAt", m."modHideOrigin", m."liftGrantedVersion",
         COALESCE(m."liftGrantedAt" > m."modHideSentAt" AND (m."modHideOrigin" = 'moderator'
           OR (m."modHideOrigin" = 'scan' AND m."liftGrantedVersion" = m.version)), false)
           AS "liftGranted",
         ${FP_SCAN_HIDE} AS "scanHide",
         c.id IS NOT NULL AS "commentExists", c.hidden, c."tosViolation", c."deletedAt", c.content,
         c."createdAt", c."entityId" AS "topicId",
         COALESCE(c."replyToId", c."parentId") AS "parentId",
         t.urn AS "subjectUrn", pm.urn AS "parentUrn",
         u.id IS NOT NULL AS "authorExists", u."deletedAt" AS "authorDeletedAt",
         ${fpAuthorInStanding('u')} AS "authorInStanding", u.username,
         ${csamQueueHeldText('CommentV3', 'm."commentId"')} AS "csamHeld"
  FROM "FeaturePageCommentMirror" m
  LEFT JOIN "CommentV3" c ON c.id = m."commentId"
  LEFT JOIN "FeaturePageTopic" t ON t.id = c."entityId"
  LEFT JOIN "FeaturePageCommentMirror" pm ON pm."commentId" = COALESCE(c."replyToId", c."parentId")
  LEFT JOIN "User" u ON u.id = m."userId"`;

/** What "restrict" records: due now, and the alert clock started. */
const FP_RESTRICT_SET = `"nextPushAt" = now(), "pushAttempts" = 0, "pendingDigest" = NULL,
  "restrictedAt" = COALESCE("restrictedAt", now()), "updatedAt" = now()`;

export function readFpMirrorFacts(db: Kysely<DB>, commentIds: number[]) {
  if (!commentIds.length) return Promise.resolve([] as FpMirrorFactsRow[]);
  return rows<FpMirrorFactsRow>(
    db,
    `${FACTS} WHERE m."commentId" = ANY($1::int[]) ORDER BY m."commentId"`,
    [commentIds]
  );
}

/** What drops a comment from a live read, and its author and topic: no content. */
export type FpVisibilityRow = {
  commentId: number;
  userId: number;
  topicId: number;
  hidden: boolean;
  tosViolation: boolean;
  deletedAt: Date | null;
  authorExists: boolean;
  authorDeletedAt: Date | null;
  authorInStanding: boolean;
  csamHeld: boolean;
  /** The data platform erased the author (author.erase@1). */
  erased: boolean;
};

/**
 * The live read's facts, from "CommentV3" itself: a comment with no mirror row is read like any
 * other. Ids that are not Feature Pages comments return no row.
 */
export function readFpVisibility(db: Kysely<DB>, commentIds: number[]) {
  if (!commentIds.length) return Promise.resolve([] as FpVisibilityRow[]);
  return rows<FpVisibilityRow>(
    db,
    `SELECT c.id AS "commentId", c."userId", c."entityId" AS "topicId", c.hidden,
            c."tosViolation", c."deletedAt",
            u.id IS NOT NULL AS "authorExists", u."deletedAt" AS "authorDeletedAt",
            ${fpAuthorInStanding('u')} AS "authorInStanding",
            ${csamQueueHeldText('CommentV3', 'c."id"')} AS "csamHeld",
            e."userId" IS NOT NULL AS erased
     FROM unnest($1::int[]) AS ids(id)
     JOIN "CommentV3" c ON c.id = ids.id AND c."entityType" = 'featurePage'
     LEFT JOIN "User" u ON u.id = c."userId"
     LEFT JOIN "FeaturePageAuthorErasure" e ON e."userId" = c."userId"`,
    [commentIds]
  );
}

/** Whether civitai holds a comment topic for the thread subject `urn`. */
export async function fpTopicExists(db: Kysely<DB>, urn: string) {
  const [row] = await rows<{ present: boolean }>(
    db,
    `SELECT EXISTS (SELECT 1 FROM "FeaturePageTopic" WHERE urn = $1) AS present`,
    [urn]
  );
  return !!row?.present;
}

export type FpPushRecord = {
  pushedState?: string;
  pushedDigest?: string | null;
  platformDigest?: string | null;
  urn?: string;
  postSeq?: number;
  /** null: nothing more to push until the dirty pass marks it again. */
  nextPushAt: Date | null;
  pushAttempts?: number;
  /** The row's updatedAt when it was read for this push. */
  readAt?: string;
  /** Parked rather than done: the dirty pass leaves it until what it should hold changes again. */
  parked?: boolean;
  /** A park's marker: the want (dirty-pass digest) the parked push was for. */
  parkedWant?: string;
  /** A park of a push that restricts: the restriction stays owed and timed. */
  parkedRestricting?: boolean;
  /** true: its feature subject is not on the platform yet (kept since first seen); false: clears it. */
  subjectMissing?: boolean;
  /** This send set postAttemptedAt and is known to have written nothing: clears it. */
  clearPostAttempted?: boolean;
  /** The platform holds a removal. */
  removeWanted?: boolean;
  /** A moderator hide was sent at this `at`, for the scan's hide or not. */
  modHide?: { at: Date; origin: 'scan' | 'moderator' | 'foreign' };
};

/**
 * Records one push outcome and frees the lease. What was pushed is always recorded, but 'erased' is
 * final: a push in flight when the erasure landed cannot overwrite it or schedule the row again. The
 * schedule (next push, attempts, and on success the pending digest and the restriction owed) is
 * written only if nothing changed the row since it was read; otherwise the row is due again at once
 * with its attempts reset.
 */
export async function recordFpPush(db: Kysely<DB>, commentId: number, r: FpPushRecord) {
  await rows(
    db,
    `UPDATE "FeaturePageCommentMirror" SET
       "pushedState" = CASE WHEN "pushedState" = 'erased' THEN 'erased'
         ELSE COALESCE($2, "pushedState") END,
       "pushedDigest" = CASE WHEN $3::boolean THEN $4 ELSE "pushedDigest" END,
       "platformDigest" = CASE WHEN $5::boolean THEN $6 ELSE "platformDigest" END,
       urn = COALESCE($7, urn),
       "postSeq" = COALESCE($10, "postSeq"),
       "nextPushAt" = CASE WHEN "pushedState" = 'erased' THEN NULL
         WHEN $11::timestamptz IS NULL OR "updatedAt" = $11 THEN $8 ELSE now() END,
       "pushAttempts" = CASE WHEN $11::timestamptz IS NULL OR "updatedAt" = $11
         THEN COALESCE($9, "pushAttempts") ELSE 0 END,
       "pendingDigest" = CASE WHEN ($11::timestamptz IS NULL OR "updatedAt" = $11) AND $8 IS NULL
         THEN CASE WHEN $12::boolean THEN COALESCE($16::text, "pendingDigest") END
         ELSE "pendingDigest" END,
       "restrictedAt" = CASE WHEN ($11::timestamptz IS NULL OR "updatedAt" = $11) AND $8 IS NULL
         AND NOT ($12::boolean AND $17::boolean) THEN NULL ELSE "restrictedAt" END,
       "subjectMissingAt" = CASE WHEN $13::boolean IS NULL THEN "subjectMissingAt"
         WHEN $13 THEN COALESCE("subjectMissingAt", now()) END,
       "postAttemptedAt" = CASE WHEN $14::boolean THEN NULL ELSE "postAttemptedAt" END,
       "removeWantedAt" = CASE WHEN $15::boolean THEN COALESCE("removeWantedAt", now())
         ELSE "removeWantedAt" END,
       "modHideSentAt" = COALESCE($18::timestamptz, "modHideSentAt"),
       "modHideOrigin" = CASE WHEN $18::timestamptz IS NULL THEN "modHideOrigin" ELSE $19 END,
       "leaseUntil" = NULL,
       "updatedAt" = now()
     WHERE "commentId" = $1`,
    [
      commentId,
      r.pushedState ?? null,
      r.pushedDigest !== undefined,
      r.pushedDigest ?? null,
      r.platformDigest !== undefined,
      r.platformDigest ?? null,
      r.urn ?? null,
      r.nextPushAt,
      r.pushAttempts ?? null,
      r.postSeq ?? null,
      r.readAt ?? null,
      !!r.parked,
      r.subjectMissing ?? null,
      !!r.clearPostAttempted,
      !!r.removeWanted,
      r.parkedWant ?? null,
      !!r.parkedRestricting,
      r.modHide?.at ?? null,
      r.modHide?.origin ?? null,
    ]
  );
}

/**
 * After author.erase@1: every row of that author is erased on the platform, leased or not. Rows
 * already erased are left as they are.
 */
export async function markFpAuthorErased(db: Kysely<DB>, userId: number) {
  await rows(
    db,
    `UPDATE "FeaturePageCommentMirror"
     SET "pushedState" = 'erased', "nextPushAt" = NULL, "leaseUntil" = NULL, "restrictedAt" = NULL,
         "updatedAt" = now()
     WHERE "userId" = $1 AND "pushedState" IS DISTINCT FROM 'erased'`,
    [userId]
  );
}

export type FpAuthorErasureResult =
  | { recorded: 'new' | 'existing'; marked: number }
  | { capped: true };

/**
 * Records the data platform's erasure of an author, and marks the author's mirror rows erased, in
 * one transaction. A repeat records nothing new and marks only rows not yet erased.
 * `priorStates` keeps each changed row's previous pushedState, the first one seen winning. Once
 * `hourlyCap` new erasures are recorded in the last hour, a further new author is refused and nothing
 * is written.
 */
export function recordFpAuthorErasure(
  db: Kysely<DB>,
  {
    userId,
    signedAt,
    kid,
    hourlyCap,
  }: { userId: number; signedAt: Date; kid: string; hourlyCap: number }
): Promise<FpAuthorErasureResult> {
  return db.transaction().execute(async (trx) => {
    // Serialises erasures, so concurrent calls cannot all pass the cap.
    await rows(trx, `SELECT pg_advisory_xact_lock(hashtext('FeaturePageAuthorErasure'))`);
    const [known] = await rows(
      trx,
      `SELECT 1 FROM "FeaturePageAuthorErasure" WHERE "userId" = $1`,
      [userId]
    );
    if (!known) {
      const [{ n }] = await rows<{ n: number }>(
        trx,
        `SELECT count(*)::int AS n FROM "FeaturePageAuthorErasure"
         WHERE "erasedAt" > now() - interval '1 hour'`
      );
      if (n >= hourlyCap) return { capped: true as const };
    }
    const prior = await rows<{ commentId: number; pushedState: string | null }>(
      trx,
      `SELECT "commentId", "pushedState" FROM "FeaturePageCommentMirror"
       WHERE "userId" = $1 AND "pushedState" IS DISTINCT FROM 'erased'
       ORDER BY "commentId" FOR UPDATE`,
      [userId]
    );
    const priorStates = JSON.stringify(
      Object.fromEntries(prior.map((r) => [r.commentId, r.pushedState]))
    );
    const inserted = await rows(
      trx,
      `INSERT INTO "FeaturePageAuthorErasure" ("userId", "signedAt", "kid", "priorStates")
       VALUES ($1, $2, $3, $4::jsonb) ON CONFLICT ("userId") DO NOTHING RETURNING "userId"`,
      [userId, signedAt, kid, priorStates]
    );
    if (!inserted.length && prior.length)
      await rows(
        trx,
        `UPDATE "FeaturePageAuthorErasure" SET "priorStates" = $2::jsonb || "priorStates"
         WHERE "userId" = $1`,
        [userId, priorStates]
      );
    if (prior.length) await markFpAuthorErased(trx, userId);
    return {
      recorded: inserted.length ? ('new' as const) : ('existing' as const),
      marked: prior.length,
    };
  });
}

/** The mirror row a frame request already wrote, if any. */
export async function readFpMirrorByRequest(db: Kysely<DB>, userId: number, requestId: string) {
  const [row] = await rows<{ commentId: number }>(
    db,
    `SELECT "commentId" FROM "FeaturePageCommentMirror"
     WHERE "userId" = $1 AND "requestId" = $2`,
    [userId, requestId]
  );
  return row;
}

/** By platform urn: a frame still naming a comment by its old platform urn. */
export function readFpMirrorByUrns(db: Kysely<DB>, urns: string[]) {
  if (!urns.length) return Promise.resolve([]);
  return rows<{ commentId: number; userId: number; urn: string; goneCause: string | null }>(
    db,
    `SELECT "commentId", "userId", urn, "goneCause"
     FROM "FeaturePageCommentMirror" WHERE urn = ANY($1::text[])`,
    [urns]
  );
}

/**
 * The runbook's first step, in one statement before any send: every row not erased or refused owes
 * a removal. Returns the rows the platform may hold text for.
 */
export async function markFpRunbookRemoval(db: Kysely<DB>) {
  return rows<{ commentId: number; reachable: boolean }>(
    db,
    `UPDATE "FeaturePageCommentMirror" SET "removeWantedAt" = COALESCE("removeWantedAt", now()), ${FP_RESTRICT_SET}
     WHERE "pushedState" IS DISTINCT FROM 'erased' AND "pushedState" IS DISTINCT FROM 'refused'
       AND "goneCause" IS DISTINCT FROM 'refused'
     RETURNING "commentId", urn IS NOT NULL AS reachable`
  );
}

/** For the runbook: leased rows, rows with a urn, and rows it cannot reach yet (sent, never answered). */
export async function readFpRunbookCounts(db: Kysely<DB>) {
  const [counts] = await rows<{ leased: number; unreachable: number; targets: number }>(
    db,
    `SELECT count(*) FILTER (WHERE "leaseUntil" > now())::int AS leased,
            count(*) FILTER (WHERE urn IS NOT NULL AND "pushedState" IS DISTINCT FROM 'erased'
              AND "pushedState" IS DISTINCT FROM 'refused')::int AS targets,
            count(*) FILTER (WHERE urn IS NULL AND "postAttemptedAt" IS NOT NULL
              AND "pushedState" IS DISTINCT FROM 'erased'
              AND "pushedState" IS DISTINCT FROM 'refused')::int AS unreachable
     FROM "FeaturePageCommentMirror"`
  );
  return {
    leased: counts?.leased ?? 0,
    unreachable: counts?.unreachable ?? 0,
    targets: counts?.targets ?? 0,
  };
}
