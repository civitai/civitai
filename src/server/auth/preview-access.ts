import type { SessionUser } from '~/types/session';
import { resolveAuthGuard } from '~/server/auth/route-guard';
import { isProd } from '~/env/other';
import { resolveDatabaseEnvironment } from '~/env/database-target';

// Preview-site access check (preview deploys only) — extracted from the former `preview-auth` edge middleware,
// now that auth runs in the Node layer (_app getInitialProps). A user gets in if they're a moderator OR enabled
// in the Flipt `preview-site-access` segment. Plain fetch + a per-pod TTL cache; no Node-only deps.

const FLIPT_URL = process.env.FLIPT_URL;
const FLIPT_CACHE_TTL_MS = 60_000;
// A failed evaluation (timeout, network error, non-2xx) denies, and the denial is reused this long, so
// an unreachable Flipt costs one timeout per user per window rather than one per request.
const FLIPT_FAILURE_TTL_MS = 10_000;
const FLIPT_TIMEOUT_MS = 2_000;
// The entry holds the evaluation itself, so concurrent requests for one user share one fetch.
const fliptCache = new Map<string, { enabled: Promise<boolean | null>; expiresAt: number }>();

type FliptBooleanResponse = { enabled?: boolean };

/** Flipt's answer, or `failed` when there is none (the caller denies either way). */
async function fetchFliptFlag(
  flagKey: string,
  entityId: string,
  context: Record<string, string>
): Promise<{ enabled: boolean | null; failed: boolean }> {
  try {
    const res = await fetch(`${FLIPT_URL}/evaluate/v1/boolean`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ namespaceKey: 'default', flagKey, entityId, context }),
      signal: AbortSignal.timeout(FLIPT_TIMEOUT_MS),
    });
    if (!res.ok) return { enabled: null, failed: true };
    const data = (await res.json()) as FliptBooleanResponse;
    return { enabled: data.enabled ?? null, failed: false };
  } catch {
    // Includes timeout (AbortError) and network errors — fall through to deny.
    return { enabled: null, failed: true };
  }
}

async function evaluateFliptFlag(
  flagKey: string,
  entityId: string,
  context: Record<string, string>
): Promise<boolean | null> {
  if (!FLIPT_URL) return null;

  const cacheKey = `${flagKey}:${entityId}`;
  const cached = fliptCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.enabled;

  const evaluation = fetchFliptFlag(flagKey, entityId, context);
  const entry = {
    enabled: evaluation.then((r) => r.enabled),
    expiresAt: Date.now() + FLIPT_CACHE_TTL_MS,
  };
  fliptCache.set(cacheKey, entry);
  const { enabled, failed } = await evaluation;
  if (failed) entry.expiresAt = Date.now() + FLIPT_FAILURE_TTL_MS;
  return enabled;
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

type PreviewGateSession = { user?: SessionUser | null } | null | undefined;
type PreviewGateDeps = {
  env?: NodeJS.ProcessEnv;
  checkAccess?: (user: SessionUser) => Promise<boolean>;
};

/**
 * Where the API gate applies: a preview deploy whose database is explicitly a non-production one
 * (`DATABASE_ENVIRONMENT=non-production`, the same signal the preview sign-in cookie requires). A preview
 * that serves the production database, or one that does not say, is not gated on the API. The page gate
 * (`resolveAuthGuard`, on `IS_PREVIEW` alone) is unchanged. Read at call time.
 */
export function isDevDatabasePreview(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.IS_PREVIEW === 'true' && resolveDatabaseEnvironment(env) === 'non-production';
}

/**
 * The page gate's decision (`resolveAuthGuard` + `checkPreviewAccess`) for an API request, so pages and
 * API cannot drift: a signed-out request is refused (the page gate sends it to sign in), a signed-in
 * non-moderator needs the access check, and the gate's exemptions (`isPreviewGateExempt`) apply
 * unchanged. Outside a dev-database preview, always true.
 */
export async function isPreviewApiAllowed(
  path: string,
  session: PreviewGateSession,
  { env = process.env, checkAccess = checkPreviewAccess }: PreviewGateDeps = {}
): Promise<boolean> {
  if (!isDevDatabasePreview(env)) return true;
  const guard = resolveAuthGuard(path, session, { isProd, isPreview: true });
  if (!guard) return true;
  if ('needsPreviewCheck' in guard && session?.user) return checkAccess(session.user);
  return false;
}

/**
 * The same decision for a bearer credential's user, which carries no request path: outside a
 * dev-database preview always true, else the access check. Every bearer path reads its user through
 * `getBearerTokenUser`, which applies this.
 */
export async function isPreviewBearerUserAllowed(
  user: SessionUser,
  { env = process.env, checkAccess = checkPreviewAccess }: PreviewGateDeps = {}
): Promise<boolean> {
  if (!isDevDatabasePreview(env)) return true;
  return checkAccess(user);
}
