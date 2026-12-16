import { fail, redirect, type RequestEvent } from '@sveltejs/kit';
import { REFUND_REASON_MAX, WORKFLOW_REFUND } from '$lib/workflow-refund';
import { logToAxiom } from './axiom';
import { asModerator, orchestratorSignInFailure, signInPath } from './moderator-orchestrator';
import { getUserWorkflowWithLegs } from './user-workflows.service';
import { refundWorkflow } from './workflow-refund';
import { parseWorkflowId } from './workflow-id';

type Event = RequestEvent<{ workflowId: string }>;

/**
 * Refund the request's whole Buzz charge. The legs are read again now, as the moderator, from the
 * workflow the route names; nothing about them comes from the form but the reason.
 */
export async function refundAction(event: Event) {
  if (!WORKFLOW_REFUND.ready) return fail(409, { error: WORKFLOW_REFUND.note, scope: 'refund' });
  const form = await event.request.formData();
  const reason = String(form.get('reason') ?? '').trim();
  if (!reason) return fail(400, { error: 'Give a reason for the refund.', scope: 'refund' });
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

  const result = await refundWorkflow({
    moderatorId,
    ownerId,
    workflowId,
    reason,
    legs: found.legs,
  });
  void logToAxiom({
    name: 'generation-workflow-refund',
    type: result.ok ? 'info' : 'warning',
    moderatorId,
    workflowId,
    status: result.ok ? 200 : result.status,
    refunded: result.refunded,
  });
  return result.ok
    ? { done: 'refund', refunded: result.refunded, alreadyRefunded: result.alreadyRefunded }
    : fail(result.status, { error: result.error, refunded: result.refunded, scope: 'refund' });
}
