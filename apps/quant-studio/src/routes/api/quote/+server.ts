import { error, json } from '@sveltejs/kit';
import { OrchestratorError, quoteQuant } from '$lib/server/orchestrator';
import { parseFormat, parseVersionId, requireSource } from '$lib/server/quants';
import { requireToken } from '$lib/server/token';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ url, locals }) => {
  const modelVersionId = parseVersionId(url.searchParams.get('modelVersionId'));
  const format = parseFormat(url.searchParams.get('format'));
  const token = await requireToken(locals);
  const source = await requireSource(token, locals, modelVersionId, format);
  try {
    return json({ total: await quoteQuant(token, source, format) });
  } catch (err) {
    if (err instanceof OrchestratorError) error(422, err.message);
    throw err;
  }
};
