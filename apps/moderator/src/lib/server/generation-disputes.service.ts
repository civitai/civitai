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
import { WORKFLOW_REFUND } from '$lib/workflow-refund';
import { GENERATION_DISPUTE_PAGE_SIZE } from '$lib/generation-dispute';
import { logToAxiom } from './axiom';
import { checkOutputWrites } from './blob-action-requests';
import { confirmsClear, getBlobViews, isCsamReview, originalsToAsk } from './manager-blobs';
import { rerateBlob } from './blob-actions';
import { mapBounded } from './bounded';
import { dbRead, dbWrite } from './db';
import { recordOutputRerate } from './generation-output-history';
import { escapeLike } from './like';
import { recordModActivity } from './mod-activity';
import { asModerator, orchestratorSignInFailure } from './moderator-orchestrator';
import { getNotifications } from './notifications';
import { getUserWorkflowWithLegs, hasBlobId } from './user-workflows.service';
import { usersByIds } from './users.service';
import { getRefundState, refundWorkflow } from './workflow-refund';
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
  outcome: GenerationDisputeStatus
): Promise<string | undefined> {
  try {
    await notify(dispute, type, details);
    return undefined;
  } catch {
    void logToAxiom({
      name: 'generation-dispute-notify-failed',
      type: 'warning',
      payload: { disputeId: dispute.id, outcome },
    });
    return "The user could not be told; they'll see the ruling in the generator.";
  }
}

/**
 * Overturn: re-rate each disputed output to the level the moderator picked, refund the whole request,
 * close it, and tell the user. The row is claimed first (Pending → Resolving, the moderator recorded),
 * so a concurrent Uphold cannot win it; every step up to the close is retry-safe, so a failure there is
 * resumed by running it again. The notice comes after the close and is best-effort: a failed one is
 * logged and reported to the moderator, and the user sees the ruling in the generator.
 */
export async function overturnGenerationDispute(input: {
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
}): Promise<RulingResult> {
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

  let legs;
  try {
    legs = (
      await getUserWorkflowWithLegs(
        dispute.userId,
        dispute.workflowId,
        asModerator(input.moderatorId)
      )
    )?.legs;
  } catch (e) {
    const signIn = orchestratorSignInFailure(e);
    if (signIn) return { ok: false, ...signIn };
    console.error('[generation-disputes] charge read failed', e);
    return refuse(502, 'Could not reach the orchestrator.');
  }
  if (legs === undefined)
    return refuse(409, 'The orchestrator no longer has this request: close it as expired.');
  // A read that carried no charges says nothing about the refund: never close on it.
  if (legs === null)
    return refuse(502, "The orchestrator's answer carried no charges; run Overturn again.");
  const charged = legs.filter((l) => l.type === 'debit').reduce((t, l) => t + l.amount, 0);
  if (
    GENERATION_DISPUTE_REFUND_CAP_BUZZ !== null &&
    charged > GENERATION_DISPUTE_REFUND_CAP_BUZZ &&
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
    .set({ status: 'Resolving', resolvingById: input.moderatorId, resolvingAt: claimedAt })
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

  // Refund the whole request. One it will not refund (nothing charged, fund-paid, partly credited by
  // the orchestrator) overturns without a refund, and says why; a Buzz failure stays to be resumed.
  const reason = resolutionReasonLabel(input.reason) ?? input.reason;
  const refund = await refundWorkflow({
    moderatorId: input.moderatorId,
    ownerId: dispute.userId,
    workflowId: dispute.workflowId,
    reason: `Dispute #${dispute.id} overturned: ${reason}`,
    legs,
    via: 'dispute',
  });
  let refundNote: string | null = null;
  if (!refund.ok) {
    if (refund.status !== 409)
      return refuse(refund.status, `${refund.error} Run Overturn again to resume.`);
    refundNote = refund.error;
  }
  // What the request has got back, as the ledger shows it now, never this call's part alone.
  const state = await getRefundState(legs);
  // Never tell the user "no refund" because the ledger could not be read back.
  if (state.kind === 'unknown') return refuse(502, `${state.error} Run Overturn again to resume.`);
  const refunded: GenerationDisputeRefund =
    state.kind === 'ready'
      ? Object.fromEntries(
          state.accounts.filter((a) => a.refunded > 0).map((a) => [a.accountType, a.refunded])
        )
      : {};

  // What the user will get, by the one rating rule: an output re-rated above what the request allows
  // (green-paid ones never allow mature results) stays hidden.
  const staysHidden = blobIds
    .map((id) => input.levels[id])
    .filter((level) =>
      withheldByRating({
        nsfwLevel: level,
        nsfwCap: checked.workflow.nsfwCap,
        allowMatureContent: checked.workflow.allowMatureContent,
      })
    );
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
    'Overturned'
  );
  return { ok: true, status: 'Overturned', warning };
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
  const warning = await notifyBestEffort(
    dispute,
    'generation-dispute-upheld',
    {
      reasonLabel: resolutionReasonLabel(input.reason) ?? input.reason,
      message: [input.message, earlier].filter(Boolean).join(' ') || undefined,
    },
    'Upheld'
  );
  await recordModActivity({
    userId: input.moderatorId,
    entityType: 'user',
    entityId: dispute.userId,
    activity: 'generationDispute:uphold',
    details: { disputeId: dispute.id, workflowId: dispute.workflowId, reason: input.reason },
  });
  return { ok: true, status: 'Upheld', warning };
}

/**
 * Put a claimed overturn back to Pending (it then shows what the attempt already did): its claimer at
 * any time, anyone else once the claim is older than an overturn can run, so a running one is never
 * pulled from under it.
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
    .set({ status: 'Expired', resolvedById: input.moderatorId, resolvedAt: new Date() })
    .where('id', '=', dispute.id)
    .where('status', 'in', ['Pending', 'Resolving'])
    .returning('id')
    .executeTakeFirst();
  if (!closed) return refuse(409, `This dispute was already ${dispute.status.toLowerCase()}.`);
  const warning = await notifyBestEffort(dispute, 'generation-dispute-expired', {}, 'Expired');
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
