import { json } from '@sveltejs/kit';
import { parseVersionId, resolveSource } from '$lib/server/quants';
import { requireToken } from '$lib/server/token';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ url, locals }) => {
  const modelVersionId = parseVersionId(url.searchParams.get('modelVersionId'));
  const token = await requireToken(locals);
  return json(await resolveSource(token, locals, modelVersionId));
};
