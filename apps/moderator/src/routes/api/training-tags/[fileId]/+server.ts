import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireIdParam } from '$lib/server/api-guard';
import { getTrainingTags } from '$lib/server/training-tags.service';

/** On demand, when a mod opens a file's "Training tags": one header read per file, not per page load. */
export const GET: RequestHandler = async ({ params, locals, url, fetch }) => {
  const fileId = requireIdParam(locals, params.fileId, '/retool/model-lookup', 'fileId');
  const q = (url.searchParams.get('q') ?? '').slice(0, 200);
  const view = await getTrainingTags(fileId, q, locals.user, fetch);
  if (!view) error(404, 'No such file.');
  return json(view);
};
