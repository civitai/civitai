import { error } from '@sveltejs/kit';
import { KNOWLEDGE_NAMESPACE } from '@civitai/shared/civbot-knowledge';
import { env } from '$env/dynamic/private';
import type { RequestHandler } from './$types';
import { CIVBOT_TEST_PATH } from '$lib/civbot/paths';
import { requireAccess } from '$lib/server/access';

const DEFAULT_REGISTRY = 'https://registry-exp.civitai.com';

/** The registry reads the test chat makes, and nothing else: one schema, one urn or one view of the namespace. */
const ALLOWED: Record<string, string> = {
  schema: `urn:schema:${KNOWLEDGE_NAMESPACE}:`,
  urn: `urn:${KNOWLEDGE_NAMESPACE}:`,
  view: `urn:${KNOWLEDGE_NAMESPACE}:view/`,
  view_args: '',
};

/**
 * The test chat's registry, on this app's origin: the registry answers browsers without CORS headers, so
 * the chat's knowledge reads come through here and stream back as the registry sent them.
 */
export const GET: RequestHandler = async ({ url, locals, request }) => {
  requireAccess(locals.user, CIVBOT_TEST_PATH);
  const forwarded = new URLSearchParams();
  for (const [key, value] of url.searchParams) {
    const prefix = ALLOWED[key];
    if (prefix === undefined || !value.startsWith(prefix))
      error(400, `Not a knowledge read: ${key}`);
    forwarded.set(key, value);
  }
  if (!forwarded.has('schema')) error(400, 'A knowledge read names its schema.');

  const registry = (env.CIVBOT_KNOWLEDGE_REGISTRY_URL || DEFAULT_REGISTRY).replace(/\/$/, '');
  const response = await fetch(`${registry}/subscribe?${forwarded}`, { signal: request.signal });
  return new Response(response.body, {
    status: response.status,
    headers: {
      'Content-Type': response.headers.get('content-type') ?? 'text/event-stream',
      'Cache-Control': 'no-store',
    },
  });
};
