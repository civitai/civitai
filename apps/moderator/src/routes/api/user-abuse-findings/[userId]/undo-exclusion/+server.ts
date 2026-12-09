import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireUserIdParam } from '$lib/server/api-guard';
import { liftReactionExclusions } from '$lib/server/reaction-exclusion';

// "Undo exclusion" from User Lookup's abuse panel. Granted on `/abuse`, like the panel's own read
// beside this file and for the same reason: that grant is narrower than User Lookup's.
export const POST: RequestHandler = async ({ params, locals, request }) => {
  const userId = requireUserIdParam(locals, params, '/abuse');
  // JSON only. SvelteKit's origin check covers form content types; requiring JSON makes any
  // cross-site attempt a CORS preflight, which this route never answers.
  if (!request.headers.get('content-type')?.startsWith('application/json'))
    throw error(415, 'Send this as JSON.');

  const exclusion = await liftReactionExclusions([userId], locals.user.id);
  if (exclusion.state === 'none') throw error(409, 'That account is not excluded.');
  return json({ exclusion });
};
