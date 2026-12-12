import { error, json } from '@sveltejs/kit';
import { isQuantShareOn } from '$lib/server/flipt';
import { shareQuant } from '$lib/server/main-app-api';
import { requireToken } from '$lib/server/token';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ params, locals }) => {
  if (!locals.devPreview && !(await isQuantShareOn(locals.user)))
    error(403, "Sharing isn't available yet.");
  const token = await requireToken(locals);
  const result = await shareQuant(token, params.id);
  if (!result.ok)
    error(result.status >= 400 && result.status < 500 ? result.status : 502, result.error);
  return json({ id: result.id });
};
