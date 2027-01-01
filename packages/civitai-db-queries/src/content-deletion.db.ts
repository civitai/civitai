import { randomUUID } from 'node:crypto';
import { sql, type Kysely, type RawBuilder } from 'kysely';
import type { DB } from '@civitai/db-schema/kysely';
import { GRACE_PRIOR_KEYS } from '@civitai/shared/account-deletion-grace';
import { csamInBlockedForSql } from '@civitai/shared/csam-blocked-for';
import { csamReportListsImageSql } from '@civitai/shared/held-media';
import { isSongsOwnCover, UPLOAD_KEY_PATTERN } from './profile-picture-clear.db';
import {
  IMAGE_REVIEW_PRECEDENCE,
  REVIEWS_KEPT_WHEN_LIFTED,
} from '@civitai/shared/image-review-types';
import {
  childSafetyImageCase,
  childSafetyPostCase,
  childSafetyPostFinding,
} from './child-safety-case.db';
import {
  KEPT_HIDE_MARKER,
  KEPT_HIDE_PRIOR,
  keptHidePrior,
  keptHideStands,
  keptHideTriggerOn,
  moderatorActedSince,
  notModeratorAsk,
  ownerInGoodStanding,
  NSFW_LEVEL_BLOCKED,
  PENDING_DELETE_UPSERT,
  PENDING_DELETES_ACTOR,
  ownerReportHold,
  pendingRowData,
  type DeleteReplay,
  type KeptHidePrior,
  type PendingDelete,
} from './pending-deletes.db';

// The only DELETEs on "Image" and "Post" (guarded by `no-direct-image-post-delete.test.ts`). A row
// in an open child-safety case is kept and queued instead: docs/features/pending-deletes.md.

/**
 * Who a delete is for: a session user (its `id` and `isModerator`, so one can be passed as is) or a
 * named system caller. A member who is not a moderator deletes only rows they own.
 */
export type DeleteActor = { id: number; isModerator?: boolean } | { system: string };

export type DeletedImageRow = {
  id: number;
  url: string;
  userId: number;
  postId: number | null;
  nsfwLevel: number;
  ingestion: string;
  needsReview: string | null;
  blockedFor: string | null;
  /** The video a custom thumbnail belongs to; null when absent or malformed. */
  parentId: number | null;
};

/** A deleted image, and whether its stored file goes with every version. */
export type DeletedImage = DeletedImageRow & { allVersions: boolean };

export type DeletedPostRow = { id: number; userId: number; nsfwLevel: number };

/** How a delete's stored files go: each condition is read against the deleted row's columns. */
export type ImageFiles = {
  /** Every version of the object goes, not only the current one. */
  allVersions?: RawBuilder<boolean>;
  /** An object that shop artwork still uses stays. */
  keepShopArtwork?: RawBuilder<boolean>;
};

/** The image row, unqualified, holds a CSAM block anywhere in its comma list of block reasons. */
const CSAM_BLOCKED = sql<boolean>`${sql.raw(csamInBlockedForSql('"blockedFor"'))}`;

/**
 * Not under CSAM review and `blockedFor` not exactly the CSAM reason, read against the image row, unqualified.
 * Exact on purpose (a listed site in `no-exact-csam-blocked-for`): a purge hold is not widened.
 */
const notCsamFlagged = sql<boolean>`"needsReview" IS DISTINCT FROM 'csam' AND "blockedFor" IS DISTINCT FROM 'CSAM'`;

/**
 * A moderator's delete purges every version of the stored object, except for an image under CSAM
 * review or blocked for CSAM, which goes by key alone.
 */
export const moderatorPurge = notCsamFlagged;

type DeleteOptions = {
  ids: number[];
  actor: DeleteActor;
  /**
   * The caller's own condition, written against the unaliased table. The DELETE re-checks it, but
   * only on the row's own columns: a hold kept in another table is read from the statement's snapshot.
   */
  where?: RawBuilder<boolean>;
  /** How the `pending-deletes` job carries out a row this delete leaves for its child-safety case. */
  replay?: DeleteReplay;
  /**
   * False: a row its case keeps is left as it is, neither queued nor hidden: for a caller that retries it from a queue of
   * its own (a takedown, whose retraction only its own run sends), or whose condition must still hold
   * when the row goes, since a queued delete is carried out without it.
   */
  queueKept?: boolean;
};

/** A moderator's delete that queues what it keeps: a moderator decided the image goes. */
export const moderatorDecides = (options: Pick<DeleteOptions, 'replay' | 'queueKept'>) =>
  !!options.replay?.moderatorDelete && options.queueKept !== false;

function conditions({ actor, where }: DeleteOptions) {
  const own = 'id' in actor && !actor.isModerator ? sql`AND "userId" = ${actor.id}` : sql``;
  return sql`${own} ${where ? sql`AND (${where})` : sql``}`;
}

/**
 * The DELETE itself, and the CTEs it needs. It locks its rows first: one in an open child-safety case
 * is left and, unless `queueKept` is false, queued as a `PendingDelete` in the same statement; a row the
 * caller's condition excludes is neither deleted nor queued.
 */
function deleteStatement(table: 'Image' | 'Post', options: DeleteOptions, ids: number[]) {
  const t = sql.table(table);
  const on = conditions(options);
  const { actor } = options;
  const caseOpen = table === 'Image' ? childSafetyImageCase() : childSafetyPostCase();
  const blocked =
    'id' in actor ? sql<boolean>`(${caseOpen} OR ${ownerReportHold(table, actor.id)})` : caseOpen;
  // queueKept: false keeps the row in the caller's own queue, so there is no pending delete to hide
  // it for.
  const queues = options.queueKept !== false;
  const hides = table === 'Image' && queues;
  // Only a moderator's delete that queues what it keeps rewrites an already-blocked image, so a
  // takedown keeps its reason and a grace block stays restorable.
  const skipBlocked = !moderatorDecides(options);
  const ctes = [
    // One array parameter, not one per id: an account wipe can list more ids than a statement binds.
    sql`listed AS (SELECT unnest(${ids}::int[]) AS id)`,
    sql`doomed AS (
      SELECT id, ${blocked} AS blocked, ${pendingRowData(actor, options.replay)} AS pending
        ${hides ? sql`, ingestion, "nsfwLevel", "blockedFor", "needsReview"` : sql``}
      FROM ${t}
      WHERE id IN (SELECT id FROM listed) ${on} ORDER BY id FOR UPDATE
    )`,
  ];
  // The id this hide marks its images with, so a lift can tell its block from a later one.
  const hideId = randomUUID();
  // What the hide below is about to overwrite, recorded on the queued row so a release can put it
  // back (`liftKeptHides`). Read from the locked row, before the hide in the same statement. Without
  // the marker trigger there is no record and no marker: nothing would drop the marker from a later
  // block, so the hide is never lifted.
  const queued = hides
    ? sql`pending || CASE WHEN ${
        skipBlocked ? sql`ingestion IS DISTINCT FROM 'Blocked'` : sql`true`
      } AND ${keptHideTriggerOn} THEN jsonb_build_object(${KEPT_HIDE_PRIOR}::text, jsonb_build_object(
          'ingestion', ingestion, 'nsfwLevel', "nsfwLevel", 'blockedFor', "blockedFor",
          'needsReview', "needsReview", 'at', now(), 'hide', ${hideId}::text))
        ELSE '{}'::jsonb END`
    : sql`pending`;
  // The job's own delete leaves a row already in the queue as it is (the upsert would add a system ask
  // to it), and queues one it reaches another way (an image still in a post it carries out).
  const jobOwn = 'system' in actor && actor.system === PENDING_DELETES_ACTOR.system;
  if (queues)
    ctes.push(sql`pending AS (
      INSERT INTO "JobQueue" ("entityId", "entityType", "type", "data")
      SELECT id, ${table}::"EntityType", 'PendingDelete'::"JobQueueType", ${queued}
      FROM doomed WHERE blocked ORDER BY id
      ${
        jobOwn
          ? sql`ON CONFLICT ("entityType", "entityId", "type") DO NOTHING`
          : PENDING_DELETE_UPSERT
      }
    )`);
  // Grace markers are dropped so a restore cannot lift this block.
  const withoutGrace = sql`metadata - ${sql.join(
    GRACE_PRIOR_KEYS.map((key) => sql`${key}::text`),
    sql` - `
  )} - 'ruleId' - 'ruleReason'`;
  // As the record above: no marker without the trigger.
  const marker = sql`CASE WHEN ${keptHideTriggerOn}
    THEN jsonb_build_object(${KEPT_HIDE_MARKER}::text, ${hideId}::text) END`;
  if (hides)
    ctes.push(sql`hidden AS (
      UPDATE "Image" SET ingestion = 'Blocked', "nsfwLevel" = ${NSFW_LEVEL_BLOCKED},
        "blockedFor" = CASE WHEN ${CSAM_BLOCKED} THEN "blockedFor" ELSE 'moderated' END,
        -- Out of every review queue but the CSAM one, so no queue's accept lifts the block; a pending
        -- appeal keeps its flag unless the image is CSAM-blocked (as keepPendingAppealFlags does).
        "needsReview" = CASE WHEN "needsReview" = 'csam' THEN "needsReview"
          WHEN NOT ${CSAM_BLOCKED} AND EXISTS (SELECT 1 FROM "Appeal" a WHERE a."entityType" = 'Image'
            AND a."entityId" = "Image".id AND a.status = 'Pending') THEN 'appeal' END,
        metadata = CASE WHEN jsonb_typeof(metadata) = 'object'
            THEN ${withoutGrace} || COALESCE(${marker}, '{}'::jsonb)
          WHEN metadata IS NULL THEN ${marker}
          ELSE metadata END,
        "updatedAt" = now()
      WHERE id IN (SELECT id FROM doomed WHERE blocked)
        ${skipBlocked ? sql`AND ingestion IS DISTINCT FROM 'Blocked'` : sql``}
      RETURNING id, "userId", "postId"
    )`);
  // A post its delete keeps is unpublished with the stamps a takedown writes (post-takedown.db.ts),
  // without its mark and with its own reason, so it stays visible to its owner and moderators.
  const hidesPost = table === 'Post' && queues;
  if (hidesPost)
    ctes.push(sql`hidden AS (
      UPDATE "Post" SET
        metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(
          'unpublishedAt', ${new Date().toISOString()}::text,
          'unpublishedBy', ${'id' in actor ? actor.id : -1}::int,
          'unpublishedReason', ${POST_PENDING_DELETE_REASON}::text,
          'prevPublishedAt', COALESCE(metadata -> 'prevPublishedAt', to_jsonb("publishedAt"))
        ),
        "publishedAt" = NULL
      -- A post a moderator already unpublished keeps its own reason.
      WHERE id IN (SELECT id FROM doomed WHERE blocked)
        AND ("publishedAt" IS NOT NULL OR metadata ->> 'unpublishedReason' IS NULL)
      RETURNING id, "userId"
    )`);
  return {
    ctes,
    remove: sql`DELETE FROM ${t} WHERE id IN (SELECT id FROM doomed WHERE NOT blocked) ${on}`,
    // The rest of each listed id's outcome, as rows to append to the deleted ones: kept for its case,
    // or gone before the statement (its snapshot still sees the rows it deletes).
    others: (padding: RawBuilder<unknown>) => sql`
      SELECT id, ${padding}, 'kept' AS outcome FROM doomed WHERE blocked
      UNION ALL
      SELECT id, ${padding}, 'gone' FROM listed
      WHERE NOT EXISTS (SELECT 1 FROM ${t} WHERE ${t}.id = listed.id)`,
    hides,
    hidesPost,
  };
}

/** `unpublishedReason` of a post unpublished because an open case keeps its delete. */
export const POST_PENDING_DELETE_REASON = 'pending-delete';

/**
 * Undoes the kept-delete hide of each item whose queued delete `released` (a CTE of dropped
 * `PendingDelete` rows: "entityType", "entityId", data) let go without carrying it out. An image gets
 * back what the hide recorded (`KEPT_HIDE_PRIOR`), a post loses the `pending-delete` stamp and stays
 * unpublished. Only while the item is as the hide left it, with no moderator activity on it since: a
 * later decision stands, and a CSAM block or review is never lifted. Adds `lifted_images` (id,
 * "userId", "postId") and `lifted_posts` (id).
 */
export function liftKeptHides(released: string) {
  const r = sql.table(released);
  const prior = (key: keyof KeptHidePrior) => keptHidePrior(sql.ref('r.data'), key);
  const rank = (review: RawBuilder<unknown>) =>
    sql`COALESCE(array_position(${[...IMAGE_REVIEW_PRECEDENCE]}::text[], ${review}), 2147483647)`;
  const keptReview = sql`CASE WHEN ${prior('needsReview')} = ANY(${[
    ...REVIEWS_KEPT_WHEN_LIFTED,
  ]}::text[]) THEN ${prior('needsReview')} END`;
  return sql`lifted_images AS (
      UPDATE "Image" i SET
        ingestion = ${prior('ingestion')}::"ImageIngestionStatus",
        "nsfwLevel" = ${prior('nsfwLevel')}::int,
        "blockedFor" = ${prior('blockedFor')},
        -- The hide's kept appeal flag, or the recorded review, whichever ranks higher.
        "needsReview" = CASE WHEN i."needsReview" = 'appeal'
            AND ${rank(sql`'appeal'`)} < ${rank(keptReview)} THEN 'appeal' ELSE ${keptReview} END,
        metadata = i.metadata - ${KEPT_HIDE_MARKER}::text,
        "updatedAt" = now()
      FROM ${r} r
      WHERE r."entityType" = 'Image' AND i.id = r."entityId" AND ${notModeratorAsk(
        sql.ref('r.data')
      )}
        AND ${keptHideStands('i', sql.ref('r.data'))}
      RETURNING i.id, i."userId", i."postId"
    ),
    lifted_posts AS (
      UPDATE "Post" p SET metadata = p.metadata - 'unpublishedAt' - 'unpublishedBy' - 'unpublishedReason'
      FROM ${r} r
      WHERE r."entityType" = 'Post' AND p.id = r."entityId" AND ${notModeratorAsk(
        sql.ref('r.data')
      )}
        AND p."publishedAt" IS NULL
        AND p.metadata->>'unpublishedReason' = ${POST_PENDING_DELETE_REASON}
        AND p.metadata->>'unpublishedAt' IS NOT NULL
        AND NOT ${moderatorActedSince('post', sql.ref('p.id'), sql`p.metadata->>'unpublishedAt'`)}
        AND NOT ${moderatorActedSince(
          'user',
          sql.ref('p.userId'),
          sql`p.metadata->>'unpublishedAt'`
        )}
        AND NOT ${childSafetyPostCase('p')}
        AND (${childSafetyPostFinding('p')}) IS FALSE
        AND ${ownerInGoodStanding(sql.ref('p.userId'))}
      RETURNING p.id
    )`;
}

/** What `liftKeptHides` put back. */
export type LiftedKeptHides = { images: HiddenImage[]; postIds: number[] };

/** A row of `selectLifted`. */
export type LiftedRow = { kind: string; id: number; userId: number | null; postId: number | null };

/** Reads `lifted_images` and `lifted_posts` as one result set. */
export const selectLifted = sql`
  SELECT 'Image' AS kind, id, "userId", "postId" FROM lifted_images
  UNION ALL SELECT 'Post', id, NULL, NULL FROM lifted_posts`;

export function splitLifted(rows: LiftedRow[]): LiftedKeptHides {
  const images: HiddenImage[] = [];
  const postIds: number[] = [];
  for (const { kind, id, userId, postId } of rows)
    if (kind === 'Image') images.push({ id, userId: userId as number, postId });
    else postIds.push(id);
  return { images, postIds };
}

/**
 * Locks the `entityType` rows (`ids`) a lift may write. `liftKeptHides` runs in a later statement of
 * the same transaction: its snapshot is taken after the lock, so it reads every moderator action and
 * case committed before it, where a lock inside its own statement would re-check only the locked row.
 */
export const lockForLift = (entityType: 'Image' | 'Post', ids: RawBuilder<unknown>) =>
  sql`SELECT id FROM ${sql.table(entityType)} WHERE id IN (${ids}) ORDER BY id FOR UPDATE`;

/**
 * Drops these pending deletes of `entityType` without carrying them out, and undoes the kept-delete
 * hide of what they kept (`liftKeptHides`), in one statement so the record and the row go together.
 * Run it on a read committed transaction, so the lock it takes first holds until the lift commits and
 * the lift's statement reads past it.
 */
export async function releasePendingDeletes(
  tx: Kysely<DB>,
  entityType: 'Image' | 'Post',
  ids: number[]
): Promise<LiftedKeptHides> {
  if (!ids.length) return { images: [], postIds: [] };
  await lockForLift(entityType, sql`SELECT unnest(${ids}::int[])`).execute(tx);
  const { rows } = await releaseStatement(entityType, ids).execute(tx);
  return splitLifted(rows);
}

const releaseStatement = (entityType: 'Image' | 'Post', ids: number[]) => sql<LiftedRow>`
    WITH released AS (
      DELETE FROM "JobQueue" WHERE type = 'PendingDelete' AND "entityType" = ${entityType}::"EntityType"
        AND "entityId" = ANY(${ids}::int[])
      RETURNING "entityType", "entityId", data
    ),
    ${liftKeptHides('released')}
    ${selectLifted}
  `;

/** A kept image a moderator's delete blocked, and the post it is still in. */
export type HiddenImage = { id: number; userId: number; postId: number | null };

/**
 * What a delete did with each listed id it did not delete: kept for its child-safety case, or already
 * gone. A row the caller's condition or ownership skipped is in neither. `hidden` is the kept images
 * a moderator's delete blocked.
 */
export type DeleteOutcome<Row> = {
  deleted: Row[];
  kept: number[];
  hidden: HiddenImage[];
  gone: number[];
};

/** A deleted row carries no `outcome`; a kept, hidden or gone one says which. */
type OutcomeRow = { id: number; outcome?: 'kept' | 'hidden' | 'gone' };

function splitOutcome<Row>(rows: (Row & OutcomeRow)[]): DeleteOutcome<Row> {
  const deleted: Row[] = [];
  const kept: number[] = [];
  const hidden: HiddenImage[] = [];
  const gone: number[] = [];
  for (const { outcome, ...row } of rows) {
    if (outcome === 'kept') kept.push(row.id);
    else if (outcome === 'hidden') {
      const { userId, postId } = row as unknown as HiddenImage;
      hidden.push({ id: row.id, userId, postId });
    } else if (outcome === 'gone') gone.push(row.id);
    else deleted.push(row as unknown as Row);
  }
  return { deleted, kept, hidden, gone };
}

const withCtes = (ctes: RawBuilder<unknown>[], more: boolean) =>
  ctes.length ? sql`WITH ${sql.join(ctes)}${more ? sql`,` : sql``}` : more ? sql`WITH` : sql``;

// A queued all-versions purge of the same key stays one: a later key-only delete cannot downgrade it.
const STORAGE_DELETE_UPSERT = sql`
  ON CONFLICT ("entityType", "entityId", "type") DO UPDATE SET "data" = EXCLUDED."data"
    WHERE "JobQueue"."data"->>'url' IS DISTINCT FROM EXCLUDED."data"->>'url'
      OR (EXCLUDED."data"->>'allVersions' IS NOT NULL AND "JobQueue"."data"->>'allVersions' IS NULL)`;

// Re-dated by the clock, not the transaction's start: a recount run that read the row before this
// delete then leaves it for the next run.
const POST_RECOUNT_UPSERT = sql`
  ON CONFLICT ("entityType", "entityId", "type") DO UPDATE SET "createdAt" = clock_timestamp()`;

/**
 * Deletes image rows and, in the same statement, queues what can wait: each stored file for the main
 * app's `image-storage-deletes` job (unless `files` is absent, when the files stay); with
 * `recountPosts`, each post's rating recount for `update-nsfw-levels`; with `cdnTakedown`, a CDN
 * takedown of each url for `cdn-access-sync`, marked when `retention` is set; otherwise, when `files`
 * is set, each url in `ImageCdnHardDelete` for that job to retract its derived public copies. So a
 * deleted row always leaves its follow-ups queued by the same statement. A delete that hides an image no moderator decided on runs a
 * second statement, so run that one in a transaction. Returns what became of each listed id.
 */
export async function deleteImageRows(
  db: Kysely<DB>,
  options: DeleteOptions & {
    files?: ImageFiles;
    recountPosts?: boolean;
    cdnTakedown?: boolean;
    /** With `cdnTakedown`: marks its queue rows as a retention delete, which yields to the others. */
    retention?: boolean;
  }
): Promise<DeleteOutcome<DeletedImage>> {
  const ids = [...new Set(options.ids)];
  if (!ids.length) return { deleted: [], kept: [], hidden: [], gone: [] };
  const { ctes, remove, others, hides } = deleteStatement('Image', options, ids);
  const { files, recountPosts = false, cdnTakedown = false, retention = false } = options;
  const { rows } = await sql<DeletedImage & OutcomeRow>`
    ${withCtes(ctes, true)}
    gone AS (
      ${remove}
      RETURNING id, url, "userId", "postId", "nsfwLevel", ingestion, "needsReview", "blockedFor", "scannedAt",
        metadata, "updatedAt",
        CASE WHEN metadata->>'parentId' ~ '^[0-9]{1,10}$' THEN
          CASE WHEN (metadata->>'parentId')::bigint <= 2147483647 THEN (metadata->>'parentId')::int END
        END AS "parentId"
    ),
    deleted AS (
      SELECT gone.*,
        COALESCE(${files?.allVersions ?? sql`false`}, false) AS "allVersions",
        COALESCE(${files?.keepShopArtwork ?? sql`false`}, false) AS "keepShopArtwork"
      FROM gone
    ),
    files AS (
      INSERT INTO "JobQueue" ("entityId", "entityType", "type", "data")
      SELECT id, 'Image'::"EntityType", 'ImageStorageDelete'::"JobQueueType",
        jsonb_strip_nulls(jsonb_build_object(
          'url', url,
          'allVersions', NULLIF("allVersions", false),
          'keepShopArtwork', NULLIF("keepShopArtwork", false)
        ))
      FROM deleted WHERE ${!!files}
      ${STORAGE_DELETE_UPSERT}
    ),
    posts AS (
      INSERT INTO "JobQueue" ("entityId", "entityType", "type")
      SELECT DISTINCT "postId", 'Post'::"EntityType", 'UpdateNsfwLevel'::"JobQueueType"
      FROM deleted WHERE "postId" IS NOT NULL AND ${recountPosts}
      -- In id order, so two deletes upserting the same posts cannot lock them in opposite orders.
      ORDER BY "postId"
      ${POST_RECOUNT_UPSERT}
    ),
    cdn AS (
      -- As queue_cdn_access_sync writes it. The row is gone by the time the job runs, so the url
      -- and owner travel in the payload.
      INSERT INTO "JobQueue" ("entityId", "entityType", "type", "data")
      SELECT id, 'Image'::"EntityType", 'CdnAccessSync'::"JobQueueType",
        jsonb_build_object('url', url, 'userId', "userId",
          'csamReview', "needsReview" IS NOT DISTINCT FROM 'csam', 'moderatorDelete', true,
          'seq', at)
          || CASE WHEN ${retention} THEN jsonb_build_object('retention', at) ELSE '{}'::jsonb END
      FROM deleted CROSS JOIN (SELECT clock_timestamp() AS at) clock WHERE url IS NOT NULL AND ${cdnTakedown}
      -- The mark is the row's own seq. Kept only when the row already queued is marked too.
      ON CONFLICT ("entityType", "entityId", "type") DO UPDATE
        SET "data" = ((COALESCE("JobQueue"."data", '{}'::jsonb) || EXCLUDED."data") - 'retention')
          || CASE WHEN "JobQueue"."data"->'retention' = "JobQueue"."data"->'seq'
              AND jsonb_exists(EXCLUDED."data", 'retention')
            THEN jsonb_build_object('retention', EXCLUDED."data"->'seq') ELSE '{}'::jsonb END
    )${
      files && !cdnTakedown
        ? sql`,
    hard AS (
      -- For cdn-access-sync to retract the url's derived public copies once no live row uses it. A
      -- takedown goes through the takedown path above instead. Only keys as the image server stores
      -- them: lowercase uuids, so the url compares exactly with the live rows it is checked against.
      INSERT INTO "ImageCdnHardDelete" ("imageId", url)
      SELECT id, url FROM deleted
      WHERE url ~ ${sql.lit(`^${UPLOAD_KEY_PATTERN}$`)}
      ON CONFLICT ("imageId") DO NOTHING
    )`
        : sql``
    }
    SELECT id, url, "userId", "postId", "nsfwLevel", ingestion::text AS ingestion, "needsReview",
      "blockedFor", "parentId", "allVersions", NULL AS outcome
    FROM deleted
    UNION ALL
    ${others(sql.raw('NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL'))}
    ${
      hides
        ? sql`UNION ALL
      SELECT id, NULL, "userId", "postId", NULL, NULL, NULL, NULL, NULL, NULL, 'hidden' FROM hidden`
        : sql``
    }`.execute(db);
  const outcome = splitOutcome(rows);
  // Blocking an image queues it for `remove-blocked-images` (trg_blocked_image_delete_queue), which
  // would delete it on a retention clock with no one having decided so. Unless a moderator did, the
  // queued delete owns it. A second statement: the trigger's row is not visible inside the first.
  if (outcome.hidden.length && !moderatorDecides(options))
    await sql`
      DELETE FROM "JobQueue"
      WHERE type = 'BlockedImageDelete' AND "entityType" = 'Image'
        AND "entityId" = ANY(${outcome.hidden.map(({ id }) => id)}::int[])
    `.execute(db);
  return outcome;
}

/** Deletes post rows; returns what became of each listed id. */
export async function deletePostRows(
  db: Kysely<DB>,
  options: DeleteOptions
): Promise<DeleteOutcome<DeletedPostRow>> {
  const ids = [...new Set(options.ids)];
  if (!ids.length) return { deleted: [], kept: [], hidden: [], gone: [] };
  const { ctes, remove, others, hidesPost } = deleteStatement('Post', options, ids);
  const { rows } = await sql<DeletedPostRow & OutcomeRow>`
    ${withCtes(ctes, true)}
    gone_rows AS (${remove} RETURNING id, "userId", "nsfwLevel")
    SELECT id, "userId", "nsfwLevel", NULL AS outcome FROM gone_rows
    UNION ALL
    ${others(sql.raw('NULL, NULL'))}
    ${hidesPost ? sql`UNION ALL SELECT id, "userId", NULL, 'hidden' FROM hidden` : sql``}`.execute(
    db
  );
  return splitOutcome(rows);
}

/**
 * A cover row made for this song: its own image naming the song as its parent. Only such a row is
 * reused by a retried save, or deleted when it is replaced or its song is deleted.
 */
export function isCoverOfSong(
  row: { userId: number; postId: number | null; metadata: unknown } | null | undefined,
  song: { id: number; userId: number }
) {
  return (
    isSongsOwnCover(row, song) &&
    (row?.metadata as { parentId?: unknown } | null)?.parentId === song.id
  );
}

/**
 * Of `ids`, each song's cover (`isCoverOfSong`) by song id. Read before the song's delete: it cascades
 * the song's `Track` row, which is the only link to the cover.
 */
export async function readSongCovers(db: Kysely<DB>, ids: number[]): Promise<Map<number, number>> {
  if (!ids.length) return new Map();
  const { rows } = await sql<{
    songId: number;
    songUserId: number;
    id: number;
    userId: number;
    postId: number | null;
    metadata: unknown;
  }>`
    SELECT t."imageId" AS "songId", s."userId" AS "songUserId", c.id, c."userId", c."postId", c.metadata
    FROM "Track" t
    JOIN "Image" s ON s.id = t."imageId"
    JOIN "Image" c ON c.id = t."coverImageId"
    WHERE t."imageId" = ANY(${[...new Set(ids)]}::int[])
  `.execute(db);
  return new Map(
    rows
      .filter((row) => isCoverOfSong(row, { id: row.songId, userId: row.songUserId }))
      .map((row) => [row.songId, row.id])
  );
}

/** The covers (`readSongCovers`) of the songs a delete removed, less the ids it already listed. */
export function coversOfDeletedSongs(
  covers: Map<number, number>,
  deleted: { id: number }[],
  listed: number[]
) {
  const skip = new Set(listed);
  return [...new Set(deleted.flatMap(({ id }) => covers.get(id) ?? []))].filter(
    (id) => !skip.has(id)
  );
}

/** Queues a deleted image's stored file again, as when a delete made outside the queue fails. */
export async function queueImageStorageDelete(
  db: Kysely<DB>,
  { id, url, allVersions = false }: { id: number; url: string; allVersions?: boolean }
) {
  await sql`
    INSERT INTO "JobQueue" ("entityId", "entityType", "type", "data")
    VALUES (${id}, 'Image'::"EntityType", 'ImageStorageDelete'::"JobQueueType",
      ${JSON.stringify({ url, ...(allVersions && { allVersions: true }) })}::jsonb)
    ${STORAGE_DELETE_UPSERT}
  `.execute(db);
}

/**
 * Every place an image is shown or used, by the name `Image` gives the relation in the Prisma schema:
 * the table and the column holding the image's id. Most of them null out on delete, so a missed one
 * silently blanks that surface. The main app's schema test fails on an `Image` relation left out.
 */
export const IMAGE_USES = {
  assignedUser: ['User', 'profilePictureId'],
  connections: ['ImageConnection', 'imageId'],
  collectionItems: ['CollectionItem', 'imageId'],
  collections: ['Collection', 'imageId'],
  UserProfile: ['UserProfile', 'coverImageId'],
  userProfileSfwCover: ['UserProfile', 'sfwCoverImageId'],
  userProfileBackground: ['UserProfile', 'backgroundImageId'],
  userProfileSfwBackground: ['UserProfile', 'sfwBackgroundImageId'],
  announcementCovers: ['Announcement', 'coverId'],
  clubCover: ['Club', 'coverImageId'],
  clubHeader: ['Club', 'headerImageId'],
  clubAvatar: ['Club', 'avatarId'],
  clubTierCover: ['ClubTier', 'coverImageId'],
  clubPostCoverImage: ['ClubPost', 'coverImageId'],
  article: ['Article', 'coverId'],
  articleBanner: ['Article', 'bannerId'],
  purchasableRewards: ['PurchasableReward', 'coverImageId'],
  CosmeticShopSection: ['CosmeticShopSection', 'imageId'],
  comicPanels: ['ComicPanel', 'imageId'],
  comicReferenceImages: ['ComicReferenceImage', 'imageId'],
  comicProjectCover: ['ComicProject', 'coverImageId'],
  comicProjectHero: ['ComicProject', 'heroImageId'],
  challengesCover: ['Challenge', 'coverImageId'],
  challengeWins: ['ChallengeWinner', 'imageId'],
  challengeEventCovers: ['ChallengeEvent', 'coverImageId'],
  model3dThumbnails: ['Model3D', 'thumbnailImageId'],
  model3dSources: ['Model3D', 'sourceImageId'],
  appListingIcons: ['app_listings', 'icon_id'],
  appListingCovers: ['app_listings', 'cover_id'],
  appListingScreenshots: ['app_listing_screenshots', 'image_id'],
  appSubListingImages: ['app_sub_listings', 'image_id'],
  appSubListingPendingImages: ['app_sub_listings', 'pending_image_id'],
  crucibles: ['Crucible', 'imageId'],
  crucibleHeroes: ['Crucible', 'heroImageId'],
  crucibleEntries: ['CrucibleEntry', 'imageId'],
  serviceOfferingCovers: ['ServiceOffering', 'coverImageId'],
  serviceDealReviewImage: ['ServiceDealReviewImage', 'imageId'],
  storylineCovers: ['Storyline', 'coverImageId'],
  storylineHeroes: ['Storyline', 'heroImageId'],
  storylineSparks: ['Storyline', 'sparkImageId'],
  storylineCoverUploads: ['StorylineCoverUpload', 'imageId'],
  trackCover: ['Track', 'coverImageId'],
  landingSpotlightCards: ['LandingSpotlightCard', 'coverImageId'],
  landingSpotlightCardSongs: ['LandingSpotlightCard', 'songImageId'],
} as const satisfies Record<string, readonly [string, string]>;

/**
 * Where a deal file points at its scan copy: an entry of a Final or Attachment, and a preview (a
 * rejected one's copy is kept as evidence). The copy is owned by its uploader, so no ownership check
 * stops it; every deal-copy check is built from this list.
 */
export const DEAL_FILE_IMAGE_USES = {
  serviceDealFileEntries: ['ServiceDealFileEntry', 'imageId'],
  serviceDealFilePreviews: ['ServiceDealFile', 'imageId'],
} as const satisfies Record<string, readonly [string, string]>;

/**
 * Uses of an image with no Prisma relation to `Image`, so the relation test cannot list them;
 * `imageNotUsed` reads them beside `IMAGE_USES`.
 */
export const IMAGE_USES_WITHOUT_RELATION = { ...DEAL_FILE_IMAGE_USES };

/**
 * True in SQL when the image whose id is `id` is a service review's copy of a deal file: an object
 * the server made for one review, never reused anywhere else.
 */
export const reviewCopyImageSql = (id: RawBuilder<unknown> | ReturnType<typeof sql.ref>) =>
  sql<boolean>`EXISTS (SELECT 1 FROM "ServiceDealReviewImage" ri WHERE ri."imageId" = ${id})`;

/** The tables of `DEAL_FILE_IMAGE_USES`, whose `scanKey` names the copy's object. */
const DEAL_FILE_SCAN_KEY_TABLES = [
  ...new Set(Object.values(DEAL_FILE_IMAGE_USES).map(([table]) => table)),
];

/**
 * True in SQL when a deal file points at the image whose id is `id`, or names its object as a
 * `scanKey`: the key is recorded before the copy's Image row and the pointer only after it.
 * 🔴 The key leg reads the partial `scanKey` indexes of migration
 * `20271206120000_deal_file_copy_indexes`.
 */
export const dealFileImageSql = (id: RawBuilder<unknown> | ReturnType<typeof sql.ref>) =>
  sql<boolean>`(${sql.join(
    [
      ...Object.values(DEAL_FILE_IMAGE_USES).map(
        ([table, column]) =>
          sql`EXISTS (SELECT 1 FROM ${sql.table(table)} d WHERE d.${sql.id(column)} = ${id})`
      ),
      sql`EXISTS (SELECT 1 FROM "Image" si WHERE si.id = ${id} AND (${sql.join(
        DEAL_FILE_SCAN_KEY_TABLES.map(
          (table) => sql`EXISTS (SELECT 1 FROM ${sql.table(table)} d WHERE d."scanKey" = si.url)`
        ),
        sql` OR `
      )}))`,
    ],
    sql` OR `
  )})`;

/**
 * True in SQL when the image whose id is `id` is a copy the server made of a deal file, for its
 * scan (`dealFileImageSql`) or a service review (`reviewCopyImageSql`). No client names its key or
 * attaches it anywhere.
 */
export const serverCopyImageSql = (id: RawBuilder<unknown> | ReturnType<typeof sql.ref>) =>
  sql<boolean>`(${dealFileImageSql(id)} OR ${reviewCopyImageSql(id)})`;

/**
 * The key a stored url names, lowercased; shop artwork columns hold whatever the client sent.
 * 🔴 Must match the expression indexes in migration `20261211120000_shop_artwork_key_indexes`
 * exactly, or every image create scans the shop artwork tables.
 */
export const storedKeySql = (column: string) =>
  `substring(replace(translate(lower(${column}), E'\\t\\r\\n', ''), '%2d', '-') from '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}')`;

const key = (column: string) => sql.raw(storedKeySql(column));

/**
 * In no post, used nowhere in `IMAGE_USES` (or without a relation) and its stored object not shop
 * artwork. A connection `exceptConnections` names (its entity types and ids) is not a use.
 */
export function imageNotUsed(exceptConnections?: {
  entityTypes: readonly string[];
  entityIds: number[];
}) {
  const id = sql.ref('Image.id');
  const uses = [...Object.values(IMAGE_USES), ...Object.values(IMAGE_USES_WITHOUT_RELATION)].map(
    ([table, column]) =>
      sql`NOT EXISTS (SELECT 1 FROM ${sql.table(table)} u WHERE u.${sql.id(column)} = ${id}${
        table === IMAGE_USES.connections[0] && exceptConnections
          ? sql` AND NOT (u."entityType" = ANY(${[...exceptConnections.entityTypes]}::text[])
              AND u."entityId" = ANY(${exceptConnections.entityIds}::int[]))`
          : sql``
      })`
  );
  // A stored "Image".url is the bare key, so its first key is the one.
  const imageKey = key('"Image".url');
  return sql<boolean>`"Image"."postId" IS NULL
    AND ${sql.join(uses, sql` AND `)}
    AND NOT EXISTS (
      SELECT 1 FROM "Cosmetic" c WHERE ${key(`c."data"->>'url'`)} = ${imageKey}
        AND EXISTS (SELECT 1 FROM "CosmeticShopItem" s WHERE s."cosmeticId" = c.id)
    )
    AND NOT EXISTS (SELECT 1 FROM "CosmeticShopItem" s WHERE ${key(
      `s."meta"->>'coverUrl'`
    )} = ${imageKey})
    AND NOT EXISTS (SELECT 1 FROM "ItemDefinition" d WHERE ${key(`d."imageUrl"`)} = ${imageKey})
    -- A taken-down listing's art, after the listing is gone: a label still points at it.
    AND NOT EXISTS (SELECT 1 FROM "ImageCdnShopTakedown" t WHERE t.url = ${imageKey})`;
}

/**
 * The `"Image"` row is held: blocked, awaiting review, in a child-safety case or listed on a CSAM
 * report. `Image.userId` is who answers for a held row, so an owner change leaves it where it is.
 */
export const imageHeld = () => sql<boolean>`("Image".ingestion::text = 'Blocked'
  OR "Image"."needsReview" IS NOT NULL
  OR ${childSafetyImageCase('Image')}
  OR ${sql.raw(csamReportListsImageSql('"Image".id'))})`;

/**
 * Of `imageIds`, records `ownerId`'s own that the parent no longer needs (`imageNotUsed`) as
 * pending cleanups.
 */
export async function queueImageDeletes(
  db: Kysely<DB>,
  imageIds: number[],
  { ownerId, moderatorDelete = false }: { ownerId: number; moderatorDelete?: boolean }
) {
  const ids = [...new Set(imageIds)];
  if (!ids.length) return;
  const data: PendingDelete = { cleanup: true, ...(moderatorDelete && { moderatorDelete: true }) };
  await sql`
    INSERT INTO "JobQueue" ("entityId", "entityType", "type", "data")
    SELECT id, 'Image'::"EntityType", 'PendingDelete'::"JobQueueType", ${JSON.stringify(
      data
    )}::jsonb
    FROM "Image"
    WHERE id = ANY(${ids}::int[]) AND "userId" = ${ownerId} AND ${imageNotUsed()}
    -- In id order, so two deletes upserting the same rows cannot lock them in opposite orders.
    ORDER BY id
    ${PENDING_DELETE_UPSERT}
  `.execute(db);
}

/** Queues posts for the main app's `update-nsfw-levels` job, which recounts their rating. */
export async function queuePostNsfwLevelUpdates(db: Kysely<DB>, postIds: number[]) {
  // Sorted for the same reason as the delete's own recount.
  const ids = [...new Set(postIds)].sort((x, y) => x - y);
  if (!ids.length) return;
  await sql`
    INSERT INTO "JobQueue" ("entityId", "entityType", "type")
    SELECT unnest(${ids}::int[]), 'Post'::"EntityType", 'UpdateNsfwLevel'::"JobQueueType"
    ${POST_RECOUNT_UPSERT}
  `.execute(db);
}
