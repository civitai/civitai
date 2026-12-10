import {
  canonicalRequest,
  signRequest,
  SIGNATURE_WINDOW_SECONDS,
  verifySignedRequest,
  type SignedRequestResult,
} from '@civitai/shared/request-signing';

/**
 * Request signing for `/api/internal/app-hibernation/*`, the routes the sandbox service calls, in the
 * scheme of `@civitai/shared/request-signing`.
 *
 * The caller sends two headers:
 *   x-hibernation-timestamp  unix seconds
 *   x-hibernation-signature  `v1=` + hex HMAC-SHA256(secret, canonical string)
 * and the canonical string is
 *   v1 \n METHOD \n PATH \n TIMESTAMP \n hex sha256(raw body)
 * PATH is the route's own path (no query), so a signature for one route is refused by another.
 *
 * Several secrets may be accepted at once (the current one and the previous one, during a
 * rotation); a signature made with any of them verifies.
 *
 * A request is accepted only when the signature matches and the timestamp is within
 * {@link SIGNATURE_WINDOW_SECONDS} of now. A request replayed inside the window repeats a call that is idempotent anyway: a retried `begin`
 * answers the same keys, and a retried `commit` the same receipt.
 */

export { canonicalRequest, SIGNATURE_WINDOW_SECONDS };

export const HIBERNATION_HEADERS = {
  timestamp: 'x-hibernation-timestamp',
  signature: 'x-hibernation-signature',
} as const;

/** The header value a caller holding `secret` sends. Exported for the tests and the caller's spec. */
export function signHibernationRequest(
  secret: string,
  args: { method: string; path: string; timestamp: string; body: Buffer }
): string {
  return signRequest(secret, { ...args, body: new Uint8Array(args.body) });
}

export type HibernationAuthResult = SignedRequestResult;

function header(headers: Record<string, string | string[] | undefined>, name: string) {
  const v = headers[name];
  return Array.isArray(v) ? undefined : v;
}

/** Verifies a signed request: the signature (under any of `secrets`) first, then the window. */
export function verifyHibernationRequest(args: {
  secrets: readonly string[];
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
  nowSeconds: number;
}): HibernationAuthResult {
  return verifySignedRequest({
    secrets: args.secrets,
    method: args.method,
    path: args.path,
    timestamp: header(args.headers, HIBERNATION_HEADERS.timestamp),
    signature: header(args.headers, HIBERNATION_HEADERS.signature),
    body: new Uint8Array(args.body),
    nowSeconds: args.nowSeconds,
  });
}
