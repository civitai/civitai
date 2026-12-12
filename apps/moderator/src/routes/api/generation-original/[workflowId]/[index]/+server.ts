import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireAccess } from '$lib/server/access';
import { requirePermission } from '$lib/server/api-guard';
import { logToAxiom } from '$lib/server/axiom';
import { GENERATION_REQUEST_PATH } from '$lib/server/generation-request';
import { originalsToAsk, resolveBlobOriginal } from '$lib/server/manager-blobs';
import { getUserWorkflowById } from '$lib/server/user-workflows.service';
import { parseWorkflowId } from '$lib/server/workflow-id';

/**
 * One withheld output's original, for the request view, streamed from this app's origin.
 *
 * The browser names a workflow and a POSITION among its withheld outputs; the blob is this app's own
 * read of that workflow, and only one `originalsToAsk` allows (never a prohibited block). The
 * orchestrator's presigned link is resolved fresh per view and never reaches the browser, so nothing a
 * moderator can copy outlives their session, and every view is recorded.
 */
export const GET: RequestHandler = async ({ params, locals }) => {
  if (!locals.user) error(403, 'Not signed in.');
  requireAccess(locals.user, GENERATION_REQUEST_PATH);
  requirePermission(locals, 'user.generations.view');

  const owner = parseWorkflowId(params.workflowId)?.ownerId;
  if (!owner) error(400, 'Not a workflow id.');
  const index = Number(params.index);
  if (!/^\d{1,3}$/.test(params.index) || !Number.isInteger(index)) error(400, 'Bad output index.');

  const workflow = await getUserWorkflowById(owner, params.workflowId).catch((e) => {
    console.error('[generation-original] workflow read failed', e);
    error(502, 'Could not reach the orchestrator.');
  });
  if (!workflow) error(404, 'No such request.');
  const output = workflow.withheld[index];
  if (!output?.id || !originalsToAsk([output]).length) error(404, 'No original to show.');

  const original = await resolveBlobOriginal(output.id).catch((e) => {
    console.error('[generation-original] blob read failed', e);
    error(502, 'Could not reach the orchestrator.');
  });
  if (!original) error(404, 'No original to show.');

  const upstream = await fetch(original.url, { signal: AbortSignal.timeout(30_000) }).catch(() =>
    error(502, 'Could not fetch the original.')
  );
  if (!upstream.ok || !upstream.body) error(502, `The original was refused (${upstream.status}).`);

  // A withheld output is evidence; who viewed which is the only record of it on our side.
  void logToAxiom({
    name: 'generation-original-viewed',
    type: 'info',
    moderatorId: locals.user.id,
    workflowId: params.workflowId,
    ownerId: owner,
    blobId: output.id,
  });

  // Served from this app's origin: anything but plain media goes out as an opaque download.
  const type = (original.contentType ?? upstream.headers.get('content-type') ?? '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  const contentLength = upstream.headers.get('content-length');
  return new Response(upstream.body, {
    headers: {
      'content-type':
        /^(image|video)\/[\w.+-]+$/.test(type) && type !== 'image/svg+xml'
          ? type
          : 'application/octet-stream',
      'x-content-type-options': 'nosniff',
      ...(contentLength ? { 'content-length': contentLength } : {}),
      'cache-control': 'private, no-store',
    },
  });
};
