// Reads process.env rather than ~/env/server so publish-request.service keeps the validated env
// out of its static import graph. The schema still validates APP_BLOCKS_CALLBACK_BASE_URL at boot.

export type BlocksCallbackRoute = 'git-push' | 'build-callback' | 'review-build-callback';

function routeUrl(base: string, route: BlocksCallbackRoute): string {
  return `${base.replace(/\/$/, '')}/api/internal/blocks/${route}`;
}

function publicBase(): string {
  return process.env.NEXTAUTH_URL ?? '';
}

// A PR preview can inherit configuration from another deployment, and its callbacks must reach
// the preview itself, so it always uses its own public host.
function internalBase(): string | undefined {
  if (process.env.NEXT_PUBLIC_IS_PR_PREVIEW === 'true') return undefined;
  return process.env.APP_BLOCKS_CALLBACK_BASE_URL || undefined;
}

/** The URL a platform service (Forgejo, Tekton) calls back into this app on. */
export function blocksCallbackUrl(route: BlocksCallbackRoute): string {
  return routeUrl(internalBase() ?? publicBase(), route);
}

/**
 * Every URL this deployment may have registered for `route`: the current one and the public one it
 * replaces. Lets a re-registration remove this deployment's earlier hook without touching hooks
 * another deployment registered.
 */
export function ownBlocksCallbackUrls(route: BlocksCallbackRoute): string[] {
  const urls = [blocksCallbackUrl(route), routeUrl(publicBase(), route)];
  return [...new Set(urls)];
}
