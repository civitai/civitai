import type { NextApiRequest, NextApiResponse } from 'next';
import {
  APP_BLOCKS_AUTHOR_CREDENTIAL_REFUSED,
  appBlocksAuthorCredentialRefusal,
  isAppBlocksAuthorOauthToken,
  isFullScopeUserKey,
  mayAuthorAppBlocks,
  type BearerCredential,
} from '~/server/auth/full-user-credential';
import { requestCarriesQueryToken } from '~/server/utils/request-query-token';

export type CredentialContext = BearerCredential & { apiKeyId?: number | null };

/**
 * True when the request was authenticated by a browser session, or by a bearer credential `accept`
 * passes. Any non-empty `?token=` is refused.
 *
 * Reads `req.context`, so it must run after `getServerAuthSession`. Any sign of a bearer
 * credential — the header or a context field — counts as one, so a request whose context was not
 * populated is refused rather than treated as a session.
 */
export function isSessionOrAcceptedBearer(
  req: NextApiRequest,
  accept: (context: CredentialContext | undefined) => boolean
): boolean {
  if (requestCarriesQueryToken(req)) return false;

  const context = (req as NextApiRequest & { context?: CredentialContext }).context;
  const presentedBearer =
    !!req.headers?.authorization ||
    context?.apiKeyId != null ||
    context?.apiKeyType != null ||
    context?.subject != null ||
    context?.tokenScope != null;
  if (!presentedBearer) return true;

  return accept(context);
}

/** A browser session, or a bearer credential `isFullScopeUserKey` accepts. */
export const isFullScopeSession = (req: NextApiRequest) =>
  isSessionOrAcceptedBearer(req, isFullScopeUserKey);

export const FULL_SCOPE_SESSION_REQUIRED =
  'This action requires a signed-in session or a full-access personal API key';

/** Sends a 403 and returns false unless `isFullScopeSession(req)`. */
export function requireFullScopeSession(req: NextApiRequest, res: NextApiResponse): boolean {
  if (isFullScopeSession(req)) return true;
  res.status(403).json({ error: FULL_SCOPE_SESSION_REQUIRED });
  return false;
}

/**
 * The REST side of the App Blocks author credential rule (`appBlocksAuthorCredentialRefusal`, the
 * one place it is decided): sends a 403 `{ message }` and returns false unless `credential` is a
 * session or the `civitai login` token. `credential` is the resolved bearer session (a bearer-only
 * route) or `req.context` (a route that also takes the session cookie; pass `req` too so the
 * header and `?token=` are judged as `isSessionOrAcceptedBearer` judges them).
 */
export function respondUnlessAppBlocksAuthorCredential(
  res: NextApiResponse,
  credential: CredentialContext | null | undefined,
  req?: NextApiRequest
): boolean {
  const allowed = req
    ? isSessionOrAcceptedBearer(req, (context) => !!context && isAppBlocksAuthorOauthToken(context))
    : !!credential && mayAuthorAppBlocks(credential);
  if (allowed) return true;
  res.status(403).json({
    message:
      (credential && appBlocksAuthorCredentialRefusal(credential)) ??
      APP_BLOCKS_AUTHOR_CREDENTIAL_REFUSED,
  });
  return false;
}
