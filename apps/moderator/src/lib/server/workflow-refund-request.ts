import { fail, redirect, type RequestEvent } from '@sveltejs/kit';
import { customRefundAmountError } from '$lib/refund-amounts';
import { REFUND_REASON_MAX, WORKFLOW_REFUND } from '$lib/workflow-refund';
import { asModerator, orchestratorSignInFailure, signInPath } from './moderator-orchestrator';
import { getUserWorkflowWithLegs } from './user-workflows.service';
import { refundWorkflow } from './workflow-refund';
import { parseWorkflowId } from './workflow-id';

type Event = RequestEvent<{ workflowId: string }>;

/**
 * Refund the request's Buzz: all of what is left, or a set amount. The legs are read again now, as the
 * moderator, from the workflow the route names; the form gives only the reason and the amount, which
 * is never more than is left.
 */
export async function refundAction(event: Event) {
  if (!WORKFLOW_REFUND.ready) return fail(409, { error: WORKFLOW_REFUND.note, scope: 'refund' });
  const form = await event.request.formData();
  const reason = String(form.get('reason') ?? '').trim();
  if (!reason) return fail(400, { error: 'Give a reason for the refund.', scope: 'refund' });
  const submission = String(form.get('refundKey') ?? '').trim();
  if (!/^[0-9a-f-]{36}$/i.test(submission))
    return fail(400, { error: 'Reload the page and try again.', scope: 'refund' });
  // All of what is left (the default), or a set amount, split across the accounts.
  let custom: number | null = null;
  if (form.get('refundChoice') === 'custom') {
    const amount = Number(String(form.get('refundAmount') ?? '').trim());
    const amountError = customRefundAmountError(amount);
    if (amountError) return fail(400, { error: amountError, scope: 'refund' });
    custom = amount;
  }
  if (reason.length > REFUND_REASON_MAX)
    return fail(400, {
      error: `Keep the reason under ${REFUND_REASON_MAX} characters.`,
      scope: 'refund',
    });

  const { workflowId } = event.params;
  const ownerId = parseWorkflowId(workflowId)?.ownerId;
  if (!ownerId) return fail(400, { error: 'Bad request.', scope: 'refund' });
  const moderatorId = event.locals.user.id;

  let found;
  try {
    found = await getUserWorkflowWithLegs(ownerId, workflowId, asModerator(moderatorId));
  } catch (e) {
    const signIn = orchestratorSignInFailure(e);
    if (signIn?.signInRequired) redirect(303, signInPath(event.url.pathname));
    if (signIn) return fail(signIn.status, { error: signIn.error, scope: 'refund' });
    console.error('[workflow-refund] workflow read failed', e);
    return fail(502, { error: 'Could not reach the orchestrator.', scope: 'refund' });
  }
  if (!found) return fail(404, { error: 'No such request.', scope: 'refund' });
  if (!found.legs)
    return fail(502, {
      error: "The orchestrator's answer carried no charges; try again.",
      scope: 'refund',
    });

  const result = await refundWorkflow({
    moderatorId,
    ownerId,
    workflowId,
    workflowStatus: found.workflow.status,
    reason,
    legs: found.legs,
    request: custom ? { kind: 'custom', amount: custom } : { kind: 'whole' },
    // One submit of the form: resubmitting it (after a lost answer) never pays twice.
    idempotencyKey: `submission:${submission}`,
  });
  return result.ok
    ? { done: 'refund', refunded: result.refunded, alreadyRefunded: result.alreadyRefunded }
    : fail(result.status, { error: result.error, refunded: result.refunded, scope: 'refund' });
}
