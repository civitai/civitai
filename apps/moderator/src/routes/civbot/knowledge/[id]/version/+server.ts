import { error, json } from '@sveltejs/kit';
import { knowledgePath } from '@civitai/shared/civbot';
import type { RequestHandler } from './$types';
import { requireAccess } from '$lib/server/access';
import { versionResponse } from '../../../version';

/** The document as it was after one commit, for the history diff. */
export const GET: RequestHandler = async ({ url, locals, params }) => {
  requireAccess(locals.user, url.pathname);
  const path = knowledgePath('document', params.id);
  if (!path) error(404, 'That is not a knowledge document.');
  return json(await versionResponse(path, url.searchParams.get('ref') ?? ''));
};
