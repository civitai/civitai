import { error } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import { orchestratorToken } from './orchestrator-token';

/** The caller's orchestrator token, or a 503. The dev-login preview has no user to mint for, so a
 *  pinned ORCHESTRATOR_ACCESS_TOKEN (your own API key) stands in. */
export async function requireToken(locals: App.Locals): Promise<string> {
  if (locals.devPreview) {
    if (env.ORCHESTRATOR_ACCESS_TOKEN) return env.ORCHESTRATOR_ACCESS_TOKEN;
    error(503, 'Set ORCHESTRATOR_ACCESS_TOKEN to use the dev preview.');
  }
  try {
    return await orchestratorToken(locals.user.id);
  } catch (err) {
    console.warn('[quant-studio] orchestratorToken failed', err);
    error(503, 'Quant Studio is unavailable right now. Try again in a minute.');
  }
}
