import { hkdfSync } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { legacySessionCookieName } from '@civitai/auth';
import { EncryptJWT } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getServerAuthSession } from '~/server/auth/get-server-auth-session';
import { pageRenderAuthContext } from '~/server/auth/page-render-auth-context';
import { checkPreviewAccess } from '~/server/auth/preview-access';
import { resolveAuthGuard } from '~/server/auth/route-guard';
import {
  resolveSettingsBootstrapForRender,
  settingsBootstrapRequest,
} from '~/server/services/settings-bootstrap.service';
import type { SessionUser } from '~/types/session';

/**
 * A signed-in user the preview gate refuses, on a dev-database preview, loading a page.
 *
 * `_app` resolves the render's session through the settings bootstrap, an in-process lookup whose
 * request carries the URL `/api/user/settings`. The API half of the preview gate judged that lookup
 * as an API request and refused it, so the page rendered the user as signed out and sent them to
 * `/login`. `/login` resolves its session from its own page request, which the API gate does not
 * touch, so it saw them signed in and sent them back to the page:
 *
 *   /models -> /login?returnUrl=%2Fmodels -> /models -> ... (ERR_TOO_MANY_REDIRECTS)
 *
 * The expected chain is `/models -> /preview-restricted`, which renders.
 *
 * Each hop below is computed with the functions the real handlers call, in their order:
 * `_app.getInitialProps` (render session from `resolveSettingsBootstrapForRender`, then
 * `resolveAuthGuard`, then `checkPreviewAccess`) and the `/login` page's `getServerSideProps`
 * (session from the page request; signed in -> `returnUrl`). The Flipt client is not initialised in
 * tests, so `checkPreviewAccess` fails closed and the user is refused, as the smoke suite's
 * `restricted` user is. That `_app` takes its render session from `resolveSettingsBootstrapForRender`
 * (called once, with the page request) is pinned by `app-settings-bootstrap.test.ts`.
 */

const HOST = 'pr-1.preview.test';
const RESTRICTED = { id: 103, username: 'restricted', isModerator: false };

// The preview sign-in cookie, keyed by NEXTAUTH_SECRET (the test env's value).
async function previewCookie(user: typeof RESTRICTED) {
  const key = new Uint8Array(
    hkdfSync('sha256', 'test-secret', '', 'NextAuth.js Generated Encryption Key', 32)
  );
  return new EncryptJWT({ sub: String(user.id), user })
    .setProtectedHeader({ alg: 'dir', enc: 'A256GCM' })
    .setIssuedAt()
    .setExpirationTime(Math.floor(Date.now() / 1000) + 3600)
    .encrypt(key);
}

/** A page navigation as Next hands it to `_app` and to `getServerSideProps`. */
function pageRequest(url: string, cookie: string) {
  const name = legacySessionCookieName();
  return {
    url,
    method: 'GET',
    headers: { host: HOST, cookie: `${name}=${cookie}`, 'sec-fetch-mode': 'navigate' },
    cookies: { [name]: cookie },
  } as unknown as IncomingMessage & { cookies: Record<string, string> };
}

const noopRes = { getHeader: () => undefined, setHeader: () => undefined } as never;

/** `_app.getInitialProps`' redirect for a page render, or null when the page renders. */
async function appHop(url: string, cookie: string): Promise<string | null> {
  const path = url.split('?')[0];
  const bootstrap = (await resolveSettingsBootstrapForRender(pageRequest(url, cookie))) as {
    session: { user?: SessionUser } | null;
  };
  const session = bootstrap.session;
  const guard = resolveAuthGuard(path, session, { isProd: false, isPreview: true });
  if (!guard) return null;
  if ('redirect' in guard) return guard.redirect;
  return session?.user && !(await checkPreviewAccess(session.user)) ? '/preview-restricted' : null;
}

/** The `/login` page's `getServerSideProps`: a signed-in viewer goes straight to `returnUrl`. */
async function loginHop(url: string, cookie: string): Promise<string | null> {
  const session = await getServerAuthSession({
    req: pageRequest(url, cookie) as never,
    res: noopRes,
  });
  if (!session?.user) return null; // off to the hub's sign-in: leaves this deploy
  const returnUrl = new URL(url, `https://${HOST}`).searchParams.get('returnUrl') ?? '/';
  return returnUrl.startsWith('/login') ? '/' : returnUrl;
}

/** Follow redirects from `start` the way a browser would, at most `max` hops. */
async function follow(start: string, cookie: string, max = 6): Promise<string[]> {
  const chain = [start];
  let url = start;
  for (let i = 0; i < max; i++) {
    const next = url.startsWith('/login') ? await loginHop(url, cookie) : await appHop(url, cookie);
    if (!next) return chain;
    chain.push(next);
    url = next;
  }
  return chain;
}

function devDatabasePreview() {
  vi.stubEnv('IS_PREVIEW', 'true');
  vi.stubEnv('DATABASE_ENVIRONMENT', 'non-production');
  // The internal origin the bootstrap request is addressed to.
  vi.stubEnv('NEXTAUTH_URL_INTERNAL', 'http://web.internal:3000');
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('a refused signed-in user on a dev-database preview', () => {
  it('is sent from a page to /preview-restricted, which renders (no redirect loop)', async () => {
    devDatabasePreview();
    const cookie = await previewCookie(RESTRICTED);
    expect(await follow('/models', cookie)).toEqual(['/models', '/preview-restricted']);
  });

  it('keeps the session on the render bootstrap for an exempt page', async () => {
    devDatabasePreview();
    const cookie = await previewCookie(RESTRICTED);
    const bootstrap = (await resolveSettingsBootstrapForRender(
      pageRequest('/preview-restricted', cookie)
    )) as { session: { user?: { id?: number } } | null };
    expect(bootstrap.session?.user?.id).toBe(RESTRICTED.id);
  });

  it('still gets no session on a real API request through the same bootstrap request builder', async () => {
    // The page-data endpoints build their session request with `settingsBootstrapRequest`; those
    // are real API requests, so the API gate must still refuse them.
    devDatabasePreview();
    const cookie = await previewCookie(RESTRICTED);
    const session = await getServerAuthSession({
      req: settingsBootstrapRequest(pageRequest('/api/page-data/images/1', cookie)),
      res: noopRes,
    });
    expect(session).toBeNull();
    // Control: the same cookie does resolve, on a request built with the page-render context.
    const rendered = await getServerAuthSession({
      req: settingsBootstrapRequest(pageRequest('/api/page-data/images/1', cookie), {
        context: pageRenderAuthContext(),
      }),
      res: noopRes,
    });
    expect(rendered?.user?.id).toBe(RESTRICTED.id);
  });

  it('is not exempted by a copy of the page-render context', async () => {
    // The exemption is the object `pageRenderAuthContext` built, not anything shaped like it.
    devDatabasePreview();
    const cookie = await previewCookie(RESTRICTED);
    const session = await getServerAuthSession({
      req: settingsBootstrapRequest(pageRequest('/api/page-data/images/1', cookie), {
        context: { ...pageRenderAuthContext() },
      }),
      res: noopRes,
    });
    expect(session).toBeNull();
  });
});
