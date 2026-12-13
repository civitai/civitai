import { ApiKeyType } from '~/shared/utils/prisma/enums';
import { recordApiKeyClientAccount } from './api-key-client-accounts';
import { recordPersonalKeyAuth } from './personal-key-auth-metrics';
import { checkApiKeyFromRejectedClient } from './privileged-route-rejections';
import type { RequestBearerCredential } from './request-bearer-token';
import { isAuthenticatedParityReplay } from './feed-go-parity-replay-auth';

/** The fields of a bearer session (`getSessionFromBearerToken`) this hook reads. */
type BearerSessionLike = {
  user?: { id: number } | null;
  apiKeyId?: number | null;
  apiKeyType?: ApiKeyType | null;
  subject?: { type: string } | null;
} | null;

/**
 * Run the API-key client signals (api-key-client-accounts.ts, privileged-route-rejections.ts) and the
 * personal-key auth metrics (personal-key-auth-metrics.ts) after a bearer lookup, with the request and
 * the session it resolved (or null). `credential` is the token and transport the caller read, when it
 * read them with readRequestBearerCredential; without it the metrics read the request. Only a personal
 * API key reports; anything else — no session, a system key, an OAuth token — is ignored. Signals only:
 * nothing is refused.
 *
 * Called after personal-key bearer lookups. A caller that resolves a key elsewhere without calling
 * it does not report.
 *
 * Not awaited and never throws, so it cannot delay or change an authentication. Two calls for one
 * request report nothing twice: each signal reports at most once per address (and key) per window, and
 * the metrics count a request once.
 */
export function recordPersonalApiKeyAuthentication(
  req: unknown,
  session: BearerSessionLike,
  credential?: RequestBearerCredential
): void {
  // An authenticated feed-go parity replay (feed-go-parity-replay-auth.ts) records no signal: a record of
  // the sampled replays alone would be partial and misleading (feed-go records the requests it serves
  // only with FEED_GO_RECORD_API_KEY_CLIENT_SIGNAL, which production leaves off).
  if (isAuthenticatedParityReplay(req)) return;
  if (
    !session?.user ||
    session.apiKeyType !== ApiKeyType.User ||
    session.subject?.type !== 'apiKey' ||
    typeof session.apiKeyId !== 'number'
  )
    return;
  const who = { userId: session.user.id, apiKeyId: session.apiKeyId };
  void recordApiKeyClientAccount(req, who);
  void checkApiKeyFromRejectedClient(req, who);
  recordPersonalKeyAuth(req, who, credential);
}
