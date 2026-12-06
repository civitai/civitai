import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { NotificationCategory } from '~/server/common/enums';
import { dbWrite } from '~/server/db/client';
import { onTopicCommentsRemoved } from '~/server/events/points/hooks';
import {
  type CommentGoneCause,
  type RemovedCommentV3,
  deleteComments,
  getStoredComment,
  prismaRunner,
  setCommentFlags,
} from '~/server/services/commentv3/write.service';
import { trackModActivity } from '~/server/services/moderator.service';
import { logToAxiom, safeError } from '~/server/logging/client';
import {
  type CountProcessors,
  refreshCommentCounts,
} from '~/server/services/commentv3/comment-counts';
import {
  type CommentMetricEmit,
  emitCommentMetricDeltas,
} from '~/server/services/commentv3/comment-metrics';
import { TRPCError } from '@trpc/server';
import { commentV3CsamHold, hasOpenCommentReport } from '~/server/services/commentv3/review-hold';
import { lockCsamHold } from '~/server/services/text-scan/actions/csam-hold';
import { getTextScanProfile } from '~/server/services/text-scan/profiles';
import { textScanTextHash } from '~/server/services/text-scan/prompt';
import { constants } from '~/server/common/constants';
import { ReportReason, ReportStatus } from '~/shared/utils/prisma/enums';
import { ReportEntity } from '~/shared/utils/report-helpers';
import {
  FP_AUTO_HIDE_REPORT_COMMENT,
  liftModeratorFpHide,
} from '@civitai/db-queries/feature-page-comments';
import { kyselyWrite } from '~/server/db/kyselyDb';
import { currentScanContentHashes } from '~/server/services/text-scan/submit';
import { OPEN_REPORT_STATUSES } from '@civitai/db-queries/image-removal-confirmation';

/**
 * Removes comments as ToS violations: the flag takes them off the page, their ToS reports are
 * actioned and the reporters rewarded, and each author is told. Counts the live comments it was
 * given: one already hidden still has its reports actioned, but its author is not told again.
 * Only ToS reports in `fromStatuses` (default: the open ones) are actioned.
 */
export async function bulkSetCommentV3TosViolation({
  ids,
  actor,
  fromStatuses = OPEN_REPORT_STATUSES,
  processors,
}: {
  ids: number[];
  actor: { id: number; ip?: string };
  fromStatuses?: readonly ReportStatus[];
  processors?: CountProcessors;
}) {
  // Under the rows' lock (setCommentFlags takes it): a clear waits for this commit, so it sees
  // the reports actioned here.
  const { flagged, already, reports } = await dbWrite.$transaction(async (tx) => {
    const flagged = await setCommentFlags(prismaRunner(tx), ids, { tosViolation: true });
    const already = ids.length
      ? await tx.$queryRaw<{ id: number; userId: number }[]>`
          SELECT id, "userId" FROM "CommentV3"
          WHERE id = ANY(${ids}::int[]) AND "tosViolation" AND "deletedAt" IS NULL
            AND id <> ALL(${flagged.map((f) => f.id)}::int[])`
      : [];
    const removed = [...flagged, ...already].map((c) => c.id);
    // Through CommentV3Report, which also holds the mirrored links of a comment's older reports.
    const reports = removed.length
      ? await tx.$queryRaw<{ id: number; userId: number }[]>`
          UPDATE "Report" r SET
            status = ${ReportStatus.Actioned}::"ReportStatus",
            "statusSetAt" = now(),
            "statusSetBy" = ${actor.id}
          FROM "CommentV3Report" c
          WHERE c."reportId" = r.id
            AND c."commentId" = ANY(${removed}::int[])
            AND r.reason = ${ReportReason.TOSViolation}::"ReportReason"
            AND r.status IN (${Prisma.join(
              fromStatuses.map((s) => Prisma.sql`${s}::"ReportStatus"`)
            )})
          RETURNING r.id, r."userId"`
      : [];
    return { flagged, already, reports };
  });
  if (!flagged.length && !already.length) return { count: 0, notified: 0, rewardedReports: 0 };
  // Loaded on use: both modules import back into the comment services.
  const { reportAcceptedReward } = await import('~/server/rewards');
  const { createNotification } = await import('~/server/services/notification.service');
  await Promise.allSettled(
    reports.map((report) =>
      reportAcceptedReward.apply({ userId: report.userId, reportId: report.id }, { ip: actor.ip })
    )
  );
  let notified = 0;
  for (const { userId } of flagged) {
    await createNotification({
      userId,
      type: 'tos-violation',
      category: NotificationCategory.System,
      key: `tos-violation:commentv3:${randomUUID()}`,
      details: { modelName: '', entity: 'comment' },
    })
      .then(() => (notified += 1))
      .catch(() => undefined);
  }
  await queueCountRefresh(flagged, 'comment-tos-remove', processors);
  return { count: flagged.length + already.length, notified, rewardedReports: reports.length };
}

/** The ToS clear's writes in the caller's transaction: rows locked in id order, then cleared. */
export async function clearCommentV3TosViolationIn(tx: Prisma.TransactionClient, ids: number[]) {
  const rows = await tx.$queryRaw<{ id: number; fp: boolean }[]>`
    SELECT c.id, c."entityType"::text = 'featurePage' AS fp FROM "CommentV3" c
    WHERE c.id = ANY(${ids}::int[]) AND c."tosViolation" AND c."deletedAt" IS NULL
    ORDER BY c.id FOR UPDATE`;
  const candidates = rows.map((r) => r.id);
  const cleared = await setCommentFlags(prismaRunner(tx), candidates, {
    tosViolation: false,
  });
  // In the clear's transaction, so a clear never lands without its reports reopened.
  const reopened = cleared.length
    ? await tx.$queryRaw<{ id: number }[]>`
        UPDATE "Report" r SET status = ${ReportStatus.Pending}::"ReportStatus"
        FROM "CommentV3Report" c
        WHERE c."reportId" = r.id
          AND c."commentId" = ANY(${cleared.map((c) => c.id)}::int[])
          AND r.reason = ${ReportReason.TOSViolation}::"ReportReason"
          AND r.status = ${ReportStatus.Actioned}::"ReportStatus"
        RETURNING r.id`
    : [];
  // Feature Pages comments stay removed: setCommentFlags clears none of them.
  return { cleared, reopenedReports: reopened.length, held: rows.filter((r) => r.fp).length };
}

/**
 * Restores comments removed as ToS violations and reopens the ToS reports that removal actioned.
 * No reward claw-back and no notification, as for the v2 restore.
 */
export async function bulkClearCommentV3TosViolation({
  ids,
  processors,
}: {
  ids: number[];
  processors?: CountProcessors;
}) {
  const none = { count: 0, reopenedReports: 0, held: 0, failed: 0 };
  if (!ids.length) return none;
  try {
    const { cleared, reopenedReports, held } = await dbWrite.$transaction((tx) =>
      clearCommentV3TosViolationIn(tx, ids)
    );
    await queueCountRefresh(cleared, 'comment-tos-restore', processors);
    return { count: cleared.length, reopenedReports, held, failed: 0 };
  } catch (e) {
    logToAxiom({
      type: 'error',
      name: 'comment-tos-restore',
      message: 'Clearing a ToS flag failed; the comments stay hidden',
      details: { table: 'CommentV3', ids, error: (e as Error)?.message },
    });
    return { ...none, failed: ids.length };
  }
}

/**
 * Deletes comments in the caller's transaction; one with replies stays as a placeholder for them.
 * The author's own delete is deleteOwnCommentV3.
 */
export function deleteCommentsV3(
  tx: Prisma.TransactionClient,
  ids: number[],
  cause?: Exclude<CommentGoneCause, 'author'>
) {
  return deleteComments(prismaRunner(tx), ids, cause);
}

/** Queues the comment counts of the sections `changed` sit in, after their write commits. Never rejects. */
function queueCountRefresh(
  changed: { id: number; entityType: string; entityId: number }[],
  name: string,
  processors?: CountProcessors
) {
  return refreshCommentCounts(changed, processors).catch((e) =>
    logToAxiom({
      type: 'error',
      name,
      message: 'Committed, but queueing the comment count refresh failed',
      details: { error: safeError(e) },
      payload: { commentIds: changed.map((c) => c.id) },
    })
  );
}

/** Never rejects; callers need not await it. */
export function afterCommentsV3Deleted(
  deleted: RemovedCommentV3[],
  processors?: CountProcessors,
  emit?: CommentMetricEmit
) {
  void onTopicCommentsRemoved(deleted);
  void emitCommentMetricDeltas(
    deleted.filter((c) => !c.parentId).map((c) => ({ ...c, delta: -1 })),
    emit
  );
  return queueCountRefresh(deleted, 'comment-delete', processors);
}

/** The moderator bulk delete, in one transaction. */
export async function bulkDeleteComments({ ids }: { ids: number[] }) {
  const deleted = await dbWrite.$transaction((tx) => deleteCommentsV3(tx, ids));
  afterCommentsV3Deleted(deleted);
  return { deleted: deleted.length };
}

/** Flags a user's live comments as ToS violations (the ban path). */
export async function setUserCommentsV3Tos(userId: number, processors?: CountProcessors) {
  const ids = (
    await dbWrite.$queryRaw<{ id: number }[]>`
      SELECT id FROM "CommentV3"
      WHERE "userId" = ${userId} AND "deletedAt" IS NULL AND NOT "tosViolation"`
  ).map((r) => r.id);
  // Per batch: a later batch failing leaves the earlier ones committed.
  await setFlagsInBatches(ids, { tosViolation: true }, (flagged) =>
    queueCountRefresh(flagged, 'comment-tos-ban', processors)
  );
}

const FLAG_BATCH = 1_000;

/**
 * `setCommentFlags` over any number of comments, a batch per transaction: one account can hold
 * hundreds of thousands. Returns the rows it changed.
 */
export async function setFlagsInBatches(
  ids: number[],
  flags: Parameters<typeof setCommentFlags>[2],
  afterBatch?: (changed: Awaited<ReturnType<typeof setCommentFlags>>) => Promise<unknown>
) {
  const changed: Awaited<ReturnType<typeof setCommentFlags>> = [];
  for (let i = 0; i < ids.length; i += FLAG_BATCH) {
    const batch = ids.slice(i, i + FLAG_BATCH);
    const rows = await dbWrite.$transaction((tx) =>
      setCommentFlags(prismaRunner(tx), batch, flags)
    );
    await afterBatch?.(rows);
    changed.push(...rows);
  }
  return changed;
}

type FileReport = (input: {
  userId: number;
  isModerator: boolean;
  id: number;
  type: ReportEntity;
  reason: ReportReason;
  details: Record<string, unknown>;
  foldIntoPendingOnly: boolean;
}) => Promise<{ id: number } | null | undefined>;

/**
 * A Feature Pages comment is shown at once and hidden if its scan flags it (scam or csam), with a
 * system report in the existing queue, filed or folded before each hide, a retry included. Any other
 * comment is left to the site's own rules. A text version a moderator already lifted the scan's hide
 * for is left as it is, with no report: a repeated scan of it changes nothing, and neither does one
 * whose text could not be read.
 */
export async function hideFlaggedFpComment(
  commentId: number,
  deps: {
    createReport?: FileReport;
    db?: Pick<typeof dbWrite, '$queryRawUnsafe' | '$transaction'>;
    /** The text the scan judged, by `textScanTextHash`. */
    textHash?: string;
    currentTextHash?: typeof currentFpTextHash;
  } = {}
) {
  const client = deps.db ?? dbWrite;
  const read = () =>
    prismaRunner(client as never).query<{
      entityType: string;
      version: number | null;
      liftGrantedVersion: number | null;
    }>(
      // Compared as text: this runs for every flagged comment, before the featurePage label exists.
      `SELECT c."entityType"::text AS "entityType", m.version, m."liftGrantedVersion"
       FROM "CommentV3" c LEFT JOIN "FeaturePageCommentMirror" m ON m."commentId" = c.id
       WHERE c.id = $1`,
      [commentId]
    );
  const [first] = (await read()).rows;
  if (first?.entityType !== 'featurePage') return false;

  // The version whose text the scan judged: the text hashed now is that version's only when no edit
  // bumped the version around the hash read (every edit of it bumps it). A failed read throws after,
  // for the retry to bind.
  let failure: unknown;
  let judged: ScanJudged = { kind: 'other' };
  if (deps.textHash !== undefined)
    try {
      const hash = await (deps.currentTextHash ?? currentFpTextHash)(commentId);
      const [after] = (await read()).rows;
      if (hash === deps.textHash && after?.version != null && after.version === first.version)
        judged = { kind: 'version', version: after.version };
    } catch (e) {
      failure = e;
      judged = { kind: 'unread' };
    }
  const lifted =
    judged.kind === 'version'
      ? first.liftGrantedVersion === judged.version
      : judged.kind === 'unread' &&
        first.version != null &&
        first.liftGrantedVersion === first.version;
  if (lifted) {
    if (failure) throw failure;
    return false;
  }

  const createReport =
    deps.createReport ??
    ((await import('~/server/services/report.service')).createReport as FileReport);
  // The report commits before the hide, so the author's delete is refused from the moment it is
  // hidden. A failed report never holds the hide back: hidden, then thrown for the retry to file.
  let reportId: number | null = null;
  try {
    const report = await createReport({
      userId: constants.system.user.id,
      isModerator: true,
      id: commentId,
      type: ReportEntity.CommentV3,
      reason: ReportReason.AdminAttention,
      details: { reason: 'Other', comment: FP_AUTO_HIDE_REPORT_COMMENT },
      foldIntoPendingOnly: true,
    });
    reportId = report?.id ?? null;
  } catch (e) {
    failure ??= e;
  }
  const hid = await client.$transaction((tx) =>
    hideAsScan(prismaRunner(tx), commentId, reportId, judged)
  );
  if (failure) throw failure;
  return hid;
}

async function currentFpTextHash(commentId: number) {
  const subject = (await getTextScanProfile('CommentV3')?.load([commentId]))?.get(commentId);
  return subject && textScanTextHash(subject);
}

/**
 * What a scan judged: one text version; another than the current, or none named, which no lift
 * skips; or unread, as its text read failed. Unread skips only a lift of the current version: no
 * text write leaves the version as it was.
 */
type ScanJudged = { kind: 'version'; version: number } | { kind: 'other' } | { kind: 'unread' };

/**
 * Hides as the scan and records the hide, its report and, when it is still the current one under the
 * lock, the text version the scan judged on the mirror row. Any other hide clears that record in
 * setCommentFlags; a retry while the scan's hide still stands records it again. With no report or no
 * version, no dismissal lifts it. Returns false, writing nothing, once a moderator has lifted the
 * version the scan judged, or the current one when it is unread.
 */
async function hideAsScan(
  db: ReturnType<typeof prismaRunner>,
  commentId: number,
  reportId: number | null,
  judged: ScanJudged
) {
  const judgedVersion = judged.kind === 'version' ? judged.version : null;
  // Locked, then read in a statement of its own, so a lift committed meanwhile is seen.
  await db.query(`SELECT id FROM "CommentV3" WHERE id = $1 FOR UPDATE`, [commentId]);
  const { rows } = await db.query<{ lifted: boolean; scanHiddenAt: string | null }>(
    `SELECT COALESCE(m."liftGrantedVersion" = m.version AND (m.version = $2 OR $3::boolean), false)
         AS lifted,
       CASE WHEN c.hidden AND c."hiddenAt" = m."scanHiddenAt" THEN m."scanHiddenAt"::text END
         AS "scanHiddenAt"
     FROM "CommentV3" c LEFT JOIN "FeaturePageCommentMirror" m ON m."commentId" = c.id
     WHERE c.id = $1`,
    [commentId, judgedVersion, judged.kind === 'unread']
  );
  if (rows[0]?.lifted) return false;
  const changed = await setCommentFlags(db, [commentId], { hidden: true });
  if (changed.length)
    await db.query(
      `UPDATE "FeaturePageCommentMirror" m SET "scanHiddenAt" = c."hiddenAt",
         "scanHiddenVersion" = CASE WHEN m.version = $3::int THEN m.version END,
         "scanHideReportId" = $2
       FROM "CommentV3" c WHERE m."commentId" = $1 AND c.id = m."commentId"`,
      [commentId, reportId, judgedVersion]
    );
  else if (rows[0]?.scanHiddenAt)
    await db.query(
      `UPDATE "FeaturePageCommentMirror" SET "scanHiddenAt" = $2::timestamptz,
         "scanHideReportId" = $3,
         "scanHiddenVersion" = CASE WHEN version = $4::int THEN version ELSE "scanHiddenVersion" END
       WHERE "commentId" = $1`,
      [commentId, rows[0].scanHiddenAt, reportId, judgedVersion]
    );
  return true;
}

const fpDeleteRefused = () =>
  new TRPCError({ code: 'FORBIDDEN', message: 'This comment is under review.' });

/**
 * The author's own delete, a moderator's included. A Feature Pages comment that is ToS-removed,
 * reported or held is kept as evidence and the delete refused. Read under the hold decision's lock,
 * then the row's, as a hold, a report and a ToS removal each wait on one of them.
 */
export async function deleteOwnCommentV3(
  tx: Prisma.TransactionClient,
  comment: { id: number; entityType: string }
) {
  const db = prismaRunner(tx);
  if (comment.entityType === 'featurePage') {
    await lockCsamHold(tx, 'CommentV3', comment.id);
    const { rows } = await db.query<{ tosViolation: boolean }>(
      `SELECT "tosViolation" FROM "CommentV3" WHERE id = $1 AND "deletedAt" IS NULL FOR UPDATE`,
      [comment.id]
    );
    if (rows[0]) {
      if (rows[0].tosViolation || (await hasOpenCommentReport(db, comment.id)))
        throw fpDeleteRefused();
      const hold = await commentV3CsamHold(comment.id, tx);
      if (hold === 'unverified')
        throw new TRPCError({ code: 'CONFLICT', message: 'This comment is being checked.' });
      if (hold !== 'clear') throw fpDeleteRefused();
    }
  }
  return deleteComments(db, [comment.id], 'author');
}

/**
 * A moderator hides a shown Feature Pages comment, bound to the text version they saw. Through
 * setCommentFlags, so the mirror sends it as a moderator hide; only a moderator's unhide
 * (liftModeratorFpHide) shows it again. `held`: nothing was written, and why.
 */
export async function moderatorHideFpComment({
  commentId,
  seenVersion,
  actorId,
}: {
  commentId: number;
  seenVersion: number;
  actorId: number;
}): Promise<{ hidden: true } | { held: 'gone' | 'changed' }> {
  return dbWrite.$transaction(async (tx) => {
    const db = prismaRunner(tx);
    await getStoredComment(db, commentId, 'FOR UPDATE');
    const { rows } = await db.query<{ changed: boolean }>(
      `SELECT (c.hidden OR c."tosViolation" OR m.version <> $2) AS changed
       FROM "FeaturePageCommentMirror" m JOIN "CommentV3" c ON c.id = m."commentId"
       WHERE m."commentId" = $1 AND c."entityType"::text = 'featurePage'
         AND c."deletedAt" IS NULL AND m."goneCause" IS NULL AND m."removeWantedAt" IS NULL`,
      [commentId, seenVersion]
    );
    if (!rows[0]) return { held: 'gone' as const };
    if (rows[0].changed) return { held: 'changed' as const };
    await setCommentFlags(db, [commentId], { hidden: true });
    await trackModActivity(
      actorId,
      { entityType: 'commentV3', activity: 'fpHide', entityId: commentId },
      tx
    );
    return { hidden: true as const };
  });
}

/**
 * A moderator shows again a Feature Pages comment they or another moderator hid
 * (liftModeratorFpHide), bound to what they saw, and only over a finished scan of its current text
 * that is clean, or already lifted for this version. An edit after the hash is read bumps the
 * version, which the bind refuses.
 */
export async function moderatorUnhideFpComment(input: {
  commentId: number;
  actorId: number;
  seenHiddenAt: string;
  seenVersion: number;
  exceptReportId?: number;
}) {
  const contentHash =
    (await currentScanContentHashes('CommentV3', [input.commentId])).get(input.commentId) ?? null;
  return liftModeratorFpHide(kyselyWrite, {
    ...input,
    systemUserId: constants.system.user.id,
    contentHash,
  });
}
