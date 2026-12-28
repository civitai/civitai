import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { CIVBOT_TEST_PATH } from '$lib/civbot/paths';
import { requireAccess } from '$lib/server/access';
import { logToAxiom } from '$lib/server/axiom';
import { civBotDevToken } from '$lib/server/civbot/dev-token';
import { tryCivitaiInternalUrl } from '$lib/server/civitai-url';
import { mainAppHostFetch } from '$lib/server/main-app-fetch';

const TIMEOUT_MS = 15_000;

/**
 * The test chat's token: the moderator's own CivBot token, as the site would hand it to them (the main
 * app's `/api/assistant/token`, asked with their session). GET mints, or answers 403 `consent_required`
 * until they turn CivBot on; POST turns it on. In development, the dev key instead.
 */
async function relay(request: Request, method: 'GET' | 'POST') {
  const devToken = civBotDevToken();
  if (devToken)
    return json({ token: devToken, expiresAt: new Date(Date.now() + 3_600_000).toISOString() });

  const base = tryCivitaiInternalUrl();
  const cookie = request.headers.get('cookie');
  if (!base || !cookie)
    return json({ error: 'CivBot tokens are not available here.' }, { status: 503 });
  try {
    const response = await mainAppHostFetch(`${base}/api/assistant/token`, {
      method,
      headers: { cookie, ...(method === 'POST' ? { 'content-type': 'application/json' } : {}) },
      body: method === 'POST' ? '{}' : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    return json(body ?? { error: 'CivBot could not start.' }, {
      status: response.status,
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (error) {
    void logToAxiom({
      name: 'civbot-test-chat',
      type: 'error',
      message: 'token relay failed',
      details: { error: error instanceof Error ? error.message : String(error) },
    });
    return json({ error: 'CivBot could not start right now.' }, { status: 503 });
  }
}

export const GET: RequestHandler = async ({ request, locals }) => {
  requireAccess(locals.user, CIVBOT_TEST_PATH);
  return relay(request, 'GET');
};

export const POST: RequestHandler = async ({ request, locals }) => {
  requireAccess(locals.user, CIVBOT_TEST_PATH);
  return relay(request, 'POST');
};
