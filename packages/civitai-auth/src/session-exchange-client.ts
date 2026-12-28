import { decodeJwt, type JWTPayload } from 'jose';
import { hubFetch } from './hub';
import { clientBasicAuth } from './service-token';

const TOKEN_EXCHANGE_GRANT = 'urn:ietf:params:oauth:grant-type:token-exchange';
const SESSION_TOKEN_TYPE = 'urn:civitai:token-type:session';
const ACCESS_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:access_token';
// An OAuth error code as RFC 6749 spells them; anything else in the body is not repeated.
const ERROR_CODE_RE = /^[a-z_]{1,40}$/;

export interface ExchangeSessionInput {
  clientId: string;
  clientSecret: string;
  /** The user's hub session token, as the spoke's guard verified it. */
  sessionToken: string;
  /** The session resource registered on the hub; it becomes the token's `aud`. */
  resource: string;
  /** The one image the token may act on. */
  imageId: number;
  signal?: AbortSignal;
}

/**
 * Why the hub minted no token. `code` is the OAuth `error` the hub answered, or null when it gave none
 * (no answer, or a body that is not one). The message names only the code or the status.
 */
export class SessionExchangeError extends Error {
  constructor(readonly code: string | null, readonly status: number | null) {
    super(`hub session exchange refused: ${code ?? status ?? 'no answer'}`);
    this.name = 'SessionExchangeError';
  }
}

/**
 * Exchanges a user's hub session for a short-lived token for one session resource and one image (RFC
 * 8693, `subject_token_type` `urn:civitai:token-type:session`), authenticating as a confidential client.
 * Returns the token and its claims, decoded but not verified. Mint one per write: the resource accepts
 * each token once.
 */
export async function exchangeSessionToken({
  clientId,
  clientSecret,
  sessionToken,
  resource,
  imageId,
  signal,
}: ExchangeSessionInput): Promise<{ accessToken: string; claims: JWTPayload }> {
  let res: Response;
  try {
    res = await hubFetch('/api/auth/oauth/token', {
      signal,
      method: 'POST',
      redirect: 'error',
      headers: {
        authorization: clientBasicAuth(clientId, clientSecret),
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        grant_type: TOKEN_EXCHANGE_GRANT,
        subject_token: sessionToken,
        subject_token_type: SESSION_TOKEN_TYPE,
        requested_token_type: ACCESS_TOKEN_TYPE,
        resource,
        image_id: String(imageId),
      }),
    });
  } catch {
    // Not the cause: a fetch error can carry the request, and the request carries the session.
    throw new SessionExchangeError(null, null);
  }
  const body: unknown = await res.json().catch(() => null);
  const field = (key: string) =>
    body && typeof body === 'object' ? (body as Record<string, unknown>)[key] : undefined;
  if (!res.ok) {
    const error = field('error');
    throw new SessionExchangeError(
      typeof error === 'string' && ERROR_CODE_RE.test(error) ? error : null,
      res.status
    );
  }
  const accessToken = field('access_token');
  if (typeof accessToken !== 'string' || !accessToken) {
    throw new SessionExchangeError(null, res.status);
  }
  // Decoded, not verified: the resource verifies it. The caller checks it names what it asked for.
  let claims: JWTPayload;
  try {
    claims = decodeJwt(accessToken);
  } catch {
    throw new SessionExchangeError(null, res.status);
  }
  return { accessToken, claims };
}
