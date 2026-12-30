import { error } from '@sveltejs/kit';
import { DEFAULT_KNOWLEDGE_REGISTRY, knowledgeReadParams } from '@civitai/shared/civbot-knowledge';
import { env } from '$env/dynamic/private';
import type { RequestHandler } from './$types';
import { CIVBOT_TEST_PATH } from '$lib/civbot/paths';
import { requireAccess } from '$lib/server/access';

/** The test chat's registry, on this app's origin: the reads `knowledgeReadParams` allows, streamed back. */
export const GET: RequestHandler = async ({ url, locals, request }) => {
  requireAccess(locals.user, CIVBOT_TEST_PATH);
  const forwarded = knowledgeReadParams(url.searchParams);
  if (!forwarded) error(400, 'Not a knowledge read.');
  const registry = (env.CIVBOT_KNOWLEDGE_REGISTRY_URL || DEFAULT_KNOWLEDGE_REGISTRY).replace(
    /\/$/,
    ''
  );
  const response = await fetch(`${registry}/subscribe?${forwarded}`, { signal: request.signal });
  return new Response(response.body, {
    status: response.status,
    headers: {
      'Content-Type': response.headers.get('content-type') ?? 'text/event-stream',
      'Cache-Control': 'no-store',
    },
  });
};
