import type { NextApiRequest, NextApiResponse } from 'next';
import type { SessionUser } from '~/types/session';

import { getRequestCredential } from '~/server/auth/request-credential';
import { logToAxiom, safeError } from '~/server/logging/client';
import { getAccountStanding } from '~/server/services/account-standing.service';
import { readApiKeyBuzzLimit } from '~/server/services/api-key.service';
import { AuthedEndpoint } from '~/server/utils/endpoint-helpers';
import { hasScope, TokenScope } from '~/shared/constants/token-scope.constants';
import { isMemberSessionTier } from '~/shared/utils/buzz-membership';
import { ApiKeyType } from '~/shared/utils/prisma/enums';

/**
 * Internal: the orchestrator reads it, so keep it out of the public API docs. `generator` relies on
 * System keys being created only for our own servers: getOrchestratorToken here, and the same
 * `generation-token` key in apps/training-studio and apps/quant-studio.
 */
type TokenSource = 'generator' | 'apiKey' | 'oauth';

function tokenSourceOf(req: NextApiRequest, subject: { type: 'apiKey' | 'oauth' }): TokenSource {
  if (subject.type === 'oauth') return 'oauth';
  return getRequestCredential(req).apiKeyType === ApiKeyType.System ? 'generator' : 'apiKey';
}

// Note: App Blocks do NOT call /api/v1/me directly. Layering withBlockScope
// over AuthedEndpoint would dead-code the block-token path (the inner
// session check 401s before block claims do anything). Blocks use the
// dedicated /api/v1/blocks/me route which is built on top of withBlockScope.
export default AuthedEndpoint(
  async function handler(req: NextApiRequest, res: NextApiResponse, user: SessionUser) {
    const context = (req as any).context ?? {};
    const tokenScope: bigint | undefined = context.tokenScope;
    const subject = context.subject ?? null;
    let buzzLimit = context.buzzLimit ?? null;
    // An API key's limit is re-read from the primary rather than taken from the bearer lookup, whose
    // row may come from a short-lived cache: the orchestrator caches what this returns, and a lowered
    // limit must not be handed out stale. (OAuth subjects already read their consent row per request.)
    if (subject?.type === 'apiKey') {
      const current = await readApiKeyBuzzLimit(subject.id);
      if (current === undefined) return res.status(401).json({ error: 'Unauthorized' });
      buzzLimit = current;
    }

    // The stored standing, not only the session's copy, which can predate a mute or ban. On a failed
    // read, the session's copy, logged like `isAccountMuted`.
    const standing = await getAccountStanding(user.id).catch((error) => {
      Promise.resolve()
        .then(() =>
          logToAxiom({
            name: 'account-standing.cache-read-failed',
            type: 'error',
            userId: user.id,
            error: safeError(error),
          })
        )
        .catch(() => undefined);
      return null;
    });
    const banned = !!user.bannedAt || !!standing?.banned;
    const muted = !!user.muted || !!standing?.muted;

    const status = banned ? 'banned' : muted ? 'muted' : 'active';
    // A credential with no scope bits identifies its user and nothing more.
    if (subject !== null && tokenScope === TokenScope.None)
      return res.send({
        id: user.id,
        username: user.username,
        image: user.image ?? null,
        status,
        tokenScope: Number(tokenScope),
        subject,
      });

    // Release email and moderator status for session auth (no token) or when the
    // token carries the UserRead scope — same gate the OIDC userinfo endpoint uses.
    const canReadProfile = subject === null || hasScope(tokenScope ?? 0n, TokenScope.UserRead);

    res.send({
      id: user.id,
      username: user.username,
      tier: user.tier,
      status,
      isMember: isMemberSessionTier(user.tier),
      subscriptions: Object.keys(user.subscriptions ?? {}),
      // Never `false`: a non-moderator must look identical to a caller the gate withheld it from.
      ...(canReadProfile && user.isModerator ? { isModerator: true } : {}),
      ...(canReadProfile && user.email
        ? { email: user.email, emailVerified: !!user.emailVerified }
        : {}),
      // Token-specific fields (only present when auth is via API key/OAuth token).
      // `subject` carries the (type, id) pair the orchestrator buckets spend by.
      // For OAuth-issued tokens the id is the clientId (stable across refresh
      // rotations); for User-type keys it's the ApiKey row id.
      ...(subject !== null
        ? {
            tokenScope: tokenScope == null ? tokenScope : Number(tokenScope),
            buzzLimit,
            subject,
            tokenSource: tokenSourceOf(req, subject),
          }
        : {}),
    });
  },
  ['GET'],
  { allowBanned: true, scope: 'anyScope' }
);
