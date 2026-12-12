import {
  canonicalRequest,
  signRequest,
  SIGNATURE_WINDOW_SECONDS,
  verifySignedRequest,
  type SignedRequestResult,
} from '@civitai/shared/request-signing';

/**
 * Request signing for `/api/internal/app-hibernation/*`, the routes the sandbox service calls: the
 * `@civitai/shared/request-signing` scheme, carried in {@link HIBERNATION_HEADERS}.
 *
 * A request replayed inside {@link SIGNATURE_WINDOW_SECONDS} repeats a call that is idempotent anyway:
 * a retried `begin` answers the same keys, and a retried `commit` the same receipt.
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
