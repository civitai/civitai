import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { canAccess } from '$lib/server/access';
import { GENERATION_DISPUTES_PATH } from '$lib/generation-dispute';
import { requirePermission } from '$lib/server/api-guard';
import { logToAxiom } from '$lib/server/axiom';
import { GENERATION_REQUEST_PATH } from '$lib/server/generation-request';
import { BlobReadRefused, resolveBlobOriginal } from '$lib/server/manager-blobs';
import { mediaResponse } from '$lib/server/media-response';
import {
  asModerator,
  OrchestratorSignInRequired,
  orchestratorSignInFailure,
} from '$lib/server/moderator-orchestrator';
import { resolveWithheldOutput } from '$lib/server/withheld-output';

const CONNECT_TIMEOUT_MS = 15_000;

/**
 * One withheld output's original, for the request view, streamed from this app's origin.
 *
 * The browser names a workflow and one of its blobs; the server re-reads that workflow as the
 * moderator (as the page does) and serves the blob only if it is still one of the workflow's withheld
 * outputs that `originalsToAsk` allows — never a prohibited block. The orchestrator's presigned link is
 * resolved fresh per request and never reaches the browser, so nothing a moderator can copy outlives
 * their session, and every view is recorded.
 */
export const GET: RequestHandler = async ({ params, locals, request }) => {
  if (!locals.user) error(403, 'Not signed in.');
  // Opened from the request view or a dispute: either page's grant is enough to see its originals.
  if (
    !canAccess(locals.user, GENERATION_REQUEST_PATH) &&
    !canAccess(locals.user, GENERATION_DISPUTES_PATH)
  )
    error(403, 'You do not have access to this page.');
  requirePermission(locals, 'user.generations.view');

  const resolved = await resolveWithheldOutput(params.workflowId, params.blobId, locals.user.id);
  if (!resolved.ok) error(resolved.status, resolved.error);
  const owner = resolved.ownerId;

  const original = await resolveBlobOriginal(params.blobId, asModerator(locals.user.id)).catch(
    (e) => {
      // A sign-in that lapsed since the workflow read, or a token the orchestrator now refuses: the
      // same prompt as the page's.
      const signIn = orchestratorSignInFailure(
        e instanceof BlobReadRefused && e.status === 401 ? new OrchestratorSignInRequired() : e
      );
      if (signIn) error(signIn.status, signIn.error);
      if (e instanceof BlobReadRefused) error(502, e.message);
      console.error('[generation-original] blob read failed', e);
      error(502, "Could not read the original's record from the orchestrator.");
    }
  );
  if (!original) error(404, 'No original to show.');

  // Timed until the headers arrive only: the body of a video streams for as long as it plays.
  const connect = new AbortController();
  const timer = setTimeout(() => connect.abort(), CONNECT_TIMEOUT_MS);
  const range = request.headers.get('range');
  const upstream = await fetch(original.url, {
    signal: connect.signal,
    headers: range ? { range } : {},
  })
    .catch(() => error(502, 'Could not fetch the original.'))
    .finally(() => clearTimeout(timer));
  if (!upstream.ok || !upstream.body) error(502, `The original was refused (${upstream.status}).`);

  // A withheld output is evidence; who viewed which is the only record of it on our side. A video's
  // follow-up range requests are the same view.
  if (!range || range.startsWith('bytes=0-'))
    void logToAxiom({
      name: 'generation-original-viewed',
      type: 'info',
      moderatorId: locals.user.id,
      workflowId: params.workflowId,
      ownerId: owner,
      blobId: params.blobId,
    });

  return mediaResponse(upstream, { contentType: original.contentType });
};
