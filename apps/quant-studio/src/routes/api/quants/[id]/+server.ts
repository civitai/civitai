import { json } from '@sveltejs/kit';
import { requireQuant } from '$lib/server/orchestrator';
import { requireToken } from '$lib/server/token';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ params, locals }) => {
  const token = await requireToken(locals);
  return json(await requireQuant(token, params.id));
};
