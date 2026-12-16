import {
  createAuthVerifier,
  createRevocationCheck,
  type SessionRegistryRedis,
} from '@civitai/auth';
import { getSysRedis } from '../clients/redis';
import { revocationDegradedTotal } from '../metrics';

// The shared revocation check (the same one the main app, the hub and the other spokes use), so a logged-out
// or banned session is rejected here too. Bounded by REDIS_SYS_READ_TIMEOUT_MS (default 1000ms). When the read
// fails it answers from the revocation markers this process has already read, and allows an ordinary session
// with none known — a redis blip must not reject everyone. Without a sys redis configured there is nothing to
// check, so an ordinary session is allowed. Impersonation sessions are the exception: see the verifier below.
const checkRevocation = createRevocationCheck({
  redis: () => getSysRedis() as unknown as SessionRegistryRedis,
  // SESSION_REVOCATION_CACHE=off|0|false (any case) turns off the record of seen revocations; anything else,
  // unset included, keeps it on. The same parse as @civitai/shared/env-switch, which this service does not
  // depend on.
  markerCache: !/^(off|0|false)$/i.test((process.env.SESSION_REVOCATION_CACHE ?? '').trim()),
  onError: (_err, _reason, _claims, verdict) => revocationDegradedTotal.inc({ verdict }),
});

// SPOKE-side verifier: the service verifies the incoming session token (`__Secure-civ-token`) or the
// per-user bearer token LOCALLY — no monolith hop. ES256 signatures are checked against the hub's cached
// JWKS (createAuthVerifier defaults jwksUri from AUTH_JWKS_URI when no local public key is set).
//
// An impersonation session (claims.impersonatedBy) is elevated: when this request's revocation read did not
// answer, or there is no sys redis to read, it is refused rather than allowed on the cached record, as the
// main app and the other spokes do (`confirmElevated`). The gateway resolves no user, so a moderator's own
// session (isModerator) is not distinguishable here and keeps the ordinary policy.
let warnedNoSysRedis = false;
export const verifier = createAuthVerifier({
  isRevoked: async (claims) => {
    const elevated = claims.impersonatedBy != null;
    if (!getSysRedis()) {
      if (!elevated) return false;
      if (!warnedNoSysRedis) {
        warnedNoSysRedis = true;
        console.warn(
          '[orchestrator-gateway] no sys redis configured: impersonation sessions are refused'
        );
      }
      return true;
    }
    if (await checkRevocation(claims)) return true;
    if (!elevated) return false;
    return (await checkRevocation.confirmElevated(claims)) === 'unavailable';
  },
});

// Until the store connection is up, an impersonation session's read fails and the session is refused.
// Without a sys redis there is no store to connect, and warm() would spend its whole cap failing. A client
// that cannot be built is logged, not thrown: this runs before listen(), and /health must still come up.
export async function warmSessionStore(): Promise<void> {
  try {
    if (!getSysRedis()) return;
  } catch (err) {
    console.error('[orchestrator-gateway] sys redis could not be built at startup', {
      error: err instanceof Error ? err.name : typeof err,
    });
    return;
  }
  await checkRevocation.warm();
}
