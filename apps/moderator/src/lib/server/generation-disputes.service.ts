import { sql, type ExpressionBuilder } from 'kysely';
import type { DB } from '@civitai/db-schema/kysely';
import { isProhibitedBlockedReason } from '@civitai/shared/orchestrator-blocked-reason';
import { NotificationCategory } from '@civitai/notifications';
import {
  GENERATION_DISPUTE_REFUND_CAP_BUZZ,
  GENERATION_DISPUTE_REVOKE_DAYS,
  generationDisputeRevocation,
  type GenerationDisputeOutput,
  type GenerationDisputeRefund,
  type GenerationDisputeStatus,
} from '@civitai/shared/generation-dispute';
import { orchestratorNsfwSeverity } from '@civitai/shared/orchestrator-nsfw-level';
import { withheldByRating } from '@civitai/shared/orchestrator-rating-block';
import { orchestratorExpiresAt } from '@civitai/shared/orchestrator-retention';
import { resolutionReasonLabel } from '@civitai/shared/resolution-reasons';
import { BLOB_ACTIONS, isRerateLevel } from '$lib/blob-actions';
import {
  customRefundAmountError,
  describeRefundRequest,
  sameRefundRequest,
  type RefundChoice,
} from '$lib/refund-amounts';
import { WORKFLOW_REFUND } from '$lib/workflow-refund';
import { GENERATION_DISPUTE_PAGE_SIZE } from '$lib/generation-dispute';
import { logToAxiom } from './axiom';
import { checkOutputWrites } from './blob-action-requests';
import { confirmsClear, getBlobViews, isCsamReview, originalsToAsk } from './manager-blobs';
import { rerateBlob } from './blob-actions';
import { mapBounded } from './bounded';
import { dbRead, dbWrite } from './db';
import {
  OUTPUT_RERATE_ACTIVITY,
  recordOutputRerate,
  WORKFLOW_REFUND_ACTIVITY,
} from './generation-output-history';
import { escapeLike } from './like';
import { recordModActivity } from './mod-activity';
import { asModerator, orchestratorSignInFailure } from './moderator-orchestrator';
import { getNotifications } from './notifications';
import { getUserWorkflowWithLegs, hasBlobId, requestOutputCount } from './user-workflows.service';
import { usersByIds } from './users.service';
import {
  getRefundState,
  isTerminalWorkflowStatus,
  refundWorkflow,
  UNFINISHED_REFUND_ERROR,
  type RefundRequest,
} from './workflow-refund';
import { parseWorkflowId } from './workflow-id';

/**
 * The moderators' side of a user's dispute of a blocked generation (docs/generation-review-plan.md,
 * slice (c)): the queue, an Overturn (re-rate and refund, claimed first), an Uphold, closing an expired
 * one, and turning a user's disputes off for a while. Rows are written here directly; the user is told
 * through the notification types the main app registers.
 */

/** The queue's tabs; Pending also lists rows an overturn claimed and has not finished. */
export const GENERATION_DISPUTE_TABS = ['Pending', 'Overturned', 'Upheld', 'Expired'] as const;
export type GenerationDisputeTab = (typeof GENERATION_DISPUTE_TABS)[number];

const tabStatuses = (tab: GenerationDisputeTab): GenerationDisputeStatus[] =>
  tab === 'Pending' ? ['Pending', 'Resolving'] : [tab];

/**
 * A request's submit time is in its id (`<owner>-<yyyyMMddHHmmss…>`), so its second part sorts in
 * time order: the queue lists the soonest to leave the orchestrator first, without asking it.
 */
const requestSubmittedSql = sql<string>`split_part(d."workflowId", '-', 2)`;

export type GenerationDisputeRow = {
  id: number;
  userId: number;
  username: string | null;
  workflowId: string;
  outputs: GenerationDisputeOutput[];
  userNote: string | null;
  status: GenerationDisputeStatus;
  createdAt: Date;
  /** Who claimed an overturn in progress, and when. */
  resolvingById: number | null;
  resolvingBy: string | null;
  resolvingAt: Date | null;
  resolvedBy: string | null;
  resolvedAt: Date | null;
  resolvedReason: string | null;
  resolvedMessage: string | null;
  internalNote: string | null;
  refunded: GenerationDisputeRefund | null;
  refundNote: string | null;
  /** When the orchestrator lets the request go (its retention from submit): after it, no ruling. */
  expiresAt: Date;
};

const rowSelect = [
  'd.id',
  'd.userId',
  'd.workflowId',
  'd.outputs',
  'd.userNote',
  'd.status',
  'd.createdAt',
  'd.resolvingById',
  'd.resolvingAt',
  'd.resolvedById',
  'd.resolvedAt',
  'd.resolvedReason',
  'd.resolvedMessage',
  'd.internalNote',
  'd.refunded',
  'd.refundNote',
] as const;

type RawRow = {
  id: number;
  userId: number;
  workflowId: string;
  outputs: unknown;
  userNote: string | null;
  status: string;
  createdAt: Date;
  resolvingById: number | null;
  resolvingAt: Date | null;
  resolvedById: number | null;
  resolvedAt: Date | null;
  resolvedReason: string | null;
  resolvedMessage: string | null;
  internalNote: string | null;
  refunded: unknown;
  refundNote: string | null;
};

/** A request's age, from its id (the orchestrator stamps the time into it), else the filing time. */
function requestMadeAt(row: Pick<RawRow, 'workflowId' | 'createdAt'>): Date {
  return parseWorkflowId(row.workflowId)?.submittedAt ?? row.createdAt;
}

async function hydrate(rows: RawRow[]): Promise<GenerationDisputeRow[]> {
  const names = await usersByIds(
    rows.flatMap((r) => [r.userId, r.resolvingById ?? 0, r.resolvedById ?? 0]).filter(Boolean)
  );
  const name = (id: number | null) => (id ? names.get(id)?.username ?? `#${id}` : null);
  return rows.map((r) => ({
    id: r.id,
    userId: r.userId,
    username: names.get(r.userId)?.username ?? null,
    workflowId: r.workflowId,
    outputs: Array.isArray(r.outputs) ? (r.outputs as GenerationDisputeOutput[]) : [],
    userNote: r.userNote,
    status: r.status as GenerationDisputeStatus,
    createdAt: r.createdAt,
    resolvingById: r.resolvingById,
    resolvingBy: name(r.resolvingById),
    resolvingAt: r.resolvingAt,
    resolvedBy: name(r.resolvedById),
    resolvedAt: r.resolvedAt,
    resolvedReason: r.resolvedReason,
    resolvedMessage: r.resolvedMessage,
    internalNote: r.internalNote,
    refunded: (r.refunded as GenerationDisputeRefund | null) ?? null,
    refundNote: r.refundNote,
    expiresAt: orchestratorExpiresAt(requestMadeAt(r)),
  }));
}

export type GenerationDisputeFilters = {
  tab: GenerationDisputeTab;
  q: string;
  /** Only disputes waiting more than a day. */
  waiting: boolean;
  page: number;
};

/** One page of the queue, oldest first while pending, newest ruling first otherwise; and the counts. */
export async function listGenerationDisputes(filters: GenerationDisputeFilters) {
  const { tab, q, waiting, page } = filters;
  const base = () => {
    let query = dbRead
      .selectFrom('GenerationDispute as d')
      .leftJoin('User as u', 'u.id', 'd.userId')
      .where('d.status', 'in', tabStatuses(tab));
    if (waiting && tab === 'Pending')
      query = query.where('d.createdAt', '<', new Date(Date.now() - 86_400_000));
    if (q) {
      const id = /^\d{1,9}$/.test(q) ? Number(q) : null;
      query = query.where((eb) =>
        eb.or([
          eb('d.workflowId', '=', q),
          ...(id ? [eb('d.id', '=', id), eb('d.userId', '=', id)] : []),
          eb('u.username', 'ilike', escapeLike(q) + '%'),
        ])
      );
    }
    return query;
  };
  const pending = tab === 'Pending';
  const [rows, total, counts] = await Promise.all([
    base()
      .select(rowSelect)
      // Pending: soonest-expiring first, so a ruling lands before the outputs are gone.
      .orderBy(pending ? requestSubmittedSql : sql`d."resolvedAt"`, pending ? 'asc' : 'desc')
      .orderBy('d.id', pending ? 'asc' : 'desc')
      .limit(GENERATION_DISPUTE_PAGE_SIZE + 1)
      .offset((page - 1) * GENERATION_DISPUTE_PAGE_SIZE)
      .execute(),
    base()
      .select((eb) => eb.fn.countAll<string>().as('c'))
      .executeTakeFirst(),
    countGenerationDisputes().catch((err) => {
      console.error('[generation-disputes] counts failed', err);
      return null;
    }),
  ]);
  return {
    items: await hydrate(rows.slice(0, GENERATION_DISPUTE_PAGE_SIZE) as RawRow[]),
    hasMore: rows.length > GENERATION_DISPUTE_PAGE_SIZE,
    total: Number(total?.c ?? 0),
    counts,
  };
}

/** Rows per tab, for the tabs and the sidebar badge (Pending counts claimed overturns too). */
export async function countGenerationDisputes(): Promise<Record<GenerationDisputeTab, number>> {
  const rows = await dbRead
    .selectFrom('GenerationDispute')
    .select(['status', (eb) => eb.fn.countAll<string>().as('c')])
    .groupBy('status')
    .execute();
  const by = Object.fromEntries(rows.map((r) => [r.status, Number(r.c)]));
  return {
    Pending: (by.Pending ?? 0) + (by.Resolving ?? 0),
    Overturned: by.Overturned ?? 0,
    Upheld: by.Upheld ?? 0,
    Expired: by.Expired ?? 0,
  };
}

/** One dispute, read from the primary: the page reloads right after a ruling. */
export async function getGenerationDispute(id: number): Promise<GenerationDisputeRow | null> {
  const row = await dbWrite
    .selectFrom('GenerationDispute as d')
    .select(rowSelect)
    .where('d.id', '=', id)
    .executeTakeFirst();
  return row ? (await hydrate([row as RawRow]))[0] : null;
}

export type UserDisputeRecord = {
  filed30d: number;
  overturned30d: number;
  upheld30d: number;
  today: number;
  revokedUntil: string | null;
};

/** What a user's disputes look like lately, and whether they are turned off. */
export async function getUserDisputeRecord(userId: number): Promise<UserDisputeRecord> {
  const since = new Date(Date.now() - 30 * 86_400_000);
  const [counts, user] = await Promise.all([
    dbRead
      .selectFrom('GenerationDispute')
      .select([
        (eb) => eb.fn.countAll<string>().as('filed'),
        sql<string>`count(*) FILTER (WHERE status = 'Overturned')`.as('overturned'),
        sql<string>`count(*) FILTER (WHERE status = 'Upheld')`.as('upheld'),
        sql<string>`count(*) FILTER (WHERE "createdAt" > now() - interval '1 day')`.as('today'),
      ])
      .where('userId', '=', userId)
      .where('createdAt', '>', since)
      .executeTakeFirst(),
    dbWrite.selectFrom('User').select('meta').where('id', '=', userId).executeTakeFirst(),
  ]);
  return {
    filed30d: Number(counts?.filed ?? 0),
    overturned30d: Number(counts?.overturned ?? 0),
    upheld30d: Number(counts?.upheld ?? 0),
    today: Number(counts?.today ?? 0),
    revokedUntil: generationDisputeRevocation(user?.meta)?.revokedUntil ?? null,
  };
}

/** Longer than an overturn can run (its re-rates' budget, the refund and the notification). */
const CLAIM_STALE_MS = 5 * 60_000;

/** A Resolving row's claim is this moderator's, or old enough that its overturn has stopped. */
const claimHeldBy = (eb: ExpressionBuilder<DB, 'GenerationDispute'>, moderatorId: number) =>
  eb.or([
    eb('resolvingById', '=', moderatorId),
    eb('resolvingAt', '<', new Date(Date.now() - CLAIM_STALE_MS)),
  ]);

export type RulingResult =
  /** `warning`: the ruling stands, with something the moderator should know (a notice not sent). */
  | { ok: true; status: GenerationDisputeStatus; warning?: string }
  | { ok: false; status: number; error: string; signInRequired?: boolean };

const refuse = (status: number, error: string): RulingResult => ({ ok: false, status, error });

/** Sends the outcome to the user; throws when the notifications service did not take it. */
async function notify(
  dispute: Pick<GenerationDisputeRow, 'id' | 'userId'>,
  type:
    | 'generation-dispute-overturned'
    | 'generation-dispute-upheld'
    | 'generation-dispute-expired',
  details: Record<string, unknown>
) {
  await getNotifications().createNotification({
    type,
    key: `${type}:${dispute.id}`,
    category: NotificationCategory.System,
    userId: dispute.userId,
    details,
  });
}

/**
 * A ruling's notice, best-effort: the ruling is already recorded, and the generator shows it with its
 * reason. A failed notice is logged, and the moderator is told what the warning says.
 */
async function notifyBestEffort(
  dispute: Pick<GenerationDisputeRow, 'id' | 'userId'>,
  type: Parameters<typeof notify>[1],
  details: Record<string, unknown>,
  outcome: GenerationDisputeStatus,
  moderatorId: number
): Promise<string | undefined> {
  try {
    await notify(dispute, type, details);
    await recordDisputeEvent(dispute.id, moderatorId, 'noticeSent', { outcome });
    return undefined;
  } catch {
    void logToAxiom({
      name: 'generation-dispute-notify-failed',
      type: 'warning',
      payload: { disputeId: dispute.id, outcome },
    });
    await recordDisputeEvent(dispute.id, moderatorId, 'noticeFailed', { outcome });
    return "The user could not be told; they'll see the ruling in the generator.";
  }
}

/** One step of a dispute's handling, for its history (`getDisputeHistory`). Best-effort. */
const recordDisputeEvent = (
  disputeId: number,
  moderatorId: number,
  event: DisputeEvent,
  details?: Record<string, unknown>
) =>
  recordModActivity({
    userId: moderatorId,
    entityType: DISPUTE_ENTITY,
    entityId: disputeId,
    activity: `generationDispute:${event}`,
    details,
  });

type DisputeEvent =
  | 'claimed'
  | 'draftSaved'
  | 'overturnFailed'
  | 'released'
  | 'expired'
  | 'noticeSent'
  | 'noticeFailed';

type OverturnInput = Parameters<typeof runOverturn>[0];

/** An overturn's refund choice as a draft keeps it. */
export type DraftRefund = { choice: RefundChoice; amount?: number; noRefundReason?: string | null };

/**
 * Overturn, recording a failed attempt on a claimed dispute so the panel can say what stopped it
 * (`getLastOverturnFailure`). Refusals before the claim leave nothing to resume and are not recorded.
 */
export async function overturnGenerationDispute(input: OverturnInput): Promise<RulingResult> {
  const result = await runOverturn(input);
  if (!result.ok && !result.signInRequired) {
    const claimed = await dbWrite
      .selectFrom('GenerationDispute')
      .select('id')
      .where('id', '=', input.disputeId)
      .where('status', '=', 'Resolving')
      .where('resolvingById', '=', input.moderatorId)
      .executeTakeFirst();
    if (claimed)
      await recordDisputeEvent(input.disputeId, input.moderatorId, 'overturnFailed', {
        error: result.error,
        status: result.status,
      });
  }
  return result;
}

const DISPUTE_ENTITY = 'generationDispute';
const OVERTURN_FAILURE_ACTIVITY: `generationDispute:${DisputeEvent}` =
  'generationDispute:overturnFailed';

/**
 * Who last saved the open dispute's overturn draft (a Save draft or a claim, which saves it too), and
 * when; null when there is no draft or the dispute is decided.
 */
export async function getDraftAuthor(
  dispute: Pick<
    GenerationDisputeRow,
    'id' | 'status' | 'outputs' | 'resolvedReason' | 'resolvedMessage' | 'internalNote'
  >
): Promise<{ moderatorId: number; by: string; at: Date; refund: DraftRefund | null } | null> {
  const open = dispute.status === 'Pending' || dispute.status === 'Resolving';
  const hasDraft =
    !!dispute.resolvedReason ||
    !!dispute.resolvedMessage ||
    !!dispute.internalNote ||
    dispute.outputs.some((o) => o.overturnLevel);
  if (!open || !hasDraft) return null;
  const row = await dbRead
    .selectFrom('ModActivity')
    .select(['userId', 'createdAt', 'details'])
    .where('entityType', '=', DISPUTE_ENTITY)
    .where('entityId', '=', dispute.id)
    .where('activity', 'in', ['generationDispute:draftSaved', 'generationDispute:claimed'])
    .orderBy('createdAt', 'desc')
    .orderBy('id', 'desc')
    .limit(1)
    .executeTakeFirst();
  if (!row?.userId) return null;
  const names = await usersByIds([row.userId]);
  const refund = (row.details as { refund?: DraftRefund } | null)?.refund;
  return {
    moderatorId: row.userId,
    by: names.get(row.userId)?.username ?? `#${row.userId}`,
    at: row.createdAt,
    refund: refund && typeof refund.choice === 'string' ? refund : null,
  };
}

/** The last failed overturn attempt since the current claim, or null. */
export async function getLastOverturnFailure(
  dispute: Pick<GenerationDisputeRow, 'id' | 'status' | 'resolvingAt'>
): Promise<{ error: string; at: Date } | null> {
  if (dispute.status !== 'Resolving' || !dispute.resolvingAt) return null;
  const row = await dbRead
    .selectFrom('ModActivity')
    .select(['details', 'createdAt'])
    .where('entityType', '=', DISPUTE_ENTITY)
    .where('entityId', '=', dispute.id)
    .where('activity', '=', OVERTURN_FAILURE_ACTIVITY)
    .where('createdAt', '>=', dispute.resolvingAt)
    .orderBy('createdAt', 'desc')
    .limit(1)
    .executeTakeFirst();
  const error = (row?.details as { error?: unknown } | null)?.error;
  return row && typeof error === 'string' ? { error, at: row.createdAt } : null;
}

/**
 * An overturn claims the row first (Pending → Resolving), so a concurrent Uphold cannot win it. Every
 * step up to the close is retry-safe, so a failure there is resumed by running it again. The notice is
 * best-effort: a failed one is reported to the moderator, and the user still sees the ruling.
 */
async function runOverturn(input: {
  disputeId: number;
  moderatorId: number;
  /** The level for each disputed output, by blob id. */
  levels: Record<string, string>;
  reason: string;
  message: string | null;
  /** Never shown to the user; required with the reason "Other". */
  internalNote: string | null;
  /** Holds the large-refund permission (read only when the refund cap is set). */
  mayRefundLarge: boolean;
  /**
   * How much to refund: everything left (the default), the released outputs' share of the charge, a
   * set amount, or nothing (with `noRefundReason`, kept in the history, never shown to the user).
   */
  refund?: { choice: RefundChoice; amount?: number; noRefundReason?: string | null };
}): Promise<RulingResult> {
  const refundChoice = input.refund?.choice ?? 'whole';
  if (refundChoice === 'none' && !input.refund?.noRefundReason?.trim())
    return refuse(400, 'Say why this overturn refunds nothing.');
  const amountError =
    refundChoice === 'custom' ? customRefundAmountError(input.refund?.amount) : null;
  if (amountError) return refuse(400, amountError);
  if (!BLOB_ACTIONS.rerate.ready || !WORKFLOW_REFUND.ready)
    return refuse(409, 'Overturns are off until re-rating and refunds are turned on.');
  const dispute = await getGenerationDispute(input.disputeId);
  if (!dispute) return refuse(404, 'No such dispute.');
  if (dispute.status !== 'Pending' && dispute.status !== 'Resolving')
    return refuse(409, `This dispute was already ${dispute.status.toLowerCase()}.`);
  const blobIds = dispute.outputs.map((o) => o.id);
  if (blobIds.some((id) => !isRerateLevel(input.levels[id])))
    return refuse(400, 'Pick a rating for every disputed output.');

  // Read before claiming: an expired or child-safety request must never be claimed.
  const checked = await checkOutputWrites(dispute.workflowId, blobIds, input.moderatorId, {
    includeServed: true,
  });
  if (!checked.ok) {
    if (checked.status === 404)
      return refuse(409, 'The orchestrator no longer has this request: close it as expired.');
    return {
      ok: false,
      status: checked.status,
      error: checked.error,
      signInRequired: checked.signInRequired,
    };
  }
  const refused = [...checked.outputs.values()].find((r) => !r.ok);
  if (refused && !refused.ok) return refuse(refused.status, refused.error);
  // The refund covers the whole request, so no output of it may be a child-safety matter now: a
  // prohibited block on the workflow, or a CSAM review on any withheld output's own record.
  if (checked.workflow.withheld.some((o) => isProhibitedBlockedReason(o.reason)))
    return refuse(
      409,
      'This request has a child-safety block: it belongs to the child-safety review.'
    );
  // Every other output with a blob of its own, served ones too: the workflow read can lack a block
  // that the blob's own record has.
  // Only outputs that produced a blob: one still generating, failed or canceled has no record to read.
  const levels = new Map<string, string | null>([
    ...checked.workflow.withheld
      .filter((o) => originalsToAsk([o]).length)
      .map((o) => [o.id!, o.nsfwLevel] as const),
    ...checked.workflow.media.filter(hasBlobId).map((m) => [m.id, m.nsfwLevel] as const),
  ]);
  const siblings = [...levels.keys()].filter((id) => !blobIds.includes(id));
  if (siblings.length) {
    const views = await getBlobViews(siblings, asModerator(input.moderatorId));
    if (
      Object.values(views).some(
        (v) => isCsamReview(v.review) || isProhibitedBlockedReason(v.blockedReason)
      )
    )
      return refuse(409, 'An output of this request is under child-safety review.');
    // Fails closed: a sibling clears only on its own record, read in full.
    if (siblings.some((id) => views[id]?.status === 'gone'))
      return refuse(
        409,
        'An output of this request no longer exists, so the request cannot be confirmed clear of a child-safety review and cannot be overturned.'
      );
    if (siblings.some((id) => !views[id] || views[id].status === 'unreadable'))
      return refuse(
        502,
        "Could not confirm that no output of this request is a child-safety matter: an output's record could not be read. Try again."
      );
    if (siblings.some((id) => !confirmsClear(views[id], levels.get(id) ?? null)))
      return refuse(
        409,
        "An output's record on the orchestrator is incomplete, so this request cannot be confirmed clear of a child-safety review and cannot be overturned here."
      );
  }

  let charges;
  try {
    charges = await getUserWorkflowWithLegs(
      dispute.userId,
      dispute.workflowId,
      asModerator(input.moderatorId)
    );
  } catch (e) {
    const signIn = orchestratorSignInFailure(e);
    if (signIn) return { ok: false, ...signIn };
    console.error('[generation-disputes] charge read failed', e);
    return refuse(502, 'Could not reach the orchestrator.');
  }
  if (!charges)
    return refuse(409, 'The orchestrator no longer has this request: close it as expired.');
  const { legs, workflow } = charges;
  // A read that carried no charges says nothing about the refund: never close on it.
  if (legs === null)
    return refuse(502, "The orchestrator's answer carried no charges; run Overturn again.");
  const charged = legs.filter((l) => l.type === 'debit').reduce((t, l) => t + l.amount, 0);
  // What would be released, by the one rating rule: an output re-rated above what the request allows
  // (green-paid ones never allow mature results) stays hidden. Sizes the released share.
  const staysHidden = blobIds
    .map((id) => input.levels[id])
    .filter((level) =>
      withheldByRating({
        nsfwLevel: level,
        nsfwCap: checked.workflow.nsfwCap,
        allowMatureContent: checked.workflow.allowMatureContent,
      })
    );
  const outputCount = requestOutputCount(checked.workflow);
  // A refund this dispute already started keeps its request: a resume finishes it, whatever the form
  // says now, so the user is never told "no refund" (or another amount) after Buzz was sent.
  const before = await getRefundState(dispute.workflowId, legs);
  if (before.kind === 'unknown') return refuse(502, `${before.error} Run Overturn again.`);
  const started = before.kind === 'ready' ? before.byDecision[`dispute:${dispute.id}`] : undefined;
  const asked: RefundRequest | null =
    refundChoice === 'none'
      ? null
      : refundChoice === 'share'
      ? { kind: 'share', released: blobIds.length - staysHidden.length, outputs: outputCount }
      : refundChoice === 'custom'
      ? { kind: 'custom', amount: input.refund!.amount! }
      : { kind: 'whole' };
  const refundRequest = started ? started.request : asked;
  // Refused before the claim and re-rate, so nothing has changed when the moderator comes back later.
  if (refundRequest && !isTerminalWorkflowStatus(workflow.status))
    return refuse(409, UNFINISHED_REFUND_ERROR);
  const choice: RefundChoice = refundRequest?.kind ?? 'none';
  const choiceKept =
    started && !sameRefundRequest(started.request, asked)
      ? `This overturn's refund had already started as ${describeRefundRequest(
          started.request
        )}, so the resume kept to that, not to the choice sent.`
      : undefined;
  // The cap applies to what this overturn would refund at most, not to the whole charge.
  const atMost =
    refundRequest === null
      ? 0
      : refundRequest.kind === 'custom'
      ? Math.min(refundRequest.amount, charged)
      : refundRequest.kind === 'share' && refundRequest.outputs > 0
      ? Math.floor((charged * refundRequest.released) / refundRequest.outputs)
      : charged;
  if (
    GENERATION_DISPUTE_REFUND_CAP_BUZZ !== null &&
    atMost > GENERATION_DISPUTE_REFUND_CAP_BUZZ &&
    !input.mayRefundLarge
  )
    return refuse(
      403,
      `Its refund is over ${GENERATION_DISPUTE_REFUND_CAP_BUZZ} Buzz: a moderator with the large-refund permission must overturn it.`
    );

  // Claim. A row already Resolving is resumed by its own claimer, or taken over once its claim is
  // older than an overturn can run; the claim's time is its token for the steps below.
  const claimedAt = new Date();
  const claimed = await dbWrite
    .updateTable('GenerationDispute')
    .set({
      status: 'Resolving',
      resolvingById: input.moderatorId,
      resolvingAt: claimedAt,
      // What the moderator entered, kept so a resume (or a released draft) starts from it. The user is
      // shown a reason or message only once the ruling is final.
      resolvedReason: input.reason,
      resolvedMessage: input.message,
      internalNote: input.internalNote,
      outputs: JSON.stringify(
        dispute.outputs.map((o) => ({ ...o, overturnLevel: input.levels[o.id] ?? null }))
      ),
    })
    .where('id', '=', dispute.id)
    .where((eb) =>
      eb.or([
        eb('status', '=', 'Pending'),
        eb.and([eb('status', '=', 'Resolving'), claimHeldBy(eb, input.moderatorId)]),
      ])
    )
    .returning('id')
    .executeTakeFirst();
  if (!claimed)
    return refuse(409, 'Another moderator decided this dispute, or is overturning it now.');
  await recordDisputeEvent(dispute.id, input.moderatorId, 'claimed', {
    resumed: dispute.status === 'Resolving',
    // Kept so a resume starts from the same refund choice; a refund already started keeps its own.
    refund: started
      ? {
          choice: started.request.kind,
          amount: started.request.kind === 'custom' ? started.request.amount : undefined,
        }
      : input.refund ?? { choice: 'whole' },
  });
  /** Whether this overturn still holds its claim: released, taken over or decided means stop. */
  const stillClaimed = async () =>
    !!(await dbWrite
      .selectFrom('GenerationDispute')
      .select('id')
      .where('id', '=', dispute.id)
      .where('status', '=', 'Resolving')
      .where('resolvingById', '=', input.moderatorId)
      .where('resolvingAt', '=', claimedAt)
      .executeTakeFirst());
  const lostClaim = () =>
    refuse(
      409,
      'This overturn was taken over or released (perhaps by you in another tab); reload.'
    );

  // Re-rate, a few at a time. A level already set is a no-op.
  const fetchManager = asModerator(input.moderatorId);
  const results = await mapBounded(
    blobIds,
    async (blobId) => {
      const one = checked.outputs.get(blobId);
      if (!one?.ok) return { ok: false as const, error: 'unreadable' };
      const level = input.levels[blobId] as Parameters<typeof rerateBlob>[1];
      if (orchestratorNsfwSeverity(one.view.nsfwLevel) === orchestratorNsfwSeverity(level))
        return { ok: true as const };
      // A lost sign-in is returned, not thrown: the bounded map turns a throw into a silent miss.
      const written = await rerateBlob(blobId, level, fetchManager).catch((e: unknown) => {
        const signIn = orchestratorSignInFailure(e);
        if (!signIn) throw e;
        return { ok: false as const, status: signIn.status, error: signIn.error, signIn };
      });
      if (written.ok)
        await recordOutputRerate({
          moderatorId: input.moderatorId,
          ownerId: dispute.userId,
          workflowId: dispute.workflowId,
          blobId,
          from: one.view.nsfwLevel,
          to: level,
        });
      return written;
    },
    { concurrency: 3, budgetMs: 60_000 }
  );
  // No sign-in left, or the orchestrator refused the moderator's token: sign in again, then resume.
  const lostSignIn = results.find(
    (r) =>
      r &&
      !r.ok &&
      ((r as { signIn?: { signInRequired: boolean } }).signIn?.signInRequired ||
        (r as { status?: number }).status === 401)
  );
  if (lostSignIn)
    return {
      ok: false,
      status: 401,
      error: 'Sign in to the orchestrator again, then run Overturn to resume.',
      signInRequired: true,
    };
  const failedRerates = results.filter((r) => !r?.ok).length;
  if (failedRerates)
    return refuse(
      502,
      `${failedRerates} re-rate(s) did not go through; run Overturn again to resume.`
    );

  if (!(await stillClaimed())) return lostClaim();

  // Refund what the moderator chose (made once per dispute). One it will not refund (nothing
  // charged, fund-paid, partly credited by the orchestrator) overturns without a refund, and says
  // why; a Buzz failure, or a refund racing this one, stays to be resumed.
  const reason = resolutionReasonLabel(input.reason) ?? input.reason;
  let refundNote: string | null = null;
  if (refundRequest) {
    const refund = await refundWorkflow({
      moderatorId: input.moderatorId,
      ownerId: dispute.userId,
      workflowId: dispute.workflowId,
      workflowStatus: workflow.status,
      reason: `Dispute #${dispute.id} overturned: ${reason}`,
      legs,
      request: refundRequest,
      idempotencyKey: `dispute:${dispute.id}`,
      disputeId: dispute.id,
      via: 'dispute',
    });
    if (!refund.ok) {
      const unrefundable =
        refund.status === 409 && !refund.raced && !refund.choiceChanged && !refund.unfinished;
      if (!unrefundable)
        return refuse(refund.status, `${refund.error} Run Overturn again to resume.`);
      refundNote = refund.error;
    }
  }
  // What the request has got back, as the ledger shows it now, never this call's part alone.
  const state = await getRefundState(dispute.workflowId, legs);
  // Never tell the user "no refund" because the ledger could not be read back.
  if (state.kind === 'unknown') return refuse(502, `${state.error} Run Overturn again to resume.`);
  // No refund chosen: this decision gave nothing back, whatever the request got from elsewhere.
  const refunded: GenerationDisputeRefund =
    state.kind === 'ready' && choice !== 'none'
      ? Object.fromEntries(
          state.accounts.filter((a) => a.refunded > 0).map((a) => [a.accountType, a.refunded])
        )
      : {};

  // Close, while the claim is still this overturn's (status, moderator and the claim's own time): the
  // money has moved, so the ruling is recorded before anything else can fail.
  const closed = await dbWrite
    .updateTable('GenerationDispute')
    .set({
      status: 'Overturned',
      resolvedById: input.moderatorId,
      resolvedAt: new Date(),
      resolvedReason: input.reason,
      resolvedMessage: input.message,
      internalNote: input.internalNote,
      refunded: JSON.stringify(refunded),
      refundNote,
    })
    .where('id', '=', dispute.id)
    .where('status', '=', 'Resolving')
    .where('resolvingById', '=', input.moderatorId)
    .where('resolvingAt', '=', claimedAt)
    .returning('id')
    .executeTakeFirst();
  if (!closed) return lostClaim();
  await recordModActivity({
    userId: input.moderatorId,
    entityType: 'user',
    entityId: dispute.userId,
    activity: 'generationDispute:overturn',
    details: {
      disputeId: dispute.id,
      workflowId: dispute.workflowId,
      reason: input.reason,
      note: input.internalNote ?? undefined,
      refundChoice: choice,
      noRefundReason: choice === 'none' ? input.refund?.noRefundReason : undefined,
    },
  });

  const warning = await notifyBestEffort(
    dispute,
    'generation-dispute-overturned',
    {
      reasonLabel: reason,
      message: input.message ?? undefined,
      released: blobIds.length - staysHidden.length,
      staysHidden: staysHidden.map((l) => l.toUpperCase()),
      refunded,
      refundNote: refundNote ?? undefined,
    },
    'Overturned',
    input.moderatorId
  );
  return {
    ok: true,
    status: 'Overturned',
    warning: [choiceKept, warning].filter(Boolean).join(' ') || undefined,
  };
}

/**
 * Uphold: the block stands, the user is told why. Only from Pending: a claimed overturn must be
 * released first. Nothing is written to the orchestrator.
 */
export async function upholdGenerationDispute(input: {
  disputeId: number;
  moderatorId: number;
  reason: string;
  message: string | null;
  internalNote: string | null;
}): Promise<RulingResult> {
  const dispute = await getGenerationDispute(input.disputeId);
  if (!dispute) return refuse(404, 'No such dispute.');
  const upheld = await dbWrite
    .updateTable('GenerationDispute')
    .set({
      status: 'Upheld',
      resolvedById: input.moderatorId,
      resolvedAt: new Date(),
      resolvedReason: input.reason,
      resolvedMessage: input.message,
      internalNote: input.internalNote,
    })
    .where('id', '=', dispute.id)
    .where('status', '=', 'Pending')
    .returning('id')
    .executeTakeFirst();
  if (!upheld)
    return refuse(
      409,
      dispute.status === 'Resolving'
        ? 'An overturn is in progress: release it to Pending first.'
        : `This dispute was already ${dispute.status.toLowerCase()}.`
    );
  // An earlier overturn attempt may already have changed things; the user is told so.
  const earlier = dispute.resolvingAt
    ? 'A moderator had started to overturn it first; any rating change or refund already made stands.'
    : undefined;
  await recordModActivity({
    userId: input.moderatorId,
    entityType: 'user',
    entityId: dispute.userId,
    activity: 'generationDispute:uphold',
    details: { disputeId: dispute.id, workflowId: dispute.workflowId, reason: input.reason },
  });
  const warning = await notifyBestEffort(
    dispute,
    'generation-dispute-upheld',
    {
      reasonLabel: resolutionReasonLabel(input.reason) ?? input.reason,
      message: [input.message, earlier].filter(Boolean).join(' ') || undefined,
    },
    'Upheld',
    input.moderatorId
  );
  return { ok: true, status: 'Upheld', warning };
}

/**
 * Keep what a moderator has entered for an overturn, without starting it: the reason, the message, the
 * internal note and each output's level. On an open dispute only, and not on one another moderator
 * is overturning now. Nothing reaches the user until a ruling is final.
 */
export async function saveOverturnDraft(input: {
  disputeId: number;
  moderatorId: number;
  levels: Record<string, string>;
  reason: string | null;
  message: string | null;
  internalNote: string | null;
  refund?: DraftRefund;
}): Promise<RulingResult | { ok: true; status: 'draft' }> {
  const dispute = await getGenerationDispute(input.disputeId);
  if (!dispute) return refuse(404, 'No such dispute.');
  const saved = await dbWrite
    .updateTable('GenerationDispute')
    .set({
      resolvedReason: input.reason,
      resolvedMessage: input.message,
      internalNote: input.internalNote,
      outputs: JSON.stringify(
        dispute.outputs.map((o) => ({
          ...o,
          overturnLevel: isRerateLevel(input.levels[o.id]) ? input.levels[o.id] : null,
        }))
      ),
    })
    .where('id', '=', dispute.id)
    .where((eb) =>
      eb.or([
        eb('status', '=', 'Pending'),
        eb.and([eb('status', '=', 'Resolving'), claimHeldBy(eb, input.moderatorId)]),
      ])
    )
    .returning('id')
    .executeTakeFirst();
  if (!saved)
    return refuse(409, 'This dispute was decided, or another moderator is overturning it now.');
  await recordDisputeEvent(dispute.id, input.moderatorId, 'draftSaved', {
    reason: input.reason,
    refund: input.refund ?? { choice: 'whole' },
  });
  return { ok: true, status: 'draft' };
}

/**
 * Put a claimed overturn back to Pending (what the attempt did stays in the dispute's history): its
 * claimer at any time, anyone else once the claim is older than an overturn can run, so a running one
 * is never pulled from under it.
 */
export async function releaseGenerationDispute(
  disputeId: number,
  moderatorId: number
): Promise<RulingResult> {
  const released = await dbWrite
    .updateTable('GenerationDispute')
    .set({ status: 'Pending' })
    .where('id', '=', disputeId)
    .where('status', '=', 'Resolving')
    .where((eb) => claimHeldBy(eb, moderatorId))
    .returning('id')
    .executeTakeFirst();
  if (released) await recordDisputeEvent(disputeId, moderatorId, 'released');
  return released
    ? { ok: true, status: 'Pending' }
    : refuse(409, 'Only a claimed overturn can be released, by its claimer or once it is stale.');
}

/** Close a dispute whose request the orchestrator no longer has, and tell the user. */
export async function expireGenerationDispute(input: {
  disputeId: number;
  moderatorId: number;
}): Promise<RulingResult> {
  const dispute = await getGenerationDispute(input.disputeId);
  if (!dispute) return refuse(404, 'No such dispute.');
  let still;
  try {
    still = await getUserWorkflowWithLegs(
      dispute.userId,
      dispute.workflowId,
      asModerator(input.moderatorId)
    );
  } catch (e) {
    const signIn = orchestratorSignInFailure(e);
    if (signIn) return { ok: false, ...signIn };
    return refuse(502, 'Could not reach the orchestrator to confirm it expired.');
  }
  if (still) return refuse(409, 'The orchestrator still has this request: rule on it instead.');
  const closed = await dbWrite
    .updateTable('GenerationDispute')
    // An overturn's draft reason and message are cleared: an expired ruling tells the user neither.
    .set({
      status: 'Expired',
      resolvedById: input.moderatorId,
      resolvedAt: new Date(),
      resolvedReason: null,
      resolvedMessage: null,
      internalNote: null,
    })
    .where('id', '=', dispute.id)
    .where('status', 'in', ['Pending', 'Resolving'])
    .returning('id')
    .executeTakeFirst();
  if (!closed) return refuse(409, `This dispute was already ${dispute.status.toLowerCase()}.`);
  await recordDisputeEvent(dispute.id, input.moderatorId, 'expired');
  const warning = await notifyBestEffort(
    dispute,
    'generation-dispute-expired',
    {},
    'Expired',
    input.moderatorId
  );
  return { ok: true, status: 'Expired', warning };
}

/** Turn a user's disputes off for `GENERATION_DISPUTE_REVOKE_DAYS`; merged into `meta` in SQL. */
export async function revokeGenerationDisputes(input: {
  userId: number;
  moderatorId: number;
  reason: string;
}) {
  const now = new Date();
  const revocation = {
    revokedUntil: new Date(
      now.getTime() + GENERATION_DISPUTE_REVOKE_DAYS * 86_400_000
    ).toISOString(),
    revokedById: input.moderatorId,
    revokedAt: now.toISOString(),
  };
  const updated = await dbWrite
    .updateTable('User')
    .set({
      meta: sql`CASE WHEN jsonb_typeof("meta") = 'object' THEN "meta" ELSE '{}'::jsonb END || jsonb_build_object('generationDisputes', ${JSON.stringify(
        revocation
      )}::jsonb)`,
    })
    .where('id', '=', input.userId)
    .returning('id')
    .executeTakeFirst();
  if (!updated) return refuse(404, 'No such user.');
  await recordModActivity({
    userId: input.moderatorId,
    entityType: 'user',
    entityId: input.userId,
    activity: 'generationDispute:revoke',
    details: { revokedUntil: revocation.revokedUntil, reason: input.reason },
  });
  return { ok: true as const, revokedUntil: revocation.revokedUntil };
}

/** Turn a user's disputes back on. */
export async function restoreGenerationDisputes(input: { userId: number; moderatorId: number }) {
  const updated = await dbWrite
    .updateTable('User')
    .set({
      meta: sql`CASE WHEN jsonb_typeof("meta") = 'object' THEN "meta" - 'generationDisputes' ELSE "meta" END`,
    })
    .where('id', '=', input.userId)
    .returning('id')
    .executeTakeFirst();
  if (!updated) return refuse(404, 'No such user.');
  await recordModActivity({
    userId: input.moderatorId,
    entityType: 'user',
    entityId: input.userId,
    activity: 'generationDispute:restore',
  });
  return { ok: true as const };
}

/** One line of a dispute's history, newest first. */
export type DisputeHistoryEntry = {
  key: string;
  at: Date;
  /** Who did it: a moderator's name, or the user for the filing. */
  by: string | null;
  text: string;
  tone: 'default' | 'success' | 'error';
};

const DISPUTE_EVENT_TEXT: Record<
  string,
  (d: Record<string, unknown>) => Omit<DisputeHistoryEntry, 'key' | 'at' | 'by'>
> = {
  'generationDispute:claimed': (d) => ({
    text: d.resumed ? 'Resumed the overturn' : 'Started an overturn (claimed it)',
    tone: 'default',
  }),
  'generationDispute:draftSaved': () => ({ text: 'Saved an overturn draft', tone: 'default' }),
  'generationDispute:overturnFailed': (d) => ({
    text: `Overturn attempt failed: ${typeof d.error === 'string' ? d.error : 'unknown error'}`,
    tone: 'error',
  }),
  'generationDispute:released': () => ({
    text: 'Released the overturn to Pending',
    tone: 'default',
  }),
  'generationDispute:overturn': (d) => ({
    text: `Overturned${
      typeof d.reason === 'string' ? ` (${resolutionReasonLabel(d.reason) ?? d.reason})` : ''
    }${
      d.refundChoice === 'none'
        ? `, no refund${typeof d.noRefundReason === 'string' ? `: ${d.noRefundReason}` : ''}`
        : ''
    }`,
    tone: 'success',
  }),
  'generationDispute:uphold': (d) => ({
    text: `Upheld${
      typeof d.reason === 'string' ? ` (${resolutionReasonLabel(d.reason) ?? d.reason})` : ''
    }`,
    tone: 'default',
  }),
  'generationDispute:expired': () => ({ text: 'Closed as expired', tone: 'default' }),
  'generationDispute:noticeSent': (d) => ({
    text: `The user was told${
      typeof d.outcome === 'string' ? ` (${d.outcome.toLowerCase()})` : ''
    }`,
    tone: 'default',
  }),
  'generationDispute:noticeFailed': (d) => ({
    text: `The user could not be told${
      typeof d.outcome === 'string' ? ` (${d.outcome.toLowerCase()})` : ''
    }`,
    tone: 'error',
  }),
  'generationDispute:revoke': (d) => ({
    text: `Turned the user's disputes off${
      typeof d.revokedUntil === 'string' ? ` until ${d.revokedUntil.slice(0, 10)}` : ''
    }${typeof d.reason === 'string' ? `: ${d.reason}` : ''}`,
    tone: 'default',
  }),
  'generationDispute:restore': () => ({
    text: "Turned the user's disputes back on",
    tone: 'default',
  }),
  [WORKFLOW_REFUND_ACTIVITY]: (d) => {
    const parts = Object.entries((d.refunded as Record<string, number> | null) ?? {}).map(
      ([account, amount]) => `${amount} ${account}`
    );
    const choice =
      d.choice === 'share'
        ? " (the released outputs' share)"
        : d.choice === 'custom'
        ? ' (a set amount)'
        : '';
    return { text: `Refunded ${parts.join(', ') || 'nothing'}${choice}`, tone: 'success' };
  },
};

/** Re-rates closer together than this, by one moderator, are one action. */
const RERATE_GROUP_MS = 60_000;

/** "Re-rated 4 outputs: X → R", or each one's change when they differ, oldest first (as given). */
function rerateLine(details: Record<string, unknown>[], outputNumber: Map<string, number>) {
  const level = (v: unknown) => (typeof v === 'string' ? v.toUpperCase() : 'unrated');
  const change = (d: Record<string, unknown>) => `${level(d.from)} → ${level(d.to)}`;
  // A disputed output by its number; any other output of the request by the start of its id.
  const name = (d: Record<string, unknown>) =>
    typeof d.blobId !== 'string'
      ? 'output ?'
      : outputNumber.has(d.blobId)
      ? `output #${outputNumber.get(d.blobId)}`
      : `output ${d.blobId.slice(0, 8)}…`;
  const changes = details;
  if (changes.length === 1) return `Re-rated ${name(changes[0])}: ${change(changes[0])}`;
  const all = new Set(changes.map(change));
  return all.size === 1
    ? `Re-rated ${changes.length} outputs: ${[...all][0]}`
    : `Re-rated ${changes.length} outputs: ${changes
        .map((d) => `${name(d).replace('output ', '')} ${change(d)}`)
        .join(', ')}`;
}

/**
 * Everything done on a dispute, newest first: its filing, each claim, draft, re-rate, refund (and failed
 * attempt), release, ruling and notice, and turning the user's disputes off or on since it was filed.
 */
export async function getDisputeHistory(
  dispute: Pick<
    GenerationDisputeRow,
    'id' | 'userId' | 'username' | 'workflowId' | 'createdAt' | 'userNote' | 'outputs'
  >
): Promise<DisputeHistoryEntry[]> {
  const rows = await dbRead
    .selectFrom('ModActivity')
    .select(['id', 'userId', 'activity', 'createdAt', 'details'])
    .where((eb) =>
      eb.or([
        eb.and([eb('entityType', '=', DISPUTE_ENTITY), eb('entityId', '=', dispute.id)]),
        eb.and([
          eb('entityType', '=', 'user'),
          eb('entityId', '=', dispute.userId),
          eb.or([
            eb(sql<string>`details->>'disputeId'`, '=', String(dispute.id)),
            eb.and([
              eb('activity', 'in', [OUTPUT_RERATE_ACTIVITY, WORKFLOW_REFUND_ACTIVITY]),
              eb(sql<string>`details->>'workflowId'`, '=', dispute.workflowId),
            ]),
            eb.and([
              eb('activity', 'in', ['generationDispute:revoke', 'generationDispute:restore']),
              eb('createdAt', '>=', dispute.createdAt),
            ]),
          ]),
        ]),
      ])
    )
    .orderBy('createdAt', 'desc')
    // Two steps in the same millisecond keep the order they were written in.
    .orderBy('id', 'desc')
    .limit(200)
    .execute();
  const names = await usersByIds(rows.map((r) => r.userId).filter((id): id is number => !!id));
  const outputNumber = new Map(dispute.outputs.map((o, i) => [o.id, i + 1] as const));
  const entries: DisputeHistoryEntry[] = [];
  // Oldest first, so an action's re-rates group from its first one; listed newest first below.
  const ascending = [...rows].reverse();
  for (let i = 0; i < ascending.length; i++) {
    const r = ascending[i];
    const by = r.userId ? names.get(r.userId)?.username ?? `#${r.userId}` : null;
    if (r.activity === OUTPUT_RERATE_ACTIVITY) {
      // One action's re-rates: the same moderator, moments apart, each output once. A second change
      // to an output already in the group is another action, and starts its own line.
      const group = [r];
      const blobOf = (row: (typeof rows)[number]) =>
        (row.details as { blobId?: unknown } | null)?.blobId;
      const seen = new Set([blobOf(r)]);
      while (
        ascending[i + 1]?.activity === OUTPUT_RERATE_ACTIVITY &&
        ascending[i + 1].userId === r.userId &&
        ascending[i + 1].createdAt.getTime() - r.createdAt.getTime() <= RERATE_GROUP_MS &&
        !seen.has(blobOf(ascending[i + 1]))
      ) {
        seen.add(blobOf(ascending[i + 1]));
        group.push(ascending[++i]);
      }
      const last = group[group.length - 1];
      entries.push({
        key: String(last.id),
        at: last.createdAt,
        by,
        text: rerateLine(
          group.map((g) => (g.details as Record<string, unknown> | null) ?? {}),
          outputNumber
        ),
        tone: 'default',
      });
      continue;
    }
    const describe = DISPUTE_EVENT_TEXT[r.activity];
    if (!describe) continue;
    entries.push({
      key: String(r.id),
      at: r.createdAt,
      by,
      ...describe((r.details as Record<string, unknown> | null) ?? {}),
    });
  }
  entries.reverse();
  entries.push({
    key: 'filed',
    at: dispute.createdAt,
    by: dispute.username ?? `#${dispute.userId}`,
    text: `Filed the dispute${dispute.userNote ? `: “${dispute.userNote}”` : ''}`,
    tone: 'default',
  });
  return entries;
}
