import type { SessionUser } from '~/types/session';
import { resolveAuthGuard } from '~/server/auth/route-guard';
import { isProd } from '~/env/other';
import { resolveDatabaseEnvironment } from '~/env/database-target';
import { isFliptOnForTesters } from '~/server/flipt/tester-segment';

/**
 * True if the user may access a preview deploy: moderators always; otherwise the Flipt
 * `preview-site-access` flag, whose rollout is the `testers` segment (userId / isModerator). Fails
 * closed: an uninitialised Flipt client or an evaluation error reads as no access.
 */
export function checkPreviewAccess(user: SessionUser): Promise<boolean> {
  return isFliptOnForTesters('preview-site-access', user);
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
 * The page gate's decision (`resolveAuthGuard` + `checkPreviewAccess`) for an API request: signed-out
 * is refused, a signed-in non-moderator needs the access check, `isPreviewGateExempt` paths pass.
 * Always true outside a dev-database preview.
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
 * dev-database preview always true, else the access check.
 */
export async function isPreviewBearerUserAllowed(
  user: SessionUser,
  { env = process.env, checkAccess = checkPreviewAccess }: PreviewGateDeps = {}
): Promise<boolean> {
  if (!isDevDatabasePreview(env)) return true;
  return checkAccess(user);
}
