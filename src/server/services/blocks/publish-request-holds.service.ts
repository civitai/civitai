import { randomUUID } from 'crypto';
import { Prisma } from '@prisma/client';
import { constants } from '~/server/common/constants';
import { trackModActivity } from '~/server/services/moderator.service';
import {
  BOOT_CHECK_DETAIL_REFUSAL,
  BOOT_CHECK_HOLD_LABEL,
  bootCheckOverrideMissing,
  reviewBootCheckSummary,
} from '~/shared/utils/review-boot-check';
import { SHARED_HTML_SINK_HOLD_LABEL } from '~/server/services/blocks/shared-html-sink-check';
import {
  agentReportImpersonationSql,
  agentReportSectionsOkSql,
  agentReportSeveritiesSql,
} from '~/server/services/blocks/agent-report-sql';
import {
  HOLD_LABEL_MAX,
  HOLD_REASON_MAX,
  HOLD_REASON_MIN,
  MAX_OPEN_HOLDS_PER_APP,
  APPROVE_CLAIM_TTL_MINUTES,
  type PublishRequestHoldKind,
} from '~/shared/constants/publish-request-holds.constants';
import {
  AGENT_REVIEW_OVERRIDE_COLUMN_MISSING_REFUSAL,
  agentReviewApproveGate,
  agentReviewOverrideRefusal,
  agentReviewOverrideReasonValid,
  agentReviewRunningRefusal,
  type AgentReviewImpersonationState,
} from '~/shared/utils/agent-review-approve-gate';
import {
  NO_LONGER_PENDING_REFUSAL,
  REPLACED_BY_KEY,
  ReplaceDuringApproveError,
  type ReplacedBy,
} from '~/shared/utils/publish-request-replaced';

type RawClient = Pick<Prisma.TransactionClient, '$queryRaw' | '$executeRaw'>;

/** Advisory-lock class for review holds ('ARVH'), so its keys never meet another lock's. */
const HOLD_LOCK_CLASS = 0x41525648;

export type { PublishRequestHoldKind };

export type PublishRequestHold = {
  id: number;
  slug: string;
  publishRequestId: string;
  requestKind: PublishRequestHoldKind;
  placedByUserId: number;
  placedByUsername: string | null;
  placedByLabel: string;
  reason: string;
  createdAt: Date;
  clearedAt: Date | null;
  clearedByUserId: number | null;
  clearedKind: 'cleared' | 'overridden' | null;
  clearedReason: string | null;
};

/** Thrown when an approve meets an open hold it may not pass. Its message is moderator-facing. */
export class PublishRequestHeldError extends Error {
  constructor(message: string, readonly holds: PublishRequestHold[]) {
    super(message);
    this.name = 'PublishRequestHeldError';
  }
}

export class PublishRequestHoldInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PublishRequestHoldInputError';
  }
}

const REQUEST_TABLE: Record<PublishRequestHoldKind, Prisma.Sql> = {
  onsite: Prisma.raw('app_block_publish_requests'),
  listing: Prisma.raw('app_listing_publish_requests'),
};

const HOLD_COLUMNS = Prisma.sql`
  h.id, h.slug, h.publish_request_id AS "publishRequestId", h.request_kind AS "requestKind",
  h.placed_by_user_id AS "placedByUserId", u.username AS "placedByUsername",
  h.placed_by_label AS "placedByLabel", h.reason, h.created_at AS "createdAt",
  h.cleared_at AS "clearedAt", h.cleared_by_user_id AS "clearedByUserId",
  h.cleared_kind AS "clearedKind", h.cleared_reason AS "clearedReason"`;

function assertReason(reason: string | null | undefined, what: string): string {
  const trimmed = (reason ?? '').trim();
  if (trimmed.length < HOLD_REASON_MIN || trimmed.length > HOLD_REASON_MAX)
    throw new PublishRequestHoldInputError(
      `${what} must be ${HOLD_REASON_MIN}–${HOLD_REASON_MAX} characters`
    );
  return trimmed;
}

/**
 * Serialises hold writes against an approve's final check for the same app. Held until the
 * enclosing transaction ends, so every caller must run inside one.
 */
async function lockApp(tx: RawClient, slug: string) {
  await tx.$executeRaw`SET LOCAL lock_timeout = '5s'`;
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(${HOLD_LOCK_CLASS}::int, hashtext(${slug}))::text`;
  // The timeout is for this wait only: the caller's later row writes keep their usual wait.
  await tx.$executeRaw`SET LOCAL lock_timeout TO DEFAULT`;
}

export async function getOpenHoldsBySlug(
  db: RawClient,
  slugs: string[]
): Promise<PublishRequestHold[]> {
  if (!slugs.length) return [];
  return db.$queryRaw<PublishRequestHold[]>`
    SELECT ${HOLD_COLUMNS}
    FROM app_publish_request_holds h LEFT JOIN "User" u ON u.id = h.placed_by_user_id
    WHERE h.slug = ANY(${slugs}::text[]) AND h.cleared_at IS NULL
    ORDER BY h.created_at`;
}

/** Whether a hold on this app ever landed after an approve's side effects and re-suspended it. */
export async function hadLateHold(db: RawClient, slug: string): Promise<boolean> {
  const [row] = await db.$queryRaw<{ late: boolean }[]>`
    SELECT EXISTS (
      SELECT 1
      FROM app_publish_request_holds h
      JOIN "ModActivity" m ON m."entityType" = 'publishRequestHold' AND m."entityId" = h.id
      WHERE h.slug = ${slug} AND m.activity = 'publishRequestHoldLateResuspend'
    ) AS late`;
  return row?.late === true;
}

export async function listHoldsBySlug(
  db: RawClient,
  slugs: string[],
  opts: { includeCleared?: boolean } = {}
): Promise<PublishRequestHold[]> {
  if (!opts.includeCleared) return getOpenHoldsBySlug(db, slugs);
  if (!slugs.length) return [];
  return db.$queryRaw<PublishRequestHold[]>`
    SELECT ${HOLD_COLUMNS}
    FROM app_publish_request_holds h LEFT JOIN "User" u ON u.id = h.placed_by_user_id
    WHERE h.slug = ANY(${slugs}::text[])
    ORDER BY h.created_at DESC
    LIMIT 500`;
}

/**
 * Open-hold counts per slug for the review queue, or `null` when they cannot be read: the queue
 * then shows the hold state as unknown and keeps those apps out of the fast lane, never as clean.
 */
export async function getOpenHoldCountsBySlug(
  db: RawClient,
  slugs: string[]
): Promise<Map<string, number> | null> {
  const counts = new Map<string, number>();
  if (!slugs.length) return counts;
  try {
    const rows = await db.$queryRaw<{ slug: string; n: number }[]>`
      SELECT slug, count(*)::int AS n FROM app_publish_request_holds
      WHERE slug = ANY(${slugs}::text[]) AND cleared_at IS NULL
      GROUP BY slug`;
    for (const r of rows) counts.set(r.slug, r.n);
    return counts;
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('[publish-request-holds] open-hold count read failed', err);
    return null;
  }
}

async function liveClaimExists(tx: RawClient, slug: string): Promise<boolean> {
  const rows = await tx.$queryRaw<{ n: number }[]>`
    SELECT 1 AS n FROM app_publish_request_approve_claims
    WHERE slug = ${slug}
      AND claimed_at > now() - make_interval(mins => ${Prisma.raw(
        String(APPROVE_CLAIM_TTL_MINUTES)
      )})`;
  return rows.length > 0;
}

/** Run inside a transaction: the app lock it takes is what orders it against an approve. */
export async function placeHold(
  tx: RawClient,
  input: {
    publishRequestId: string;
    kind: PublishRequestHoldKind;
    actorUserId: number;
    reason: string;
    label: string;
  }
): Promise<PublishRequestHold> {
  const reason = assertReason(input.reason, 'A hold reason');
  const label = input.label.trim();
  if (!label || label.length > HOLD_LABEL_MAX)
    throw new PublishRequestHoldInputError(`A hold label must be 1–${HOLD_LABEL_MAX} characters`);

  const [request] = await tx.$queryRaw<{ slug: string; status: string }[]>`
    SELECT slug, status FROM ${REQUEST_TABLE[input.kind]} WHERE id = ${input.publishRequestId}`;
  if (!request) throw new PublishRequestHoldInputError('Publish request not found');

  await lockApp(tx, request.slug);
  const [current] = await tx.$queryRaw<{ status: string }[]>`
    SELECT status FROM ${REQUEST_TABLE[input.kind]} WHERE id = ${input.publishRequestId}`;
  if (current?.status === 'approved')
    throw new PublishRequestHoldInputError('This request is already approved');
  const claim = await liveClaimExists(tx, request.slug);
  if (claim)
    throw new PublishRequestHoldInputError(
      'A moderator is approving this app right now; the hold would not stop it. Check the request once the approve finishes.'
    );

  const [{ n }] = await tx.$queryRaw<{ n: number }[]>`
    SELECT count(*)::int AS n FROM app_publish_request_holds
    WHERE slug = ${request.slug} AND cleared_at IS NULL`;
  if (n >= MAX_OPEN_HOLDS_PER_APP)
    throw new PublishRequestHoldInputError(
      `This app already has ${MAX_OPEN_HOLDS_PER_APP} open holds`
    );

  const [{ id }] = await tx.$queryRaw<{ id: number }[]>`
    INSERT INTO app_publish_request_holds
      (slug, publish_request_id, request_kind, placed_by_user_id, placed_by_label, reason)
    VALUES (${request.slug}, ${input.publishRequestId}, ${input.kind}, ${input.actorUserId},
            ${label}, ${reason})
    RETURNING id`;
  const [hold] = await tx.$queryRaw<PublishRequestHold[]>`
    SELECT ${HOLD_COLUMNS}
    FROM app_publish_request_holds h LEFT JOIN "User" u ON u.id = h.placed_by_user_id
    WHERE h.id = ${id}`;
  return hold;
}

export async function clearHold(
  tx: RawClient,
  input: { holdId: number; actorUserId: number; reason: string }
): Promise<void> {
  const reason = assertReason(input.reason, 'A clear reason');
  const cleared = await tx.$executeRaw`
    UPDATE app_publish_request_holds
    SET cleared_at = now(), cleared_by_user_id = ${input.actorUserId},
        cleared_kind = 'cleared', cleared_reason = ${reason}
    WHERE id = ${input.holdId} AND cleared_at IS NULL`;
  if (cleared === 0) throw new PublishRequestHoldInputError('Hold not found or already cleared');
}

/**
 * The review BOOT CHECK's hold: an ordinary review hold placed by the system user under
 * `BOOT_CHECK_HOLD_LABEL`, so approve refuses it like any other and a moderator can override it
 * with a reason. Only these columns identify it; no other hold is ever matched by them. An enforced
 * failure no longer places one (the build gate takes the failure, `syncBootCheckHold`); a pass
 * still clears one placed before that.
 */
const systemHoldMatch = (label: string) => Prisma.sql`
  placed_by_label = ${label} AND placed_by_user_id = ${constants.system.user.id}`;
const BOOT_CHECK_HOLD_MATCH = systemHoldMatch(BOOT_CHECK_HOLD_LABEL);

/**
 * Clear the open boot-check holds of the app this on-site request belongs to, and no other hold.
 * App-scoped like the hold itself: only one request per app is pending at a time, so the only
 * other request such a hold can belong to is a withdrawn or rejected earlier build, whose hold
 * would otherwise block the fixed one that just passed. Run inside a transaction.
 */
export async function clearBootCheckHolds(
  tx: RawClient,
  input: { publishRequestId: string; reason: string }
): Promise<number> {
  const reason = assertReason(input.reason, 'A clear reason');
  const [request] = await tx.$queryRaw<{ slug: string }[]>`
    SELECT slug FROM app_block_publish_requests WHERE id = ${input.publishRequestId}`;
  if (!request) return 0;
  await lockApp(tx, request.slug);
  return tx.$executeRaw`
    UPDATE app_publish_request_holds
    SET cleared_at = now(), cleared_by_user_id = ${constants.system.user.id},
        cleared_kind = 'cleared', cleared_reason = ${reason}
    WHERE slug = ${request.slug} AND cleared_at IS NULL AND ${BOOT_CHECK_HOLD_MATCH}`;
}

/**
 * The SHARED-CONTENT HTML SINK CHECK's hold (`shared-html-sink-check.ts`): an ordinary review hold
 * placed by the system user under `SHARED_HTML_SINK_HOLD_LABEL`, so approve refuses it like any
 * other and a moderator overrides it with a reason. Only these columns identify it.
 */
const SHARED_HTML_SINK_HOLD_MATCH = systemHoldMatch(SHARED_HTML_SINK_HOLD_LABEL);

/**
 * Place the sink-check hold on this on-site request, unless the request already has one that is
 * OPEN, or that a MODERATOR cleared or overrode: that is the decision on this request's bytes, and
 * is not undone by the check running again at approve. A hold the system cleared (another
 * request's check) decides nothing, so the hold is placed again. Run inside a transaction.
 */
export async function placeSharedHtmlSinkHold(
  tx: RawClient,
  input: { publishRequestId: string; reason: string }
): Promise<'placed' | 'exists'> {
  const [request] = await tx.$queryRaw<{ slug: string }[]>`
    SELECT slug FROM app_block_publish_requests WHERE id = ${input.publishRequestId}`;
  if (!request) throw new PublishRequestHoldInputError('Publish request not found');
  // Taken before the existence check, so a submit and an approve racing place one hold.
  await lockApp(tx, request.slug);
  const existing = await tx.$queryRaw<{ id: number }[]>`
    SELECT id FROM app_publish_request_holds
    WHERE publish_request_id = ${input.publishRequestId} AND request_kind = 'onsite'
      AND ${SHARED_HTML_SINK_HOLD_MATCH}
      AND (cleared_at IS NULL OR cleared_by_user_id IS DISTINCT FROM ${constants.system.user.id})`;
  if (existing.length > 0) return 'exists';
  await placeHold(tx, {
    publishRequestId: input.publishRequestId,
    kind: 'onsite',
    actorUserId: constants.system.user.id,
    reason: input.reason,
    label: SHARED_HTML_SINK_HOLD_LABEL,
  });
  return 'placed';
}

/**
 * Clear the open sink-check holds of the app's OTHER requests (an earlier, withdrawn or rejected
 * version's), never this request's and never another kind of hold: the check of this request's
 * own bytes decides whether it is held. Returns `null`, clearing nothing, when this request is no
 * longer PENDING: a superseded request's late check must neither clear the newer request's hold
 * nor place one of its own (the caller then stops). Run inside a transaction.
 */
export async function clearOtherSharedHtmlSinkHolds(
  tx: RawClient,
  input: { publishRequestId: string; reason: string }
): Promise<number | null> {
  const reason = assertReason(input.reason, 'A clear reason');
  const [request] = await tx.$queryRaw<{ slug: string }[]>`
    SELECT slug FROM app_block_publish_requests WHERE id = ${input.publishRequestId}`;
  if (!request) return null;
  await lockApp(tx, request.slug);
  // Read under the app lock, which a submit's or push's check for the same app also takes.
  const [current] = await tx.$queryRaw<{ status: string }[]>`
    SELECT status FROM app_block_publish_requests WHERE id = ${input.publishRequestId}`;
  if (current?.status !== 'pending') return null;
  return tx.$executeRaw`
    UPDATE app_publish_request_holds
    SET cleared_at = now(), cleared_by_user_id = ${constants.system.user.id},
        cleared_kind = 'cleared', cleared_reason = ${reason}
    WHERE slug = ${request.slug} AND cleared_at IS NULL AND ${SHARED_HTML_SINK_HOLD_MATCH}
      AND publish_request_id <> ${input.publishRequestId}`;
}

function describeHolds(holds: PublishRequestHold[]) {
  return holds
    .map(
      (h) => `${h.placedByLabel} (${h.placedByUsername ?? `user ${h.placedByUserId}`}): ${h.reason}`
    )
    .join('; ');
}

function heldError(holds: PublishRequestHold[], suffix: string) {
  return new PublishRequestHeldError(
    `This app has ${holds.length} open review hold${holds.length === 1 ? '' : 's'}: ` +
      `${describeHolds(holds)}. ${suffix}`,
    holds
  );
}

/**
 * An approve may pass only the holds the moderator was shown (`shownHoldIds`, sent by the review
 * page) and only with an override reason. A hold placed after the page loaded refuses.
 */
function assertHoldsOverridable(
  holds: PublishRequestHold[],
  input: { overrideReason?: string | null; shownHoldIds?: number[] | null }
): string | null {
  if (!holds.length) return null;
  const shown = new Set(input.shownHoldIds ?? []);
  const unseen = holds.filter((h) => !shown.has(h.id));
  const clearOrOverride = 'Clear them, or approve with an override reason.';
  if (unseen.length)
    throw heldError(
      unseen,
      input.overrideReason
        ? 'It was placed after this review was loaded; reload and review it.'
        : clearOrOverride
    );
  if (!input.overrideReason) throw heldError(holds, clearOrOverride);
  return assertReason(input.overrideReason, 'An override reason');
}

type ApproveHoldInput = {
  slug: string;
  overrideReason?: string | null;
  shownHoldIds?: number[] | null;
};

/** The approve paths' first check, before any side effect. */
export async function checkHoldsBeforeApprove(db: RawClient, input: ApproveHoldInput) {
  let holds: PublishRequestHold[];
  try {
    holds = await getOpenHoldsBySlug(db, [input.slug]);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('[publish-request-holds] hold read failed; refusing approve', err);
    throw new PublishRequestHeldError(
      "Could not read this app's review holds, so approve is refused. Try again, or ask an engineer to check the review-holds tables.",
      []
    );
  }
  assertHoldsOverridable(holds, input);
}

/**
 * The on-site approve's hold check: the app's review holds ({@link checkHoldsBeforeApprove}),
 * then the review boot check recorded on the request's CURRENT preview detail. An enforced failure
 * there refuses unless an override reason is given, the same reason that passes the holds, so it
 * is never a hard block. A failure recorded now is `preview-build-failed`, which the build gate
 * refuses before this runs; this covers a `preview-failed` row an enforced failure left before the
 * gate took the failure over. Read on whatever client the caller passes (the approve passes the
 * primary). Returns whether the recorded failure was overridden.
 */
export async function checkReviewGatesBeforeApprove(
  db: RawClient,
  input: ApproveHoldInput & { publishRequestId: string }
): Promise<{ bootCheckOverridden: boolean }> {
  await checkHoldsBeforeApprove(db, input);
  const [row] = await db.$queryRaw<{ deployState: string | null; deployDetail: string | null }[]>`
    SELECT deploy_state AS "deployState", deploy_detail AS "deployDetail"
    FROM app_block_publish_requests WHERE id = ${input.publishRequestId}`;
  let detail: unknown = null;
  try {
    detail = row?.deployDetail ? JSON.parse(row.deployDetail) : null;
  } catch {
    detail = null;
  }
  const summary = reviewBootCheckSummary(row?.deployState, detail);
  if (bootCheckOverrideMissing(summary, input.overrideReason))
    throw new PublishRequestHeldError(BOOT_CHECK_DETAIL_REFUSAL, []);
  return { bootCheckOverridden: summary?.mode === 'enforce' && summary.result === 'failed' };
}

/**
 * The on-site approve's agent-review gate ({@link agentReviewApproveGate}). An override is refused
 * while the manual-apply column that records it is absent, so a reason is never dropped.
 */
export async function checkAgentReviewBeforeApprove(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  input: { publishRequestId: string; overrideReason?: string | null }
): Promise<{ overrideReason: string | null }> {
  const [newest] = await db.$queryRaw<
    {
      status: string;
      sectionsOk: boolean | null;
      severities: (string | null)[] | null;
      impersonation: AgentReviewImpersonationState | null;
    }[]
  >`
    SELECT r.status, ${agentReportSectionsOkSql} AS "sectionsOk",
           ${agentReportSeveritiesSql} AS "severities",
           ${agentReportImpersonationSql} AS "impersonation"
    FROM app_review_agent_reports r
    WHERE r.publish_request_id = ${input.publishRequestId}
    ORDER BY r.started_at DESC, r.id DESC
    LIMIT 1`;
  const gate = agentReviewApproveGate(newest);
  if (gate === 'clear') return { overrideReason: null };
  if (gate === 'running') throw new PublishRequestHeldError(agentReviewRunningRefusal(newest), []);
  if (!agentReviewOverrideReasonValid(input.overrideReason))
    throw new PublishRequestHeldError(agentReviewOverrideRefusal(newest), []);
  const [column] = await db.$queryRaw<{ present: boolean }[]>`
    SELECT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_name = 'app_block_publish_requests'
        AND column_name = 'agent_review_override_reason'
    ) AS present`;
  if (!column?.present)
    throw new PublishRequestHeldError(AGENT_REVIEW_OVERRIDE_COLUMN_MISSING_REFUSAL, []);
  return { overrideReason: (input.overrideReason ?? '').trim() };
}

/**
 * For an approve whose writes span outside I/O (on-site): re-checks the holds under the app lock
 * and records that an approve is running, so {@link placeHold} refuses until
 * {@link releaseApproveClaim}. A claim older than {@link APPROVE_CLAIM_TTL_MINUTES} is ignored, so
 * a crashed approve does not block holds for long.
 */
export async function claimApprove(
  tx: RawClient,
  input: ApproveHoldInput & {
    publishRequestId: string;
    actorUserId: number;
    /** Set when the agent-review lane is on for the reviewer: the gate is read again here. */
    agentReview?: { overrideReason?: string | null };
  }
): Promise<ApproveClaim & { agentReviewOverrideReason: string | null }> {
  await lockApp(tx, input.slug);
  // Read under the lock a resubmit's replace takes ({@link replaceOwnPendingRequest}): a version
  // replaced, withdrawn or decided since the approve read it is never approved. (A row that is gone
  // altogether is refused by the approve's final compare-and-set, `finaliseOnsiteApprove`.)
  const [request] = await tx.$queryRaw<{ status: string }[]>`
    SELECT status FROM app_block_publish_requests WHERE id = ${input.publishRequestId}`;
  if (request && request.status !== 'pending')
    throw new PublishRequestHeldError(NO_LONGER_PENDING_REFUSAL, []);
  assertHoldsOverridable(await getOpenHoldsBySlug(tx, [input.slug]), input);
  // An agent review starts under this lock and refuses while a claim is live, so a run this read
  // does not see cannot start until the approve ends.
  const agentReviewOverrideReason = input.agentReview
    ? (
        await checkAgentReviewBeforeApprove(tx, {
          publishRequestId: input.publishRequestId,
          overrideReason: input.agentReview.overrideReason,
        })
      ).overrideReason
    : null;
  if (await liveClaimExists(tx, input.slug))
    throw new PublishRequestHeldError(
      'Another approve of this app is already running. Wait for it to finish, then reload.',
      []
    );
  const token = randomUUID();
  await tx.$executeRaw`
    INSERT INTO app_publish_request_approve_claims
      (slug, publish_request_id, claimed_by_user_id, claimed_at, claim_token)
    VALUES (${input.slug}, ${input.publishRequestId}, ${input.actorUserId}, now(), ${token})
    ON CONFLICT (slug) DO UPDATE SET publish_request_id = EXCLUDED.publish_request_id,
      claimed_by_user_id = EXCLUDED.claimed_by_user_id, claimed_at = now(),
      claim_token = EXCLUDED.claim_token`;
  return { slug: input.slug, token, agentReviewOverrideReason };
}

export type ApproveClaim = { slug: string; token: string };

/**
 * Whether a moderator's approve of this app is running (a live {@link claimApprove}), read under
 * the app lock, which is then held until the caller's transaction ends. The author's own moves on
 * a pending version (a replace, a withdraw) refuse while it is: the approve has written outside
 * its transaction, and its final compare-and-set would otherwise leave that half-applied. Run
 * inside a transaction.
 */
export async function lockAppAndReadApproveRunning(tx: RawClient, slug: string): Promise<boolean> {
  await lockApp(tx, slug);
  return liveClaimExists(tx, slug);
}

/**
 * Retire the submitter's own PENDING version because they are sending a newer one (`submitVersion`,
 * after every check the new one must pass). Run inside a transaction: the app lock it takes orders
 * it against an approve's {@link claimApprove}, so either the approve is running (a live claim, and
 * this refuses with {@link ReplaceDuringApproveError}) or the approve's claim, coming after, finds
 * the version no longer pending and refuses.
 *
 * The write is compare-and-set on the row still `pending` AND still the submitter's, so a version a
 * moderator approved or rejected a moment earlier is never replaced, and another user's never is.
 * The row goes to `withdrawn`; {@link markReplacedBy} names its replacement once that exists.
 *
 * Returns `true` when it replaced the version, `false` when the version left `pending` meanwhile
 * (nothing to replace; the submit goes in). Throws when it is still pending and not the submitter's.
 */
export async function replaceOwnPendingRequest(
  tx: RawClient,
  input: { slug: string; publishRequestId: string; submittedByUserId: number }
): Promise<boolean> {
  if (await lockAppAndReadApproveRunning(tx, input.slug))
    throw new ReplaceDuringApproveError(input.slug);
  const replaced = await tx.$executeRaw`
    UPDATE app_block_publish_requests SET status = 'withdrawn', updated_at = now()
    WHERE id = ${input.publishRequestId} AND slug = ${input.slug} AND status = 'pending'
      AND submitted_by_user_id = ${input.submittedByUserId}`;
  if (replaced === 1) return true;
  const [now] = await tx.$queryRaw<{ status: string }[]>`
    SELECT status FROM app_block_publish_requests WHERE id = ${input.publishRequestId}`;
  if (now?.status === 'pending')
    throw new Error(
      `slug ${input.slug} already has a pending submission from another user; wait for it to be reviewed before submitting a different bundle`
    );
  return false;
}

/**
 * Mark a version {@link replaceOwnPendingRequest} retired with the submission that replaced it
 * ({@link REPLACED_BY_KEY} on its `file_summary`), once that submission exists, so the marker never
 * names one that failed. Only a row still `withdrawn`; returns whether it was marked.
 */
export async function markReplacedBy(
  db: RawClient,
  input: { publishRequestId: string; replacedBy: ReplacedBy }
): Promise<boolean> {
  const marker = JSON.stringify(input.replacedBy);
  const marked = await db.$executeRaw`
    UPDATE app_block_publish_requests
    SET file_summary = file_summary || jsonb_build_object(${REPLACED_BY_KEY}::text, ${marker}::jsonb)
    WHERE id = ${input.publishRequestId} AND status = 'withdrawn'`;
  return marked === 1;
}

/** Releases only the claim this approve took, never one a concurrent approve holds. */
export async function releaseApproveClaim(db: RawClient, claim: ApproveClaim) {
  await db.$executeRaw`
    DELETE FROM app_publish_request_approve_claims
    WHERE slug = ${claim.slug} AND claim_token = ${claim.token}`;
}

/**
 * The approve paths' final check, inside the transaction that flips the request to approved:
 * refuses as {@link checkHoldsBeforeApprove} does, else marks the holds overridden and records a
 * ModActivity row for each.
 *
 * `afterSideEffects`: the approve has already committed code past its {@link claimApprove}, so a
 * refusal could not undo it. A hold the moderator was not shown (placed after the claim expired)
 * is then returned in `late`, left open, and recorded as a `publishRequestHoldLateResuspend`
 * ModActivity row; the caller re-suspends the block in the same transaction.
 */
export async function resolveHoldsAtApprove(
  tx: RawClient,
  input: ApproveHoldInput & { actorUserId: number; afterSideEffects?: boolean }
): Promise<{ overridden: number[]; late: number[] }> {
  await lockApp(tx, input.slug);
  let holds = await getOpenHoldsBySlug(tx, [input.slug]);
  let late: number[] = [];
  if (input.afterSideEffects) {
    const shown = new Set(input.shownHoldIds ?? []);
    late = holds.filter((h) => !shown.has(h.id)).map((h) => h.id);
    holds = holds.filter((h) => shown.has(h.id));
    if (late.length)
      await trackModActivity(
        input.actorUserId,
        {
          entityType: 'publishRequestHold',
          activity: 'publishRequestHoldLateResuspend',
          entityId: late,
        },
        tx
      );
  }
  const reason = assertHoldsOverridable(holds, input);
  if (!reason) return { overridden: [], late };
  const ids = holds.map((h) => h.id);
  await tx.$executeRaw`
    UPDATE app_publish_request_holds
    SET cleared_at = now(), cleared_by_user_id = ${input.actorUserId},
        cleared_kind = 'overridden', cleared_reason = ${reason}
    WHERE id = ANY(${ids}::int[]) AND cleared_at IS NULL`;
  await trackModActivity(
    input.actorUserId,
    { entityType: 'publishRequestHold', activity: 'publishRequestHoldOverride', entityId: ids },
    tx
  );
  return { overridden: ids, late };
}
