import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

/**
 * HMAC request signing between our own servers.
 *
 * The caller sends a timestamp (unix seconds) and a signature, `v1=` + hex HMAC-SHA256(secret,
 * canonical string), in headers each consumer names for itself. The canonical string is
 *   v1 \n METHOD \n PATH \n TIMESTAMP \n hex sha256(raw body)
 * PATH is the route's own path (no query), so a signature for one route is refused by another.
 *
 * Several secrets may be accepted at once (the current one and the previous one, during a
 * rotation); a signature made with any of them verifies. A request is accepted only when the
 * signature matches and the timestamp is within {@link SIGNATURE_WINDOW_SECONDS} of now.
 */

export const SIGNATURE_WINDOW_SECONDS = 300;

export type SignedRequest = {
  method: string;
  path: string;
  timestamp: string;
  body: Uint8Array | string;
};

export function canonicalRequest(args: SignedRequest): string {
  const bodyHash = createHash('sha256').update(args.body).digest('hex');
  return ['v1', args.method.toUpperCase(), args.path, args.timestamp, bodyHash].join('\n');
}

/** The signature header value a caller holding `secret` sends. */
export function signRequest(secret: string, args: SignedRequest): string {
  return `v1=${createHmac('sha256', secret.trim()).update(canonicalRequest(args)).digest('hex')}`;
}

export type SignedRequestResult =
  | { ok: true }
  | { ok: false; status: 401; code: 'unauthorized' | 'stale' };

function sameSignature(presented: string, expected: string): boolean {
  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(new Uint8Array(a), new Uint8Array(b));
}

/** Verifies a signed request: the signature (under any of `secrets`) first, then the window. */
export function verifySignedRequest(args: {
  secrets: readonly string[];
  method: string;
  path: string;
  timestamp: string | null | undefined;
  signature: string | null | undefined;
  body: Uint8Array | string;
  nowSeconds: number;
}): SignedRequestResult {
  const { timestamp, signature } = args;
  if (!timestamp || !signature || !/^\d{1,12}$/.test(timestamp))
    return { ok: false, status: 401, code: 'unauthorized' };

  // Every secret is compared (no early exit), so the timing does not say which one matched.
  let matched = false;
  for (const secret of args.secrets) {
    const expected = signRequest(secret, {
      method: args.method,
      path: args.path,
      timestamp,
      body: args.body,
    });
    if (sameSignature(signature, expected)) matched = true;
  }
  if (!matched) return { ok: false, status: 401, code: 'unauthorized' };

  if (Math.abs(args.nowSeconds - Number(timestamp)) > SIGNATURE_WINDOW_SECONDS)
    return { ok: false, status: 401, code: 'stale' };
  return { ok: true };
}
