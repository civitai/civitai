import { createAccessTokenJwtVerifier } from '@civitai/auth';
import { isImageIdClaim, USER_SUB_RE } from '@civitai/auth/token-claims';
import { env } from '~/env/server';
import { sysRedis, REDIS_SYS_KEYS } from '~/server/redis/client';
import {
  blockBindingOf,
  DEFAULT_HUB_ISSUER,
  scopeGrantBits,
} from '~/server/registry-adapter/auth.jwt';
import { TokenScope } from '~/shared/constants/token-scope.constants';

// A hub access token minted by the session token exchange for ONE moderator endpoint: the endpoint's
// exact URL as `aud`, one client as `client_id`, a user as `sub`, ModerationImageRating, one image as
// `image_id`, no `act`, no block binding, and a lifetime of at most 60 s. Only an endpoint whose definition opts in
// (`defineModeratorEndpoint`'s `exchange`) reads one; every other bearer path refuses a JWT. Each token
// is used once: its `jti` is claimed after every other check, just before the write.

export type ModeratorExchangeOptions = {
  /** The endpoint's path; the token's `aud` must be this path on the site's own origin. */
  path: string;
  /** The one OAuth client whose exchanged tokens this endpoint accepts. */
  clientId: string;
};

/** The longest an accepted token may live, `exp - iat`. */
export const EXCHANGE_TOKEN_MAX_LIFETIME_S = 60;
/** How long a used `jti` is remembered: past any token's life plus clock skew. */
export const EXCHANGE_JTI_TTL_S = 300;
const JTI_CLAIM_TIMEOUT_MS = 1000;

export type ExchangeTokenCheck =
  | { ok: true; userId: number; jti: string; scope: bigint; imageId: number }
  | { ok: false; status: 401 | 503; error: string };

type VerifyJwt = ReturnType<typeof createAccessTokenJwtVerifier>;
const verifiers = new Map<string, VerifyJwt>();

function hubIssuer(): string {
  return (process.env.AUTH_JWT_ISSUER || DEFAULT_HUB_ISSUER).replace(/\/+$/, '');
}

/** The `aud` an exchanged token for `path` must carry: that path on the site's own origin. */
export function exchangeAudience(path: string): string {
  return new URL(path, env.NEXTAUTH_URL).href;
}

function verifierFor(audience: string): VerifyJwt {
  let verify = verifiers.get(audience);
  if (!verify) {
    verify = createAccessTokenJwtVerifier({
      jwksUri: process.env.AUTH_JWKS_URI || `${hubIssuer()}/.well-known/jwks.json`,
      audience,
    });
    verifiers.set(audience, verify);
  }
  return verify;
}

/**
 * Checks an exchanged token for the endpoint `opts` names: signature against the hub's keys, `typ`,
 * `iss`, `aud` and `exp` (createAccessTokenJwtVerifier), then the claims above. A 503 means the hub's keys
 * could not be read, so nothing about the token is known.
 */
export async function checkModeratorExchangeToken(
  token: string,
  opts: ModeratorExchangeOptions,
  verifyJwt: VerifyJwt = verifierFor(exchangeAudience(opts.path))
): Promise<ExchangeTokenCheck> {
  const refused = { ok: false, status: 401, error: 'Invalid exchanged token' } as const;
  let payload: Awaited<ReturnType<VerifyJwt>>;
  try {
    payload = await verifyJwt(token, hubIssuer());
  } catch {
    return { ok: false, status: 503, error: 'exchange-unavailable' };
  }
  if (!payload) return refused;
  const { sub, exp, iat, jti } = payload;
  const {
    client_id: clientId,
    act,
    image_id: imageId,
  } = payload as { client_id?: unknown; act?: unknown; image_id?: unknown };
  // Also refuses a service token, whose `sub` is its client id.
  if (typeof sub !== 'string' || !USER_SUB_RE.test(sub)) return refused;
  if (clientId !== opts.clientId) return refused;
  if (act !== undefined) return refused;
  if (blockBindingOf(payload as Record<string, unknown>).kind !== 'none') return refused;
  const scope = scopeGrantBits(payload.scope);
  if ((scope & TokenScope.ModerationImageRating) === 0n) return refused;
  if (typeof exp !== 'number' || typeof iat !== 'number') return refused;
  if (exp - iat > EXCHANGE_TOKEN_MAX_LIFETIME_S) return refused;
  if (typeof jti !== 'string' || !jti) return refused;
  if (!isImageIdClaim(imageId)) return refused;
  return { ok: true, userId: Number(sub), jti, scope, imageId };
}

/**
 * Marks `jti` used. `claimed` the first time, `replay` after that, `unavailable` when the store did not
 * answer (nothing may be written then: the token's single use cannot be enforced). A fixed expiry rather
 * than one at the token's `exp`: an absolute expiry already past is accepted and expires the key at once.
 */
export async function claimExchangeJti(jti: string): Promise<'claimed' | 'replay' | 'unavailable'> {
  // On the system Redis, not the cache cluster: the cache can evict a key before its expiry, and a token
  // accepted a second time could rate any image, since it names none.
  const key = `${REDIS_SYS_KEYS.RETOOL_ENDPOINT.EXCHANGE_JTI}:${jti}` as const;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const reply = await Promise.race([
      sysRedis.set(key, '1', { NX: true, EX: EXCHANGE_JTI_TTL_S }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('jti claim timed out')), JTI_CLAIM_TIMEOUT_MS);
      }),
    ]);
    // SET NX answers null when the key was already there.
    return reply !== null ? 'claimed' : 'replay';
  } catch {
    return 'unavailable';
  } finally {
    clearTimeout(timer);
  }
}
