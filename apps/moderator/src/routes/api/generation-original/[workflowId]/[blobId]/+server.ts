import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireAccess } from '$lib/server/access';
import { requirePermission } from '$lib/server/api-guard';
import { logToAxiom } from '$lib/server/axiom';
import { GENERATION_REQUEST_PATH } from '$lib/server/generation-request';
import { originalsToAsk, resolveBlobOriginal } from '$lib/server/manager-blobs';
import { mediaResponse } from '$lib/server/media-response';
import {
  asModerator,
  OrchestratorSignInRequired,
  OrchestratorSignInUnavailable,
} from '$lib/server/moderator-orchestrator';
import { getUserWorkflowById } from '$lib/server/user-workflows.service';
import { parseWorkflowId } from '$lib/server/workflow-id';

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
  requireAccess(locals.user, GENERATION_REQUEST_PATH);
  requirePermission(locals, 'user.generations.view');

  const owner = parseWorkflowId(params.workflowId)?.ownerId;
  if (!owner) error(400, 'Not a workflow id.');

  let workflow;
  try {
    workflow = await getUserWorkflowById(owner, params.workflowId, asModerator(locals.user.id));
  } catch (e) {
    if (e instanceof OrchestratorSignInRequired) error(401, e.message);
    if (e instanceof OrchestratorSignInUnavailable) error(503, e.message);
    console.error('[generation-original] workflow read failed', e);
    error(502, 'Could not reach the orchestrator.');
  }
  if (!workflow) error(404, 'No such request.');
  const output = workflow.withheld.find((o) => o.id === params.blobId);
  if (!output || !originalsToAsk([output]).length) error(404, 'No original to show.');

  const original = await resolveBlobOriginal(params.blobId).catch((e) => {
    console.error('[generation-original] blob read failed', e);
    error(502, 'Could not reach the orchestrator.');
  });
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
