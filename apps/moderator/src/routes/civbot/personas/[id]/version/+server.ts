import { error, json } from '@sveltejs/kit';
import { knowledgePath } from '@civitai/shared/civbot';
import type { RequestHandler } from './$types';
import { requireAccess } from '$lib/server/access';
import { versionResponse } from '../../../version';

/** The persona, or one of its site prompts (`host`), as it was after one commit, for the history diff. */
export const GET: RequestHandler = async ({ url, locals, params }) => {
  requireAccess(locals.user, url.pathname);
  const host = url.searchParams.get('host');
  const path = host
    ? knowledgePath('personaSite', params.id, host)
    : knowledgePath('persona', params.id);
  if (!path) error(404, 'That is not a persona file.');
  return json(await versionResponse(path, url.searchParams.get('ref') ?? ''));
};
