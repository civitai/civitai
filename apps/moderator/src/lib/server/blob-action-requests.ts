import { fail, redirect, type RequestEvent } from '@sveltejs/kit';
import { orchestratorNsfwSeverity } from '@civitai/shared/orchestrator-nsfw-level';
import {
  BLOB_ACTIONS,
  blockedByCeiling,
  isRerateLevel,
  isReviewVerdict,
  type BlobAction,
} from '$lib/blob-actions';
import { logToAxiom } from './axiom';
import { releaseBlobCeiling, rerateBlob, reviewBlob, type BlobWriteResult } from './blob-actions';
import { recordOutputRerate } from './generation-output-history';
import { getBlobViews } from './manager-blobs';
import { asModerator, orchestratorSignInFailure, signInPath } from './moderator-orchestrator';
import { resolveRequestOutput } from './withheld-output';

type Event = RequestEvent<{ workflowId: string }>;

/**
 * The checks every write on a request's output makes before it reaches the orchestrator: the actions
 * are on, the blob is still one of THIS workflow's withheld outputs, or any of its outputs with
 * `includeServed` (never a prohibited block), and the
 * moderator is signed in to the orchestrator (the write is theirs). The blob id is the form's; which
 * workflow it must belong to is the route's.
 */
async function target(event: Event, action: BlobAction, { includeServed = false } = {}) {
  const form = await event.request.formData();
  const raw = form.get('blobId');
  const blobId = typeof raw === 'string' ? raw : '';
  // Every refusal carries the blob id, so the tile that asked shows it.
  const refuse = (status: number, error: string) => ({ refused: fail(status, { error, blobId }) });
  if (!BLOB_ACTIONS[action].ready) return refuse(409, BLOB_ACTIONS[action].note);
  const resolved = await resolveRequestOutput(
    event.params.workflowId,
    blobId,
    event.locals.user.id,
    { includeServed }
  );
  if (!resolved.ok && resolved.signInRequired) toSignIn(event);
  if (!resolved.ok) return refuse(resolved.status, resolved.error);
  const fetchManager = asModerator(event.locals.user.id);
  // The blob's own record decides too: the workflow read can lack its block, and a CSAM review is kept
  // only on the blob. Only an output whose original moderators may see can be changed here.
  const [view] = Object.values(await getBlobViews([blobId]));
  if (!view || view.status === 'unreadable')
    return refuse(502, "The orchestrator could not be asked for that output's record; try again.");
  if (view.status === 'gone') return refuse(404, 'That output no longer exists.');
  if (view.status !== 'original' || isCsamReview(view.review))
    return refuse(409, 'That output can only be handled through the child-safety review.');
  return { blobId, form, fetchManager, view, ownerId: resolved.ownerId };
}

const isCsamReview = (review: string | null) => review?.toLowerCase() === 'csam';

// Back to the page itself: the action's `?/name` query means nothing to a GET.
const toSignIn = (event: Event): never => redirect(303, signInPath(event.url.pathname));

/** The write itself, made as the moderator: a sign-in lost since the checks sends them to sign in. */
async function attempt(
  event: Event,
  run: () => Promise<BlobWriteResult>
): Promise<BlobWriteResult> {
  try {
    return await run();
  } catch (e) {
    const signIn = orchestratorSignInFailure(e);
    if (signIn?.signInRequired) toSignIn(event);
    if (signIn) return { ok: false, status: signIn.status, error: signIn.error };
    console.error('[blob-action] write failed', e);
    return { ok: false, status: 502, error: 'Could not reach the orchestrator.' };
  }
}

async function settle(
  event: Event,
  action: string,
  blobId: string,
  run: () => Promise<BlobWriteResult>,
  /** What follows a write the orchestrator accepted (its history row). */
  onDone?: () => Promise<void>
) {
  const result = await attempt(event, run);
  if (result.ok) await onDone?.();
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
  const t = await target(event, 'release');
  if ('refused' in t) return t.refused;
  if (!blockedByCeiling(t.view.nsfwLevel, t.view.nsfwCeiling))
    return fail(409, { error: 'Its ceiling does not hold this output back.', blobId: t.blobId });
  return settle(event, 'release', t.blobId, () => releaseBlobCeiling(t.blobId, t.fetchManager));
}

/** Record a review verdict on an output. */
export async function reviewAction(event: Event) {
  const t = await target(event, 'review');
  if ('refused' in t) return t.refused;
  const verdict = t.form.get('verdict');
  if (!isReviewVerdict(verdict)) return fail(400, { error: 'Pick a verdict.', blobId: t.blobId });
  return settle(event, `review:${verdict}`, t.blobId, () =>
    reviewBlob(t.blobId, verdict, t.fetchManager)
  );
}

/** Set an output's rating. The page re-reads the workflow and the blob afterwards: a link the
 *  orchestrator cached for the old rating is never trusted. */
export async function rerateAction(event: Event) {
  // Any output of the request, served ones too: a moderator corrects a rating either way.
  const t = await target(event, 'rerate', { includeServed: true });
  if ('refused' in t) return t.refused;
  const level = t.form.get('nsfwLevel');
  if (!isRerateLevel(level)) return fail(400, { error: 'Pick a rating.', blobId: t.blobId });
  // The orchestrator would accept it as a no-op; saying so is more use than "Rated".
  if (orchestratorNsfwSeverity(t.view.nsfwLevel) === orchestratorNsfwSeverity(level))
    return { done: 'rerate', unchanged: true, blobId: t.blobId };
  return settle(
    event,
    `rerate:${level}`,
    t.blobId,
    () => rerateBlob(t.blobId, level, t.fetchManager),
    // From the blob's record read just before the write.
    () =>
      recordOutputRerate({
        moderatorId: event.locals.user.id,
        ownerId: t.ownerId,
        workflowId: event.params.workflowId,
        blobId: t.blobId,
        from: t.view.nsfwLevel,
        to: level,
      })
  );
}
