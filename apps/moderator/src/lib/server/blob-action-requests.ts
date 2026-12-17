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
import { confirmsClear, getBlobViews, isCsamReview, type BlobView } from './manager-blobs';
import { asModerator, orchestratorSignInFailure, signInPath } from './moderator-orchestrator';
import type { GeneratedWorkflow } from './user-workflows.service';
import { resolveRequestOutputs } from './withheld-output';

type Event = RequestEvent<{ workflowId: string }>;

export type OutputWriteCheck =
  | {
      ok: true;
      ownerId: number;
      workflow: GeneratedWorkflow;
      /** Per asked blob id: its blob record, or why it may not be written. */
      outputs: Map<
        string,
        { ok: true; view: BlobView } | { ok: false; status: number; error: string }
      >;
    }
  | { ok: false; status: number; error: string; signInRequired?: boolean };

/**
 * The checks every write on a request's outputs makes before it reaches the orchestrator, for any
 * caller (a page action, a dispute's overturn): each blob is still one of THIS workflow's withheld
 * outputs, or any of its outputs with `includeServed` (never a prohibited block), and its own record
 * offers its original and carries no CSAM review. The workflow and every blob record are read once.
 */
export async function checkOutputWrites(
  workflowId: string,
  blobIds: readonly string[],
  moderatorId: number,
  { includeServed = false }: { includeServed?: boolean } = {}
): Promise<OutputWriteCheck> {
  const resolved = await resolveRequestOutputs(workflowId, blobIds, moderatorId, {
    includeServed,
  });
  if (!resolved.ok) return resolved;
  // The blob's own record decides too: the workflow read can lack its block, and a CSAM review is kept
  // only on the blob. Only an output whose original moderators may see can be changed here.
  const asked = [...resolved.outputs].filter(([, r]) => r.ok).map(([id]) => id);
  const views = asked.length ? await getBlobViews(asked, asModerator(moderatorId)) : {};
  const outputs: Extract<OutputWriteCheck, { ok: true }>['outputs'] = new Map();
  for (const [blobId, r] of resolved.outputs) {
    if (!r.ok) {
      outputs.set(blobId, r);
      continue;
    }
    const view = views[blobId];
    if (!view || view.status === 'unreadable')
      outputs.set(blobId, {
        ok: false,
        status: 502,
        error: "The orchestrator could not be asked for that output's record; try again.",
      });
    else if (view.status === 'gone')
      outputs.set(blobId, { ok: false, status: 404, error: 'That output no longer exists.' });
    else if (view.status !== 'original' || isCsamReview(view.review))
      outputs.set(blobId, {
        ok: false,
        status: 409,
        error: 'That output can only be handled through the child-safety review.',
      });
    else if (
      !confirmsClear(
        view,
        r.output?.nsfwLevel ??
          resolved.workflow.media.find((m) => m.id === blobId)?.nsfwLevel ??
          null
      )
    )
      outputs.set(blobId, {
        ok: false,
        status: 409,
        error:
          "That output's record on the orchestrator is incomplete, so it cannot be confirmed clear of a child-safety review.",
      });
    else outputs.set(blobId, { ok: true, view });
  }
  return { ok: true, ownerId: resolved.ownerId, workflow: resolved.workflow, outputs };
}

/** The form action's side of `checkOutputWrites`: the switch, the form's blob id, sign-in. */
async function target(event: Event, action: BlobAction, { includeServed = false } = {}) {
  const form = await event.request.formData();
  const raw = form.get('blobId');
  const blobId = typeof raw === 'string' ? raw : '';
  // Every refusal carries the blob id, so the tile that asked shows it.
  const refuse = (status: number, error: string) => ({ refused: fail(status, { error, blobId }) });
  if (!BLOB_ACTIONS[action].ready) return refuse(409, BLOB_ACTIONS[action].note);
  const checked = await checkOutputWrites(event.params.workflowId, [blobId], event.locals.user.id, {
    includeServed,
  });
  if (!checked.ok && checked.signInRequired) toSignIn(event);
  if (!checked.ok) return refuse(checked.status, checked.error);
  const one = checked.outputs.get(blobId);
  if (!one?.ok) return refuse(one?.status ?? 404, one?.error ?? 'No such output.');
  const fetchManager = asModerator(event.locals.user.id);
  return { blobId, form, fetchManager, view: one.view, ownerId: checked.ownerId };
}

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
