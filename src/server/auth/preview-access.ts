import type { SessionUser } from '~/types/session';
import { resolveAuthGuard } from '~/server/auth/route-guard';

// Preview-site access check (preview deploys only) — extracted from the former `preview-auth` edge middleware,
// now that auth runs in the Node layer (_app getInitialProps). A user gets in if they're a moderator OR enabled
// in the Flipt `preview-site-access` segment. Plain fetch + a per-pod TTL cache; no Node-only deps.

const FLIPT_URL = process.env.FLIPT_URL;
const FLIPT_CACHE_TTL_MS = 60_000;
const FLIPT_TIMEOUT_MS = 2_000;
const fliptCache = new Map<string, { enabled: boolean | null; expiresAt: number }>();

type FliptBooleanResponse = { enabled?: boolean };

async function evaluateFliptFlag(
  flagKey: string,
  entityId: string,
  context: Record<string, string>
): Promise<boolean | null> {
  if (!FLIPT_URL) return null;

  const cacheKey = `${flagKey}:${entityId}`;
  const now = Date.now();
  const cached = fliptCache.get(cacheKey);
  if (cached && cached.expiresAt > now) return cached.enabled;

  try {
    const res = await fetch(`${FLIPT_URL}/evaluate/v1/boolean`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ namespaceKey: 'default', flagKey, entityId, context }),
      signal: AbortSignal.timeout(FLIPT_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as FliptBooleanResponse;
    const enabled = data.enabled ?? null;
    fliptCache.set(cacheKey, { enabled, expiresAt: now + FLIPT_CACHE_TTL_MS });
    return enabled;
  } catch {
    // Includes timeout (AbortError) and network errors — fall through to deny.
    return null;
  }
}

/** True if the user may access a preview deploy: moderators always; otherwise the Flipt testers segment. */
export async function checkPreviewAccess(user: SessionUser): Promise<boolean> {
  if (user.isModerator) return true;
  const hasAccess = await evaluateFliptFlag('preview-site-access', String(user.id), {
    userId: String(user.id),
    isModerator: String(!!user.isModerator),
    tier: user.tier ?? 'free',
    isLoggedIn: 'true',
  });
  return !!hasAccess;
}

type PreviewGateEnv = { isProd: boolean; isPreview: boolean };
type PreviewGateSession = { user?: SessionUser | null } | null | undefined;

/**
 * The page gate's decision (`resolveAuthGuard` + `checkPreviewAccess`) for an API request, so pages and
 * API cannot drift. A signed-in user the page gate would send to `/preview-restricted` is refused; its
 * exemptions (`isPreviewGateExempt`) apply unchanged. A request with no session is not refused here:
 * the page gate's answer for it is the sign-in redirect, and the API it needs to sign in (and the
 * public API any signed-out visitor gets) must keep answering. Outside a preview, always true.
 */
export async function isPreviewApiAllowed(
  path: string,
  session: PreviewGateSession,
  env: PreviewGateEnv,
  checkAccess: (user: SessionUser) => Promise<boolean> = checkPreviewAccess
): Promise<boolean> {
  const user = session?.user;
  if (!user) return true;
  const guard = resolveAuthGuard(path, session, env);
  if (!guard) return true;
  if ('needsPreviewCheck' in guard) return checkAccess(user);
  return false;
}
