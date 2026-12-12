import { fail, type RequestEvent } from '@sveltejs/kit';
import { BLOB_ACTIONS, blockedByCeiling, isReviewVerdict } from '$lib/blob-actions';
import { logToAxiom } from './axiom';
import { releaseBlobCeiling, reviewBlob, type BlobWriteResult } from './blob-actions';
import { getBlobViews, originalsToAsk } from './manager-blobs';
import {
  asModerator,
  OrchestratorSignInRequired,
  OrchestratorSignInUnavailable,
} from './moderator-orchestrator';
import { getUserWorkflowById } from './user-workflows.service';
import { parseWorkflowId } from './workflow-id';

type Event = RequestEvent<{ workflowId: string }>;

/**
 * The checks every write on a request's output makes before it reaches the orchestrator: the actions
 * are on, the blob is still one of THIS workflow's withheld outputs (never a prohibited block), and the
 * moderator is signed in to the orchestrator (the write is theirs). The blob id is the form's; which
 * workflow it must belong to is the route's.
 */
async function target(event: Event) {
  if (!BLOB_ACTIONS.ready) return { refused: fail(409, { error: BLOB_ACTIONS.waitingNote }) };
  const form = await event.request.formData();
  const blobId = form.get('blobId');
  const owner = parseWorkflowId(event.params.workflowId)?.ownerId;
  if (typeof blobId !== 'string' || !owner)
    return { refused: fail(400, { error: 'Bad request.' }) };
  const fetchManager = asModerator(event.locals.user.id);
  try {
    const workflow = await getUserWorkflowById(owner, event.params.workflowId, fetchManager);
    const output = workflow?.withheld.find((o) => o.id === blobId);
    if (!output || !originalsToAsk([output]).length)
      return { refused: fail(404, { error: 'That output is not one this page can change.' }) };
  } catch (e) {
    if (e instanceof OrchestratorSignInRequired || e instanceof OrchestratorSignInUnavailable)
      return { refused: fail(401, { error: e.message }) };
    return { refused: fail(502, { error: 'Could not reach the orchestrator.' }) };
  }
  return { blobId, form, fetchManager };
}

function settle(event: Event, action: string, blobId: string, result: BlobWriteResult) {
  void logToAxiom({
    name: 'generation-output-action',
    type: result.ok ? 'info' : 'warning',
    action,
    moderatorId: event.locals.user.id,
    workflowId: event.params.workflowId,
    blobId,
    status: result.ok ? 200 : result.status,
  });
  return result.ok
    ? { done: action, blobId }
    : fail(result.status, { error: result.error, blobId });
}

/** Clear the inherited ceiling on an output it holds back. */
export async function releaseAction(event: Event) {
  const t = await target(event);
  if ('refused' in t) return t.refused;
  const [view] = Object.values(await getBlobViews([t.blobId]));
  if (!view || !blockedByCeiling(view.nsfwLevel, view.nsfwCeiling))
    return fail(409, { error: 'Its ceiling does not hold this output back.', blobId: t.blobId });
  return settle(event, 'release', t.blobId, await releaseBlobCeiling(t.blobId, t.fetchManager));
}

/** Record a review verdict on an output. */
export async function reviewAction(event: Event) {
  const t = await target(event);
  if ('refused' in t) return t.refused;
  const verdict = t.form.get('verdict');
  if (!isReviewVerdict(verdict)) return fail(400, { error: 'Pick a verdict.', blobId: t.blobId });
  return settle(
    event,
    `review:${verdict}`,
    t.blobId,
    await reviewBlob(t.blobId, verdict, t.fetchManager)
  );
}
