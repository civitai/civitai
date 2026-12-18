import type { Handle, ServerInit } from '@sveltejs/kit';
import { building, dev } from '$app/environment';
import {
  isFollowableRequest,
  isNavigationRequest,
  spokeFollowResponse,
  spokeForbiddenResponse,
  spokeReauthResponse,
  spokeSwitchAccountUrl,
  spokeUnavailableResponse,
  withSetCookies,
  type SessionUser,
} from '@civitai/auth';
import { guard, isRevoked } from '$lib/server/auth';
import { isQuantStudioAllowed } from '$lib/server/flipt';
import { notAvailablePage } from '$lib/server/not-available-page';

// Local UI preview without an auth hub: on by default in `vite dev`, off with QUANT_STUDIO_DEV_LOGIN=0.
// `dev` is false in the built server, so this is dead code in production.
const DEV_LOGIN = dev && process.env.QUANT_STUDIO_DEV_LOGIN !== '0';
const DEV_USER = { id: 0, username: 'dev-preview', isModerator: true } as unknown as SessionUser;

export const init: ServerInit = async () => {
  if (!building && !DEV_LOGIN) await isRevoked.warm();
};

// Resolve without a session: the prerendered favicon, the health probe, and the sign-in and logout routes.
const PUBLIC_PATHS = new Set([
  '/favicon.svg',
  '/logout',
  '/api/health',
  '/api/auth/authorize',
  '/api/auth/callback',
]);

const FORBIDDEN_REDIRECT = 'https://civitai.com';

export const handle: Handle = async ({ event, resolve }) => {
  if (PUBLIC_PATHS.has(event.url.pathname)) return resolve(event);

  if (DEV_LOGIN) {
    event.locals.user = DEV_USER;
    event.locals.devPreview = true;
    return resolve(event);
  }

  const result = await guard.check(event.request.headers.get('cookie') ?? '', event.url.href, {
    navigation: isNavigationRequest(event.request),
    document: isFollowableRequest(event.request),
  });

  switch (result.status) {
    case 'ok':
      break;
    case 'follow':
      return spokeFollowResponse(result);
    case 'unavailable':
      return spokeUnavailableResponse();
    case 'login':
      return new Response(null, { status: 302, headers: { location: result.redirect } });
    case 'reauth':
      return spokeReauthResponse(result.authorize);
    case 'forbidden':
      return spokeForbiddenResponse(event.request, {
        appName: 'Quant Studio',
        username: result.user.username,
        backUrl: FORBIDDEN_REDIRECT,
      });
    default: {
      const unhandled: never = result;
      return unhandled;
    }
  }

  if (!(await isQuantStudioAllowed(result.user))) {
    return withSetCookies(
      event.url.pathname.startsWith('/api/')
        ? Response.json({ message: "Quant Studio isn't available yet." }, { status: 403 })
        : notAvailablePage({
            username: result.user.username ?? undefined,
            // The helper needs an absolute URL; href is origin + pathname + search.
            switchUrl: spokeSwitchAccountUrl(event.url.href),
          }),
      result.setCookies
    );
  }

  event.locals.user = result.user;
  return withSetCookies(await resolve(event), result.setCookies);
};
