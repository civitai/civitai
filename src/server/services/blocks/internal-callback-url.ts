// Reads process.env rather than ~/env/server so publish-request.service keeps the validated env
// out of its static import graph. The schema still validates APP_BLOCKS_BUILD_CALLBACK_BASE_URL at boot.

export type BuildCallbackRoute = 'build-callback' | 'review-build-callback';

function routeUrl(base: string, route: string): string {
  return `${base.replace(/\/$/, '')}/api/internal/blocks/${route}`;
}

function publicBase(): string {
  return process.env.NEXTAUTH_URL ?? '';
}

// A PR preview can inherit configuration from another deployment, and its callbacks must reach
// the preview itself, so it always uses its own public host.
function internalBuildCallbackBase(): string | undefined {
  if (process.env.NEXT_PUBLIC_IS_PR_PREVIEW === 'true') return undefined;
  return process.env.APP_BLOCKS_BUILD_CALLBACK_BASE_URL || undefined;
}

/** The URL a build pipeline calls back into this app on when a build finishes. */
export function buildCallbackUrl(route: BuildCallbackRoute): string {
  return routeUrl(internalBuildCallbackBase() ?? publicBase(), route);
}

/**
 * The URL Forgejo delivers push webhooks to. Always the public base: the webhook is signed, and
 * Forgejo is only allowed to call public hosts.
 */
export function gitPushWebhookUrl(): string {
  return routeUrl(publicBase(), 'git-push');
}
