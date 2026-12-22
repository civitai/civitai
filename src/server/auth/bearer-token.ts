import type { Session } from '~/types/session';
import { sessionClient } from './session-client';
import { SessionUnconfirmedError } from './session-unconfirmed';
import { generateSecretHash } from '~/server/utils/key-generator';
import { dbRead, dbWrite } from '~/server/db/client';
import type { Subject } from '~/server/http/orchestrator/api-key-spend';
import type { BuzzLimit } from '~/server/schema/api-key.schema';
import {
  oauthBuzzLimitReads,
  servedOauthBuzzLimit,
  type OauthBuzzLimitSource,
} from '~/server/auth/oauth-buzz-limit';
import { allowsModeratorWriteKeys, isSystemAccountMeta } from '@civitai/auth';
import { refuseModerationAccountSession } from '~/server/auth/moderation-account';
import { holdsModeratorAccess } from '~/server/auth/moderator-access';
import { isOrchestratorServiceToken } from '~/server/auth/orchestrator-service-token';
import { isPreviewBearerUserAllowed } from '~/server/auth/preview-access';
import { ApiKeyType } from '~/shared/utils/prisma/enums';
import {
  CLIENT_CREDENTIALS_ONLY_SCOPES,
  readApiKeyScope,
  RUNNER_ONLY_SCOPES,
  DELEGATE_ONLY_SCOPES,
  SESSION_EXCHANGE_ONLY_SCOPES,
  TokenScopePresets,
} from '~/shared/constants/token-scope.constants';
import {
  cacheApiKey,
  claimLastUsedWrite,
  readCachedApiKey,
  releaseLastUsedWrite,
  startLookup,
} from './api-key-principal-cache';

export type BearerTokenOptions = {
  /** Accept a client-credentials token; only the catalog endpoints pass this. */
  allowClientCredentialsOnly?: boolean;
  /** Accept a recipe-runner token. Only the runner mint passes this (guard `no-runner-mint-bearer-outside-mint`). */
  allowRunnerMint?: boolean;
  /** Accept a delegate agent token. Only the delegate mint passes this (guard `no-delegate-mint-bearer-outside-mint`). */
  allowDelegateMint?: boolean;
  /**
   * Called when the key was looked up and matched no live key (unknown, expired, revoked, or not a
   * bearer type). Not for a token refused before the lookup, nor for a key that matched and was
   * refused afterwards (its scope, its user). The failed-key throttle passes this
   * (`authenticateRequestBearer`, api-key-auth-throttle.ts).
   */
  onKeyMiss?: () => void;
  /**
   * Leave the key's `lastUsedAt` alone: no claim of the hourly marker, no write. Only an authenticated
   * feed-go parity replay passes this (`authenticateRequestBearer`, feed-go-parity-replay-auth.ts): a
   * copy of a request already answered, which either had no write due (feed-go hands a due one back,
   * `bearer-last-used`) or had it written by feed-go (FEED_GO_BEARER_LAST_USED_WRITE).
   */
  skipLastUsedWrite?: boolean;
};

/**
 * The session user a bearer credential for `userId`, holding `tokenScope`, may act as, or null when
 * the user may not use one: unknown or deleted, banned, a refused moderation account, or a system
 * account with moderator access holding a write scope it has not been allowed, or, on a dev-database
 * preview, a user the preview gate refuses. Every bearer path
 * reads its user through this, so they refuse the same users. Throws {@link SessionUnconfirmedError}
 * when the user could not be read, which is not a refusal.
 */
export async function getBearerTokenUser(
  userId: number,
  tokenScope: bigint
): Promise<NonNullable<Session['user']> | null> {
  const resolved = await sessionClient.resolveSessionUserById(userId);
  if (!resolved.user) {
    if (resolved.reason !== 'none') throw new SessionUnconfirmedError();
    return null;
  }
  const user = resolved.user as NonNullable<Session['user']>;

  // A ban leaves the user row intact (so the cookie session can still show the banned page); every
  // bearer path must refuse it here, as tRPC's isAuthed does.
  if (user.bannedAt) return null;
  // A credential that outlived the memorialization's revoke still resolves to no one.
  if (user.memorialized) return null;
  if (refuseModerationAccountSession(user, 'bearer-token')) return null;
  // A system account with moderator access authenticates with read-only keys only, unless an admin
  // has allowed it write keys. Both are read from the primary, not the session copy, so a grant
  // counts as soon as it lands.
  if (isSystemAccountMeta(user.meta) && (tokenScope & ~TokenScopePresets.ReadOnly) !== 0n) {
    const access = await dbWrite.user.findUnique({
      where: { id: user.id },
      select: { meta: true, isModerator: true, roles: { select: { role: true } } },
    });
    if (
      !access ||
      (!allowsModeratorWriteKeys(access.meta) &&
        (await holdsModeratorAccess({
          isModerator: access.isModerator,
          roles: access.roles.map(({ role }) => role),
        })))
    )
      return null;
  }
  if (!(await isPreviewBearerUserAllowed(user))) return null;
  return user;
}

/** The token of an `Authorization: Bearer <token>` header, or null. */
export function bearerTokenFromHeader(header: unknown): string | null {
  if (typeof header !== 'string') return null;
  return /^Bearer\s+(\S+)$/i.exec(header.trim())?.[1] ?? null;
}

/**
 * The session a bearer credential stands for, or null. A client-credentials token is
 * single-purpose: it resolves to no session unless the caller opts in.
 *
 * A caller holding the request calls `authenticateRequestBearer` (api-key-auth-throttle.ts) instead,
 * which throttles repeated failed keys per client; api-key-auth-throttle.ledger.test.ts pins the
 * callers of this one.
 */
export async function getSessionFromBearerToken(key: string, options: BearerTokenOptions = {}) {
  // A per-provider download token (`<provider>:<secret>`) is accepted by the download route alone
  // and never stands for a session. No API key contains `:`.
  if (key.includes(':')) return null;
  // The orchestrator service token is not an API key; answer as for any unknown key without the
  // lookup.
  if (isOrchestratorServiceToken(key.trim())) return null;
  const token = generateSecretHash(key.trim());

  const now = new Date();
  const lookup = startLookup();
  // Personal and system keys are served from a short-lived Redis copy of this row; see
  // api-key-principal-cache.ts for what may be cached and how a revocation evicts it. A miss, a
  // revoked or expired entry, or any Redis error reads the primary exactly as before.
  const cached = await readCachedApiKey(token, now);
  let apiKey = cached.apiKey;
  if (!apiKey) {
    const row = await dbWrite.apiKey.findFirst({
      where: {
        key: token,
        // Refresh tokens share this table and scope with their access token but are not bearer
        // credentials. Allowlisted so a new key type is refused until deliberately added.
        type: { in: [ApiKeyType.System, ApiKeyType.User, ApiKeyType.Access] },
        OR: [{ expiresAt: { gte: now } }, { expiresAt: null }],
      },
      select: {
        id: true,
        userId: true,
        tokenScope: true,
        tokenScopeWide: true,
        lastUsedAt: true,
        buzzLimit: true,
        clientId: true,
        type: true,
        expiresAt: true,
      },
    });
    // The wide column as a number, so the row is the shape the cache stores (see CachedApiKey).
    apiKey = row && {
      ...row,
      tokenScopeWide: row.tokenScopeWide == null ? null : Number(row.tokenScopeWide),
    };
    if (apiKey && cached.fill) await cacheApiKey(token, apiKey, lookup);
  }
  if (!apiKey) {
    options.onKeyMiss?.();
    return null;
  }
  const tokenScope = readApiKeyScope(apiKey);
  if (!options.allowClientCredentialsOnly && (tokenScope & CLIENT_CREDENTIALS_ONLY_SCOPES) !== 0n) {
    return null;
  }
  if (!options.allowRunnerMint && (tokenScope & RUNNER_ONLY_SCOPES) !== 0n) return null;
  if (!options.allowDelegateMint && (tokenScope & DELEGATE_ONLY_SCOPES) !== 0n) return null;
  if ((tokenScope & SESSION_EXCHANGE_ONLY_SCOPES) !== 0n) return null;

  // Update lastUsedAt (debounced — at most once per hour per key, fire-and-forget)
  if (!options.skipLastUsedWrite && (await claimLastUsedWrite(apiKey, now))) {
    const id = apiKey.id;
    dbWrite.apiKey
      .update({ where: { id }, data: { lastUsedAt: now } })
      .catch(() => releaseLastUsedWrite(id));
  }

  const user = await getBearerTokenUser(apiKey.userId, tokenScope);
  if (!user) return null;

  // OAuth-issued tokens key their subject on clientId (stable across access-token
  // rotations) and read their limit from the user's OauthConsent. Other keys use
  // the ApiKey row's own id and buzzLimit.
  let subject: Subject;
  let buzzLimit: BuzzLimit | null;
  let buzzLimitSource: OauthBuzzLimitSource | null = null;
  if (apiKey.clientId) {
    subject = { type: 'oauth', id: apiKey.clientId };
    const consent = await dbRead.oauthConsent.findUnique({
      where: { userId_clientId: { userId: apiKey.userId, clientId: apiKey.clientId } },
      select: { buzzLimit: true },
    });
    // A consent with no limit gets the default daily cap, behind flag `oauth-default-cap`.
    const served = await servedOauthBuzzLimit(
      (consent?.buzzLimit as BuzzLimit | null) ?? null,
      oauthBuzzLimitReads(apiKey.userId, user)
    );
    buzzLimit = served.limit;
    buzzLimitSource = served.source;
  } else {
    subject = { type: 'apiKey', id: apiKey.id };
    buzzLimit = (apiKey.buzzLimit as BuzzLimit | null) ?? null;
  }

  return {
    user,
    apiKeyId: apiKey.id,
    apiKeyType: apiKey.type,
    subject,
    tokenScope,
    buzzLimit,
    buzzLimitSource,
    // A cached row went through JSON, so its date may be a string.
    expiresAt: apiKey.expiresAt ? new Date(apiKey.expiresAt) : null,
  } as Session & {
    apiKeyId: number;
    apiKeyType: ApiKeyType;
    subject: Subject;
    tokenScope: bigint;
    buzzLimit: BuzzLimit | null;
    /** For an OAuth token, where `buzzLimit` came from; null for other keys or no limit. */
    buzzLimitSource: OauthBuzzLimitSource | null;
    /** When the credential stops being accepted; null for one that never expires. */
    expiresAt: Date | null;
  };
}
