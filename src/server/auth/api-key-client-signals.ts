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
 * Run the API-key client signals (api-key-client-accounts.ts, privileged-route-rejections.ts) after a
 * bearer lookup, with the request and the session it resolved (or null). Only a personal API key
 * reports; anything else — no session, a system key, an OAuth token — is ignored. Signals only:
 * nothing is refused.
 *
 * Called after personal-key bearer lookups. A caller that resolves a key elsewhere without calling
 * it does not report.
 *
 * Not awaited and never throws, so it cannot delay or change an authentication. Two calls for one
 * request report nothing twice: each signal reports at most once per address (and key) per window.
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
