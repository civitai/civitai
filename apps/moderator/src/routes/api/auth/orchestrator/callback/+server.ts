import { error, redirect } from '@sveltejs/kit';
import { logToAxiom } from '$lib/server/axiom';
import { completeSignIn } from '$lib/server/moderator-orchestrator';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ locals, url, cookies }) => {
  const result = await completeSignIn({ userId: locals.user.id, url, cookies });
  if (!result.ok) {
    void logToAxiom({
      type: 'warning',
      name: 'orchestrator-sign-in-refused',
      userId: locals.user.id,
      status: result.status,
      error: result.error,
    });
    error(result.status, result.error);
  }
  redirect(303, result.returnTo);
};
