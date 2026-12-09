import { ApiKeyType } from '~/shared/utils/prisma/enums';
import { recordApiKeyClientAccount } from './api-key-client-accounts';
import { checkApiKeyFromRejectedClient } from './privileged-route-rejections';

/** The fields of a bearer session (`getSessionFromBearerToken`) this hook reads. */
type BearerSessionLike = {
  user?: { id: number } | null;
  apiKeyId?: number | null;
  apiKeyType?: ApiKeyType | null;
  subject?: { type: string } | null;
} | null;

/**
 * THE hook for a successful personal-API-key authentication: every place that resolves a bearer
 * credential to a session calls this with the request and the session (or null). It runs the
 * API-key client signals (api-key-client-accounts.ts, privileged-route-rejections.ts) for a personal
 * key and ignores anything else — no session, a system key, an OAuth token. Signals only: nothing is
 * refused.
 *
 * Not awaited and never throws, so it cannot delay or change an authentication. Calling it twice for
 * one request (a wrapper that resolves the key, then a handler that resolves it again) reports
 * nothing twice: each signal reports at most once per address (and key) per window.
 *
 * Callers: `resolveSession` (get-server-auth-session.ts), the moderator endpoint's own bearer lookup
 * (moderator-endpoint.ts) and `withBlockScope`'s hub-token lookup (block-scope.middleware.ts).
 */
export function recordPersonalApiKeyAuthentication(req: unknown, session: BearerSessionLike): void {
  if (
    !session?.user ||
    session.apiKeyType !== ApiKeyType.User ||
    session.subject?.type !== 'apiKey' ||
    typeof session.apiKeyId !== 'number'
  )
    return;
  const credential = { userId: session.user.id, apiKeyId: session.apiKeyId };
  void recordApiKeyClientAccount(req, credential);
  void checkApiKeyFromRejectedClient(req, credential);
}
