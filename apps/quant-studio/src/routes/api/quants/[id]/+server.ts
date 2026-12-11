import { error, json } from '@sveltejs/kit';
import { getQuant } from '$lib/server/orchestrator';
import { requireToken } from '$lib/server/token';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ params, locals }) => {
  const token = await requireToken(locals);
  const row = await getQuant(token, params.id);
  if (!row) error(404, 'Quant not found.');
  return json(row);
};
