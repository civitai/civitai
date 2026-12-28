import { redirect } from '@sveltejs/kit';
import { startSignIn } from '$lib/server/moderator-orchestrator';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = ({ locals, url, cookies }) =>
  redirect(
    303,
    startSignIn({
      userId: locals.user.id,
      returnTo: url.searchParams.get('returnTo'),
      origin: url.origin,
      cookies,
    })
  );
