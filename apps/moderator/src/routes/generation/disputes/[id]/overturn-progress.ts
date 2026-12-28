import type { GenerationDisputeOutput } from '@civitai/shared/generation-dispute';
import type { BlobView } from '$lib/server/manager-blobs';
import type { RefundState } from '$lib/workflow-refund';

export type StepState = 'done' | 'todo' | 'unknown' | 'skipped';
export type OverturnProgress = {
  rerated: StepState;
  refund: { state: StepState; note: string | null };
  closed: StepState;
};

/**
 * How far a claimed overturn got, from what can be read now: each disputed output's blob record (rated by
 * the claimer, at the level the claim saved when it saved one), the ledger's refund state, and the row.
 */
export function overturnProgress(o: {
  outputs: readonly GenerationDisputeOutput[];
  claimerId: number | null;
  originals: Record<string, BlobView> | null;
  refund: RefundState | null;
  /** The claim's refund choice: a share or a set amount is done once this dispute's key paid every part. */
  refundChoice?: 'whole' | 'share' | 'custom' | 'none';
  disputeId?: number;
}): OverturnProgress {
  let rerated: StepState;
  if (!o.originals || !o.claimerId) rerated = 'unknown';
  else {
    const views = o.outputs.map((out) => [out, o.originals?.[out.id]] as const);
    if (views.some(([, v]) => !v || (v.status !== 'original' && v.status !== 'withheld')))
      rerated = 'unknown';
    else
      rerated = views.every(([out, v]) =>
        // At the level the claim saved, whoever rated it (a level already there is not re-rated);
        // a claim that saved no level counts the claimer's own re-rate.
        out.overturnLevel
          ? v?.nsfwLevel?.toLowerCase() === out.overturnLevel.toLowerCase()
          : v?.ratedBy?.id === `civitai-${o.claimerId}`
      )
        ? 'done'
        : 'todo';
  }

  let refund: OverturnProgress['refund'];
  if (o.refundChoice === 'none') refund = { state: 'skipped', note: 'no refund chosen' };
  else if (!o.refund || o.refund.kind === 'unknown')
    refund = { state: 'unknown', note: 'the ledger could not be read' };
  else if (o.refund.kind === 'none') refund = { state: 'skipped', note: 'nothing was charged' };
  else if (o.refund.refunded) refund = { state: 'done', note: null };
  else if (
    (o.refundChoice === 'share' || o.refundChoice === 'custom') &&
    o.refund.byDecision[`dispute:${o.disputeId}`]
  )
    refund = o.refund.byDecision[`dispute:${o.disputeId}`].finished
      ? { state: 'done', note: null }
      : { state: 'todo', note: 'part refunded; resuming sends the rest' };
  else if (o.refund.blocked) refund = { state: 'skipped', note: o.refund.blocked };
  else refund = { state: 'todo', note: null };

  return { rerated, refund, closed: 'todo' };
}

/** The draft a claim saved (or a released claim kept): what the overturn form starts from. */
export function overturnDraft(o: {
  outputs: readonly GenerationDisputeOutput[];
  resolvedReason: string | null;
  resolvedMessage: string | null;
  internalNote: string | null;
  overturnReasons: readonly string[];
}) {
  return {
    picks: Object.fromEntries(
      o.outputs.filter((out) => out.overturnLevel).map((out) => [out.id, out.overturnLevel!])
    ),
    // Only an overturn's own reason: an uphold reason never pre-fills an overturn.
    reason:
      o.resolvedReason && o.overturnReasons.includes(o.resolvedReason) ? o.resolvedReason : '',
    message: o.resolvedMessage ?? '',
    note: o.internalNote ?? '',
  };
}

/** The confirm before Save draft replaces another moderator's draft; null when it is the viewer's own. */
export function draftReplaceWarning(
  author: { moderatorId: number; by: string; at: Date | string } | null,
  viewerId: number | undefined,
  ago: (at: Date | string) => string
): string | null {
  if (!author || author.moderatorId === viewerId) return null;
  return `This replaces ${author.by}'s draft from ${ago(author.at)}.`;
}
