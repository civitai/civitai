import { error } from '@sveltejs/kit';
import {
  CIVBOT_MCP_REQUEST_HEADERS,
  CIVBOT_MCP_RESPONSE_HEADERS,
  CIVBOT_MCP_ROUTE,
} from '@civitai/shared/civbot';
import { PRIVATE_HOSTNAME_PATTERNS } from '@civitai/shared/ssrf-hostname';
import { env } from '$env/dynamic/private';
import type { RequestHandler } from './$types';
import { CIVBOT_TEST_PATH } from '$lib/civbot/paths';
import { requireAccess } from '$lib/server/access';
import { logToAxiom } from '$lib/server/axiom';
import { civBotDevToken } from '$lib/server/civbot/dev-token';
import { civitaiAppUrl, civitaiInternalUrl, civitaiLinkUrl } from '$lib/server/civitai-url';
import { mainAppFetchAs } from '$lib/server/main-app-fetch';

// Each a little over the main app's own deadline for the same request.
const TIMEOUT_MS = { GET: 310_000, POST: 150_000, DELETE: 20_000 } as const;

/** The main app's public origin for each site the test chat offers; it picks the domain from the Host. */
const SITE_ORIGINS = new Map<string, () => string>([
  ['civitai.com', civitaiAppUrl],
  ['civitai.red', civitaiLinkUrl],
]);

/** A loopback, private-network or cluster-internal host: not a public site. */
function isLocalOrInternal(base: string): boolean {
  const host = new URL(base).hostname.replace(/^\[(.*)\]$/, '$1');
  return PRIVATE_HOSTNAME_PATTERNS.some((pattern) => pattern.test(host));
}

/**
 * The test chat's orchestrator MCP endpoint: the main app's CivBot route for the site the moderator
 * picked (`?site=`), on their own CivBot token, streamed both ways.
 */
async function relay(request: Request, url: URL, method: keyof typeof TIMEOUT_MS) {
  const site = url.searchParams.get('site') ?? '';
  const publicOrigin = SITE_ORIGINS.get(site)?.();
  if (!publicOrigin) error(400, 'Unknown site.');
  const production = env.NODE_ENV === 'production';
  const base = env.CIVITAI_INTERNAL_URL ? civitaiInternalUrl() : production ? null : publicOrigin;
  if (!base) error(503, 'CivBot is not available here.');
  // The tester's token goes only to a local or in-cluster main app from here.
  if (!production && !isLocalOrInternal(base))
    error(
      400,
      `Testing ${site} needs ${
        site === 'civitai.red' ? 'CIVITAI_LINK_URL' : 'CIVITAI_APP_URL'
      } (or CIVITAI_INTERNAL_URL) pointing at a local main app.`
    );

  const headers = new Headers();
  for (const name of ['authorization', ...CIVBOT_MCP_REQUEST_HEADERS]) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  // The dev key names no user on the main app, which then reads the tester's own session.
  const devToken = civBotDevToken();
  const cookie = request.headers.get('cookie');
  if (devToken && cookie && headers.get('authorization') === `Bearer ${devToken}`)
    headers.set('cookie', cookie);
  let response: Response;
  try {
    response = await mainAppFetchAs(publicOrigin, `${base}${CIVBOT_MCP_ROUTE}`, {
      method,
      headers,
      body: method === 'POST' ? await request.text() : undefined,
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(TIMEOUT_MS[method])]),
    });
  } catch (cause) {
    if (!request.signal.aborted)
      void logToAxiom({
        name: 'civbot-test-chat',
        type: 'error',
        message: 'mcp relay failed',
        details: { error: cause instanceof Error ? cause.message : String(cause) },
      });
    error(502, 'CivBot could not reach the site.');
  }
  const out = new Headers({ 'Cache-Control': 'no-store' });
  for (const name of CIVBOT_MCP_RESPONSE_HEADERS) {
    const value = response.headers.get(name);
    if (value) out.set(name, value);
  }
  return new Response(response.body, { status: response.status, headers: out });
}

export const GET: RequestHandler = async ({ request, url, locals }) => {
  requireAccess(locals.user, CIVBOT_TEST_PATH);
  return relay(request, url, 'GET');
};

export const POST: RequestHandler = async ({ request, url, locals }) => {
  requireAccess(locals.user, CIVBOT_TEST_PATH);
  return relay(request, url, 'POST');
};

export const DELETE: RequestHandler = async ({ request, url, locals }) => {
  requireAccess(locals.user, CIVBOT_TEST_PATH);
  return relay(request, url, 'DELETE');
};
