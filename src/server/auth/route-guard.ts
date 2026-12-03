// Page-level auth route guards, moved off the edge middleware (the thin hub civ-token can't resolve the full
// user in the edge runtime). Pure decision function so it's unit-testable; the side effects (the redirect + the
// async preview Flipt check) stay in the caller (_app getInitialProps).

type GuardSession = { user?: { isModerator?: boolean | null } | null } | null | undefined;

export type AuthGuardResult =
  | { redirect: string } // redirect the request here
  | { needsPreviewCheck: true } // logged-in non-mod on a preview deploy → caller runs the Flipt check
  | null; // allowed

/**
 * Paths the preview gate never refuses, for pages and API requests alike: the sign-in pages, the
 * restricted-access page, the two auth API routes that read the session while signing in or out
 * (`/api/auth/session`, polled by every page including these, and `/api/auth/post-login`, the sign-in
 * landing), and the two same-origin beacons every page sends while signed out (the client error
 * reporter and the page-view ping). Both beacons are write-only and return no user data, so exempting
 * them serves nothing. Auth routes that read no session (callback, authorize, logout, …) need no exemption.
 */
const PREVIEW_GATE_EXEMPT_API = new Set([
  '/api/auth/session',
  '/api/auth/post-login',
  '/api/application-error',
  '/api/internal/ping',
]);

export function isPreviewGateExempt(path: string): boolean {
  return (
    path.startsWith('/login') || path === '/preview-restricted' || PREVIEW_GATE_EXEMPT_API.has(path)
  );
}

export function resolveAuthGuard(
  path: string,
  session: GuardSession,
  env: { isProd: boolean; isPreview: boolean }
): AuthGuardResult {
  const isModerator = !!session?.user?.isModerator;
  const isLoggedIn = !!session?.user;
  const loginRedirect = `/login?returnUrl=${encodeURIComponent(path)}`;

  // /moderator (always) + /testing (prod only) require a moderator. Login can't grant
  // the missing permission and would loop back here, so an authed-but-unauthorized user is sent home instead.
  if (
    (path.startsWith('/moderator') && !isModerator) ||
    (path.startsWith('/testing') && env.isProd && !isModerator)
  ) {
    return { redirect: isLoggedIn ? '/' : loginRedirect };
  }

  // Preview deploys gate every page behind login + the moderator/testers allowlist. The async Flipt check for a
  // logged-in non-moderator is deferred to the caller via `needsPreviewCheck`. API requests:
  // `isPreviewApiAllowed` (dev-database previews only).
  if (env.isPreview && !isPreviewGateExempt(path)) {
    if (!isLoggedIn) return { redirect: loginRedirect };
    if (!isModerator) return { needsPreviewCheck: true };
  }

  return null;
}
