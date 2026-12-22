import { json, type RequestHandler } from '@sveltejs/kit';
import { TokenScope } from '@civitai/auth/token-scope';
import { generateSecretHash } from '@civitai/auth/secret-hash';
import { db } from '$lib/server/db/db';
import { isMemorializedFlags } from '@civitai/shared/memorial';
import { getOrProduceSessionUser } from '$lib/server/auth/session-producer';
import {
  markSessionUnconfirmed,
  nullOrMismatch,
  SessionUserMismatchError,
} from '$lib/server/auth/session-user-check';
import {
  apiKeyRowScope,
  carriesClientCredentialsOnlyScope,
  hasScope,
} from '$lib/server/oauth/scope';
import { setWildcardCors } from '$lib/server/oauth/http';

// GET /api/auth/oauth/userinfo — OIDC UserInfo (OIDC Core §5.1). Ported from
// src/pages/api/auth/oauth/userinfo.ts; the hub validates the Bearer token directly against ApiKey
// (same SHA512 hash as the main app's bearer path) instead of getSessionFromBearerToken, then resolves
// the rich user from the shared session cache. Gated on the UserRead scope bit.

export const OPTIONS: RequestHandler = () => {
  const headers = new Headers();
  setWildcardCors(headers, 'GET, POST');
  return new Response(null, { status: 204, headers });
};

const userinfo: RequestHandler = async ({ request }) => {
  const headers = new Headers();
  setWildcardCors(headers, 'GET, POST');

  const auth = request.headers.get('authorization');
  if (!auth?.startsWith('Bearer ')) {
    return json(
      { error: 'invalid_token', error_description: 'Missing bearer token' },
      { status: 401, headers }
    );
  }

  const hash = generateSecretHash(auth.slice(7));
  const now = new Date();
  const apiKey = await db
    .selectFrom('ApiKey')
    .innerJoin('User', 'User.id', 'ApiKey.userId')
    .select(['ApiKey.userId', 'ApiKey.tokenScope', 'ApiKey.tokenScopeWide', 'User.flags'])
    .where('ApiKey.key', '=', hash)
    .where('ApiKey.type', '=', 'Access')
    .where((eb) => eb.or([eb('ApiKey.expiresAt', '>=', now), eb('ApiKey.expiresAt', 'is', null)]))
    // A banned or deleted owner's token reads as invalid, as at introspection. The session user is cached
    // for hours, so it can't be relied on to notice a deletion.
    .where('User.deletedAt', 'is', null)
    .where('User.bannedAt', 'is', null)
    .executeTakeFirst();

  const tokenScope = apiKey ? apiKeyRowScope(apiKey) : null;
  // A client-credentials token is single-purpose: it identifies no user here.
  if (
    !apiKey ||
    tokenScope === null ||
    isMemorializedFlags(apiKey.flags) ||
    carriesClientCredentialsOnlyScope(tokenScope)
  ) {
    return json(
      { error: 'invalid_token', error_description: 'Invalid or expired token' },
      { status: 401, headers }
    );
  }

  // Requires UserRead (fail-safe: deny if the bit is missing).
  if (!hasScope(tokenScope, TokenScope.UserRead)) {
    return json(
      { error: 'insufficient_scope', error_description: 'Token does not have UserRead scope' },
      { status: 403, headers }
    );
  }

  const user = await getOrProduceSessionUser(apiKey.userId).catch(nullOrMismatch);
  if (user instanceof SessionUserMismatchError) {
    markSessionUnconfirmed();
    return json(
      { error: 'temporarily_unavailable', error_description: 'Try again' },
      { status: 503, headers }
    );
  }
  if (!user) {
    return json(
      { error: 'invalid_token', error_description: 'Invalid or expired token' },
      { status: 401, headers }
    );
  }

  // Role-related claims. `roles` are the generic UserRole grants (e.g. "tester"); moderator/tier come from the
  // cached session user. Released under the same UserRead scope as the rest of the profile.
  const roleRows = await db
    .selectFrom('UserRole')
    .select('role')
    .where('userId', '=', user.id)
    .execute();
  const roles = roleRows.map((r) => r.role);

  // `name`/`preferred_username` intentionally mirror the username rather than the display name — the
  // display name is provider-ingested PII we don't hand to third-party apps. email/email_verified are
  // released under the same UserRead scope (the consent "Read profile & settings" permission).
  return json(
    {
      sub: user.id.toString(),
      id: user.id,
      username: user.username,
      preferred_username: user.username ?? undefined,
      name: user.username ?? undefined,
      picture: user.image ?? undefined,
      image: user.image,
      roles,
      isModerator: !!user.isModerator,
      tier: user.tier ?? undefined,
      ...(user.email ? { email: user.email, email_verified: !!user.emailVerified } : {}),
    },
    { headers }
  );
};

export const GET = userinfo;
export const POST = userinfo;
