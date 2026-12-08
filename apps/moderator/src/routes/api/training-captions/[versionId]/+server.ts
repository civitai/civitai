import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireIdParam } from '$lib/server/api-guard';
import { readTrainingCaptions } from '$lib/server/training-captions.service';

/** A version's training captions as text, read when a mod opens them in Model Lookup. */
export const GET: RequestHandler = async ({ params, locals, fetch }) => {
  const versionId = requireIdParam(locals, params.versionId, '/retool/model-lookup', 'versionId');
  const captions = await readTrainingCaptions(versionId, locals.user, fetch);
  return json(captions, { headers: { 'cache-control': 'no-store' } });
};
