import {
  compactVerify,
  createRemoteJWKSet,
  decodeProtectedHeader,
  errors as joseErrors,
  type FlattenedJWSInput,
  type JWSHeaderParameters,
  type KeyObject,
} from 'jose';
import * as z from 'zod';
import {
  type FpAuthorErasureResult,
  recordFpAuthorErasure,
} from '@civitai/db-queries/feature-page-comments';
import { env } from '~/env/server';
import { kyselyWrite } from '~/server/db/kyselyDb';
import { forgetFeaturePageViewerHandle } from '~/server/services/feature-pages.service';

/**
 * The data platform's signed author erasure (author.erase@1): a compact JWS, Ed25519, with the
 * issuer in the protected header and the payload `{kind, userId, at}`. No exp or jti: the record is
 * a fact keyed by userId, so a replay records nothing new.
 */
export const FP_ERASE_ISSUER = 'data.civitai.com';
export const FP_ERASE_KIND = 'fp-author-erase';
/** Accepted distance of `at` from now, either side. */
export const FP_ERASE_MAX_SKEW_MS = 10 * 60_000;

export type FpEraseRefusalCode =
  | 'malformed'
  | 'untrusted_issuer'
  | 'unknown_kid'
  | 'bad_signature'
  | 'stale'
  | 'wrong_kind'
  | 'keys_unavailable'
  | 'not_configured';

export class FpEraseRefusal extends Error {
  constructor(public readonly code: FpEraseRefusalCode) {
    super(code);
    this.name = 'FpEraseRefusal';
  }
  get status() {
    if (this.code === 'malformed') return 400;
    if (this.code === 'keys_unavailable' || this.code === 'not_configured') return 503;
    return 401;
  }
}

type GetKey = (
  header: JWSHeaderParameters,
  token: FlattenedJWSInput
) => Promise<CryptoKey | KeyObject | Uint8Array>;

let eraseJwks: GetKey | undefined;
/** The platform's key set from the configured URL, fetched on first use and cached by jose. */
function fpEraseJwks(url: string): GetKey {
  return (eraseJwks ??= createRemoteJWKSet(new URL(url), {
    timeoutDuration: 5_000,
    cooldownDuration: 30_000,
    cacheMaxAge: 10 * 60_000,
  }));
}

export type FpEraseVerifyDeps = {
  /** Key resolver; the configured remote JWKS by default. Tests pass a local key set. */
  getKey?: GetKey;
  /** Key ids accepted; FEATURE_PAGES_ERASE_KIDS by default. */
  kids?: string[];
  /** Clock in ms; `Date.now` by default. */
  now?: () => number;
};

const payloadSchema = z.object({
  userId: z.number().int().positive(),
  at: z.iso.datetime({ offset: true }),
});

function mapJoseError(err: unknown): FpEraseRefusal {
  if (err instanceof FpEraseRefusal) return err;
  if (err instanceof joseErrors.JWKSNoMatchingKey) return new FpEraseRefusal('unknown_kid');
  if (
    err instanceof joseErrors.JWSSignatureVerificationFailed ||
    err instanceof joseErrors.JWKSMultipleMatchingKeys
  )
    return new FpEraseRefusal('bad_signature');
  // Only the key-set fetch failing is a 503: a timeout, an unparseable key set, jose's bare
  // `JOSEError` (a non-200 key-set response) or a non-jose error (the network). Any other jose
  // error is about the token.
  if (
    err instanceof joseErrors.JOSEError &&
    err.constructor !== joseErrors.JOSEError &&
    !(err instanceof joseErrors.JWKSTimeout) &&
    !(err instanceof joseErrors.JWKSInvalid)
  )
    return new FpEraseRefusal('malformed');
  return new FpEraseRefusal('keys_unavailable');
}

export type VerifiedFpErase = { userId: number; signedAt: Date; kid: string };

/** Verifies a signed author erasure, or throws the FpEraseRefusal that says why not. */
export async function verifyFpAuthorErase(
  jws: string,
  deps: FpEraseVerifyDeps = {}
): Promise<VerifiedFpErase> {
  const kids = deps.kids ?? env.FEATURE_PAGES_ERASE_KIDS;
  const jwksUrl = env.FEATURE_PAGES_ERASE_JWKS_URL;
  if (!kids.length || (!deps.getKey && !jwksUrl)) throw new FpEraseRefusal('not_configured');

  let header: JWSHeaderParameters;
  try {
    header = decodeProtectedHeader(jws) as JWSHeaderParameters;
  } catch {
    throw new FpEraseRefusal('malformed');
  }
  if (header.alg !== 'EdDSA' || typeof header.kid !== 'string' || !header.kid)
    throw new FpEraseRefusal('malformed');
  if (header.iss !== FP_ERASE_ISSUER) throw new FpEraseRefusal('untrusted_issuer');
  // Refused before any key-set fetch, so an unknown kid cannot make us refetch.
  if (!kids.includes(header.kid)) throw new FpEraseRefusal('unknown_kid');

  let payloadBytes: Uint8Array;
  try {
    const getKey = deps.getKey ?? fpEraseJwks(jwksUrl as string);
    ({ payload: payloadBytes } = await compactVerify(jws, getKey, { algorithms: ['EdDSA'] }));
  } catch (err) {
    throw mapJoseError(err);
  }

  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder().decode(payloadBytes));
  } catch {
    throw new FpEraseRefusal('malformed');
  }
  // The platform's key may sign other kinds: this is what scopes it to erasures.
  if ((body as { kind?: unknown } | null)?.kind !== FP_ERASE_KIND)
    throw new FpEraseRefusal('wrong_kind');
  const parsed = payloadSchema.safeParse(body);
  if (!parsed.success) throw new FpEraseRefusal('malformed');
  const payload = parsed.data;
  const signedAt = new Date(payload.at);
  const now = (deps.now ?? Date.now)();
  if (Math.abs(now - signedAt.getTime()) > FP_ERASE_MAX_SKEW_MS) throw new FpEraseRefusal('stale');
  return { userId: payload.userId, signedAt, kid: header.kid };
}

/**
 * Records a verified erasure and marks the author's mirror rows erased, then forgets the author's
 * viewer handle. `capped`: the hourly cap of new erasures is reached and nothing was written.
 * `handleKept`: recorded, but the handle could not be forgotten; a repeat records nothing new and
 * tries the forget again.
 */
export async function recordFpAuthorErase(
  erase: VerifiedFpErase
): Promise<FpAuthorErasureResult | { handleKept: true }> {
  const result = await recordFpAuthorErasure(kyselyWrite, {
    ...erase,
    hourlyCap: env.FEATURE_PAGES_ERASE_HOURLY_CAP,
  });
  if ('capped' in result) return result;
  if (!(await forgetFeaturePageViewerHandle(erase.userId))) return { handleKept: true };
  return result;
}
