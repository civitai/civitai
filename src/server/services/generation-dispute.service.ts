import type { Kysely } from 'kysely';
import type { DB } from '@civitai/db-schema/kysely';
import { isProhibitedBlockedReason } from '@civitai/shared/orchestrator-blocked-reason';
import {
  disputableOutputs,
  disputeOutcome,
  GENERATION_DISPUTE_NOTE_MAX,
  generationDisputeRevocation,
  withinDisputeWindow,
  type GenerationDisputeOutput,
  type GenerationDisputeRefund,
  type GenerationDisputeStatus,
} from '@civitai/shared/generation-dispute';
import { resolutionReasonLabel } from '@civitai/shared/resolution-reasons';
import { kyselyRead, kyselyWrite } from '~/server/db/kyselyDb';
import { preventReplicationLag } from '~/server/db/db-lag-helpers';
import { throwOnBlockedUserContent } from '~/server/services/blocklist.service';
import { isWorkflowOwnedBy } from '~/server/services/orchestrator/assert-workflow-owner';
import { formatGenerationResponse2 } from '~/server/services/orchestrator/orchestration-new.service';
import { getWorkflow } from '~/server/services/orchestrator/workflows';
import {
  throwBadRequestError,
  throwConflictError,
  throwNotFoundError,
} from '~/server/utils/errorHandling';
import { colorDomainNames, type ColorDomain } from '~/shared/constants/domain.constants';
import { WorkflowData } from '~/shared/orchestrator/workflow-data';

/**
 * Disputing a blocked generation from the generator (plan: docs/generation-review-plan.md, slice (b)).
 * Moderators rule on the dispute in Mods Studio; this side files it and reports its state to its owner.
 */

const REFUSALS = {
  childSafety: 'This request cannot be disputed.',
  nothingDisputable:
    'Nothing in this request can be disputed: its blocks are not about the rating.',
  windowClosed: 'This request is too old to dispute.',
  revoked: 'Disputes are turned off for your account for now.',
  alreadyDisputed: 'This request has already been disputed.',
} as const;

type DisputeUser = { id: number; isModerator?: boolean } & Parameters<
  typeof formatGenerationResponse2
>[1];

/**
 * Each output of a workflow with the block reason its owner sees: the generator's own derivation
 * (`BlobData`, with the domain being viewed), not the orchestrator's raw code, which lacks
 * `siteRestricted`, `canUpgrade`, `nsfwCapped` and `privateGen`.
 */
async function ownersView(
  workflow: Awaited<ReturnType<typeof getWorkflow>>,
  domain: ColorDomain | undefined,
  user: DisputeUser
) {
  const [normalized] = await formatGenerationResponse2([workflow as never], user);
  const data = new WorkflowData(normalized as never, {
    domain: colorDomainNames.reduce(
      (acc, c) => ({ ...acc, [c]: c === domain }),
      {} as Record<ColorDomain, boolean>
    ),
    holdUnrated: true,
  });
  return data.steps.flatMap((step) =>
    step.output.map((o) => ({
      id: o.id,
      blockedReason: o.blockedReason ?? null,
      nsfwLevel: o.nsfwLevel ?? null,
    }))
  );
}

/** A request as its owner sees it now: when it was made, and each output's block reason. */
export type RequestAsOwnerSees = {
  /** The orchestrator's id for the request. */
  id: string;
  createdAt: string | Date | null | undefined;
  /** Every output's block code as the orchestrator wrote it, before the owner's view rewrites any. */
  rawBlockedReasons: (string | null)[];
  outputs: { id: string; blockedReason: string | null; nsfwLevel: string | null }[];
};

/**
 * Every output's block code as the orchestrator wrote it, whatever the step's output holds it under
 * (`images`, `blobs`, `blob`, `video`, …): the child-safety refusal reads these, so no output kind may
 * escape it.
 */
export function rawBlockedReasonsOf(
  steps: readonly unknown[] | null | undefined
): (string | null)[] {
  return (steps ?? []).flatMap((step) => {
    const output = (step as { output?: unknown } | null)?.output;
    if (!output || typeof output !== 'object') return [];
    return Object.values(output)
      .flatMap((value) => (Array.isArray(value) ? value : [value]))
      .filter((item): item is { blockedReason?: unknown } => !!item && typeof item === 'object')
      .filter((item) => 'blockedReason' in item)
      .map((item) => (typeof item.blockedReason === 'string' ? item.blockedReason : null));
  });
}

/** Read with the owner's own token: it proves the request is theirs. */
export async function readRequestAsOwnerSees({
  token,
  workflowId,
  domain,
  user,
}: {
  token: string;
  workflowId: string;
  domain: ColorDomain | undefined;
  user: DisputeUser;
}): Promise<RequestAsOwnerSees> {
  const workflow = await getWorkflow({ token, path: { workflowId } });
  if (!workflow?.id || workflow.id !== workflowId) throw throwNotFoundError('No such request.');
  return {
    id: workflow.id,
    createdAt: workflow.createdAt,
    rawBlockedReasons: rawBlockedReasonsOf(workflow.steps),
    outputs: await ownersView(workflow, domain, user),
  };
}

export async function fileGenerationDispute(
  {
    user,
    workflowId,
    note,
  }: {
    user: { id: number; isModerator?: boolean };
    workflowId: string;
    note?: string | null;
  },
  {
    readRequest,
    db = kyselyWrite,
  }: { readRequest: () => Promise<RequestAsOwnerSees>; db?: Kysely<DB> }
) {
  // The id names its owner; a foreign one is answered as missing, without asking the orchestrator.
  if (!isWorkflowOwnedBy(workflowId, user.id)) throw throwNotFoundError('No such request.');

  // primary: a revocation just made must hold at once.
  const owner = await db
    .selectFrom('User')
    .select('meta')
    .where('id', '=', user.id)
    .executeTakeFirst();
  if (generationDisputeRevocation(owner?.meta)) throw throwBadRequestError(REFUSALS.revoked);

  const request = await readRequest();
  if (!request.createdAt || !withinDisputeWindow(request.createdAt))
    throw throwBadRequestError(REFUSALS.windowClosed);

  // The orchestrator's own codes too: the owner's view rewrites some, and a child-safety block must
  // never hide behind a rewrite.
  if (request.rawBlockedReasons.some(isProhibitedBlockedReason))
    throw throwBadRequestError(REFUSALS.childSafety);
  const covered = disputableOutputs(request.outputs);
  if (!covered.ok) throw throwBadRequestError(REFUSALS[covered.reason]);
  const outputs: GenerationDisputeOutput[] = covered.outputs.map((o) => ({
    id: o.id,
    blockedReason: o.blockedReason as string,
    nsfwLevel: o.nsfwLevel,
  }));

  // After the request read, so a made-up id cannot use the note check to probe the blocklist.
  const userNote = note?.trim() ? note.trim().slice(0, GENERATION_DISPUTE_NOTE_MAX) : null;
  if (userNote)
    await throwOnBlockedUserContent(userNote, {
      isModerator: user.isModerator,
      surface: 'generationDispute',
      userId: user.id,
    });

  // One dispute per request, ever: the unique index decides a race.
  const row = await db
    .insertInto('GenerationDispute')
    // The orchestrator's own id, not the caller's spelling of it, so the unique index holds.
    .values({ userId: user.id, workflowId: request.id, outputs: JSON.stringify(outputs), userNote })
    .onConflict((oc) => oc.column('workflowId').doNothing())
    .returning(['id'])
    .executeTakeFirst();
  if (!row) throw throwConflictError(REFUSALS.alreadyDisputed);
  await preventReplicationLag('userGenerationDisputes', user.id);
  return { id: row.id, workflowId: request.id, outputCount: outputs.length };
}

/**
 * A request's owner opening the old external review form, with what a dispute of it would have been.
 * The flag stays moderators-only until this demand is measured (plan, "How it ships"): count
 * distinct `workflowId`s per day where `outcome` is `disputable`. Reasons come from the owner's
 * client, so it is a measure, not a record; null for a request that is not the caller's.
 */
export function blockedReviewDemand({
  userId,
  workflowId,
  createdAt,
  blockedReasons,
}: {
  userId: number;
  workflowId: string;
  createdAt: Date | string;
  blockedReasons: string[];
}) {
  if (!isWorkflowOwnedBy(workflowId, userId)) return null;
  return {
    name: 'generation-dispute-demand',
    type: 'info',
    userId,
    workflowId,
    outcome: disputeOutcome(createdAt, blockedReasons),
    blockedReasons: [...new Set(blockedReasons)],
  };
}

export type GenerationDisputeState = {
  workflowId: string;
  status: GenerationDisputeStatus;
  createdAt: Date;
  outputCount: number;
  /** The moderator's reason, as the user is told it. */
  reason: string | null;
  message: string | null;
  refunded: GenerationDisputeRefund | null;
  refundNote: string | null;
};

/** The owner's disputes among `workflowIds`, by workflow id. */
export async function getGenerationDisputeStates(
  { userId, workflowIds }: { userId: number; workflowIds: string[] },
  db: Kysely<DB> = kyselyRead
): Promise<GenerationDisputeState[]> {
  const ids = workflowIds.filter((id) => isWorkflowOwnedBy(id, userId));
  if (!ids.length) return [];
  const rows = await db
    .selectFrom('GenerationDispute')
    .select([
      'workflowId',
      'status',
      'createdAt',
      'outputs',
      'resolvedReason',
      'resolvedMessage',
      'refunded',
      'refundNote',
    ])
    .where('userId', '=', userId)
    .where('workflowId', 'in', ids)
    .execute();
  return rows.map((r) => {
    // Only a final ruling tells the user anything; a claimed overturn still reads as pending.
    const final = r.status === 'Upheld' || r.status === 'Overturned' || r.status === 'Expired';
    return {
      workflowId: r.workflowId,
      status: (r.status === 'Resolving' ? 'Pending' : r.status) as GenerationDisputeStatus,
      createdAt: r.createdAt,
      outputCount: Array.isArray(r.outputs) ? r.outputs.length : 0,
      reason: final && r.resolvedReason ? resolutionReasonLabel(r.resolvedReason) : null,
      message: final ? r.resolvedMessage : null,
      refunded: final ? (r.refunded as GenerationDisputeRefund | null) ?? null : null,
      refundNote: final ? r.refundNote : null,
    };
  });
}

/** Whether the user's disputes are turned off now, and until when. */
export async function getGenerationDisputeRevocation(
  userId: number,
  db: Kysely<DB> = kyselyRead
): Promise<{ revokedUntil: string } | null> {
  const row = await db
    .selectFrom('User')
    .select('meta')
    .where('id', '=', userId)
    .executeTakeFirst();
  const revocation = generationDisputeRevocation(row?.meta);
  return revocation ? { revokedUntil: revocation.revokedUntil } : null;
}
