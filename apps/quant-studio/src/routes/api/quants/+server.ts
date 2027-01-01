import { error, json } from '@sveltejs/kit';
import { logToAxiom } from '$lib/server/axiom';
import { listQuants, OrchestratorError, submitQuant } from '$lib/server/orchestrator';
import { parseFormat, parseVersionId, requireSource } from '$lib/server/quants';
import { requireToken } from '$lib/server/token';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ locals }) => {
  const token = await requireToken(locals);
  try {
    return json(await listQuants(token));
  } catch (err) {
    if (err instanceof OrchestratorError) error(502, 'Could not load your quants right now.');
    throw err;
  }
};

export const POST: RequestHandler = async ({ request, locals }) => {
  const body = (await request.json().catch(() => null)) as {
    modelVersionId?: unknown;
    format?: unknown;
  } | null;
  const modelVersionId = parseVersionId(body?.modelVersionId);
  const format = parseFormat(body?.format);
  const token = await requireToken(locals);
  const source = await requireSource(token, locals, modelVersionId, format);
  try {
    return json(await submitQuant(token, locals.user.id, source, format));
  } catch (err) {
    if (!(err instanceof OrchestratorError)) throw err;
    void logToAxiom({
      name: 'quant-submit',
      type: 'error',
      userId: locals.user.id,
      modelVersionId,
      format,
      status: err.status,
      message: err.message,
    });
    // Only the orchestrator's own 4xx is known to have charged nothing; anything else may have started
    // a paid workflow, so 502, which the main app treats as possibly charged.
    const refused = err.status !== undefined && err.status >= 400 && err.status < 500;
    error(refused ? 422 : 502, err.message);
  }
};
