import { sql } from 'kysely';
import { dbWrite } from './db';
import { civitaiUserIdOf, type BlobView } from './manager-blobs';
import { recordModActivity, withModerators } from './mod-activity';

/**
 * What moderators did to a request and its outputs, kept in `ModActivity` because the orchestrator keeps only
 * the latest rater. A row is filed against the request's OWNER (`entityType: 'user'`, as the training
 * moderation actions are), so it reads off the (entityType, entityId, createdAt) index and shows in that
 * user's moderation history; the workflow, blob and levels are in `details`.
 */
export const OUTPUT_RERATE_ACTIVITY = 'generationOutput:rerate';
export const WORKFLOW_REFUND_ACTIVITY = 'generationWorkflow:refund';

/** An action on the whole request: a refund, with the Buzz it gave back per account. */
export type RequestHistoryEntry = {
  key: string;
  moderator: string | null;
  refunded: Record<string, number>;
  reason: string | null;
  at: string;
};

export type OutputHistoryEntry = {
  /** The log row's id, or `rated:<blobId>` for the entry from the orchestrator's own record. */
  key: string;
  /** A username, or the orchestrator's caller id when it names no user here. */
  moderator: string | null;
  /** Null when not known: the orchestrator's own record keeps only the new rating. */
  from: string | null;
  to: string | null;
  /** ISO time; null when the orchestrator recorded none. */
  at: string | null;
};

/** One re-rate that the orchestrator accepted. Best-effort: the rating already changed. */
export const recordOutputRerate = (input: {
  moderatorId: number;
  ownerId: number;
  workflowId: string;
  blobId: string;
  from: string | null;
  to: string;
}) =>
  recordModActivity({
    userId: input.moderatorId,
    entityType: 'user',
    entityId: input.ownerId,
    activity: OUTPUT_RERATE_ACTIVITY,
    details: {
      workflowId: input.workflowId,
      blobId: input.blobId,
      from: input.from?.toLowerCase() ?? null,
      to: input.to.toLowerCase(),
    },
  });

/** One refund, with what THIS call gave back per account. Best-effort: the Buzz already moved. */
export const recordWorkflowRefund = (input: {
  moderatorId: number;
  ownerId: number;
  workflowId: string;
  refunded: Record<string, number>;
  reason: string;
  /** The moderator's choice: everything left, an overturn's released share, or a set amount. */
  choice?: string;
  /** The decision the refund belongs to, so a credit whose answer was lost is recorded once. */
  idempotencyKey?: string;
}) =>
  recordModActivity({
    userId: input.moderatorId,
    entityType: 'user',
    entityId: input.ownerId,
    activity: WORKFLOW_REFUND_ACTIVITY,
    details: {
      workflowId: input.workflowId,
      refunded: input.refunded,
      reason: input.reason,
      choice: input.choice ?? 'whole',
      ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
    },
  });

/** The accounts a decision's refund is already recorded for (`idempotencyKey`), from the primary. */
export async function refundAccountsRecorded(
  ownerId: number,
  workflowId: string,
  idempotencyKey: string
): Promise<Set<string>> {
  const rows = await dbWrite
    .selectFrom('ModActivity')
    .select('details')
    .where('entityType', '=', 'user')
    .where('entityId', '=', ownerId)
    .where('activity', '=', WORKFLOW_REFUND_ACTIVITY)
    .where(sql<string>`details->>'workflowId'`, '=', workflowId)
    .where(sql<string>`details->>'idempotencyKey'`, '=', idempotencyKey)
    .execute();
  return new Set(
    rows.flatMap((r) => Object.keys((r.details as { refunded?: object } | null)?.refunded ?? {}))
  );
}

const HISTORY_LIMIT = 200;

/**
 * Each output's history, newest first, by blob id. An output re-rated before this log existed (or from
 * outside Mods Studio) has no row: its entry comes from the orchestrator's own `nsfw-level-rated-by`
 * and `-rated-at`, when no logged re-rate is newer.
 */
export async function getOutputHistory(
  ownerId: number,
  workflowId: string,
  views: Record<string, BlobView>
): Promise<{
  entries: Record<string, OutputHistoryEntry[]>;
  request: RequestHistoryEntry[];
  unavailable: boolean;
}> {
  const rows = await readLogged(ownerId, workflowId);

  const history: Record<string, OutputHistoryEntry[]> = {};
  const newestBy: Record<string, number | null> = {};
  const request: RequestHistoryEntry[] = [];
  for (const row of rows ?? []) {
    const d = (row.details ?? {}) as Record<string, unknown>;
    const moderator = row.moderatorUsername ?? (row.moderatorId ? `user ${row.moderatorId}` : null);
    if (row.activity === WORKFLOW_REFUND_ACTIVITY) {
      request.push({
        key: String(row.id),
        moderator,
        refunded: amounts(d.refunded),
        reason: typeof d.reason === 'string' ? d.reason : null,
        at: new Date(row.createdAt).toISOString(),
      });
      continue;
    }
    const blobId = typeof d.blobId === 'string' ? d.blobId : null;
    if (!blobId) continue;
    if (!(blobId in newestBy)) newestBy[blobId] = row.moderatorId;
    (history[blobId] ??= []).push({
      key: String(row.id),
      moderator,
      from: typeof d.from === 'string' ? d.from : null,
      to: typeof d.to === 'string' ? d.to : null,
      at: new Date(row.createdAt).toISOString(),
    });
  }

  for (const [blobId, view] of Object.entries(views)) {
    const rated = view.ratedBy;
    if (!rated) continue;
    if (coveredByLog(history[blobId]?.[0], newestBy[blobId], rated, view.nsfwLevel)) continue;
    (history[blobId] ??= []).unshift({
      key: `rated:${blobId}`,
      moderator: rated.username ?? rated.id,
      from: null,
      to: view.nsfwLevel?.toLowerCase() ?? null,
      at: rated.at,
    });
  }
  return { entries: history, request, unavailable: rows === null };
}

// Two machines' clocks: the orchestrator stamps the rating, Postgres the row written after it.
const CLOCK_TOLERANCE_MS = 60_000;

/** Whether the newest logged re-rate already is the rating the orchestrator records: by a user here,
 *  the same moderator to the same level; by any other caller, a row within the clocks' drift. */
function coveredByLog(
  newest: OutputHistoryEntry | undefined,
  newestModeratorId: number | null | undefined,
  rated: NonNullable<BlobView['ratedBy']>,
  level: string | null
): boolean {
  if (!newest?.at) return false;
  const raterId = civitaiUserIdOf(rated.id);
  if (raterId !== null) return newestModeratorId === raterId && newest.to === level?.toLowerCase();
  return !rated.at || Date.parse(newest.at) >= Date.parse(rated.at) - CLOCK_TOLERANCE_MS;
}

/** The logged rows, or null when the database could not be read: the page still shows the outputs,
 *  and says the history is missing. */
async function readLogged(ownerId: number, workflowId: string) {
  try {
    return await withModerators(
      // The primary: the page reloads right after a re-rate, and must see the row it wrote.
      await dbWrite
        .selectFrom('ModActivity')
        .select(['id', 'userId', 'activity', 'createdAt', 'details'])
        .where('entityType', '=', 'user')
        .where('entityId', '=', ownerId)
        .where('activity', 'in', [OUTPUT_RERATE_ACTIVITY, WORKFLOW_REFUND_ACTIVITY])
        .where(sql<string>`details->>'workflowId'`, '=', workflowId)
        .orderBy('createdAt', 'desc')
        .limit(HISTORY_LIMIT)
        .execute()
    );
  } catch (e) {
    console.error('[generation-output-history] read failed', e);
    return null;
  }
}

const amounts = (v: unknown): Record<string, number> =>
  v && typeof v === 'object'
    ? Object.fromEntries(
        Object.entries(v).filter((e): e is [string, number] => typeof e[1] === 'number')
      )
    : {};
