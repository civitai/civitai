import {
  BLOCK_SCOPE_TO_OAUTH_BIT,
  isKnownBlockScope,
  manifestWantsOauthToken,
  OAUTH_BASELINE_BLOCK_SCOPE,
} from '~/shared/constants/block-scope.constants';
import { TokenScope } from '~/shared/constants/token-scope.constants';

export type BlockTokenKind = 'block' | 'oauth';

/** Block-only scopes (apps:storage:*, …) have no OAuth bit and are left to the host. */
export function oauthScopeBitsFor(scopes: string[]): bigint {
  let bits: bigint = TokenScope.UserRead;
  for (const scope of scopes) {
    if (!isKnownBlockScope(scope)) continue;
    const requirement = BLOCK_SCOPE_TO_OAUTH_BIT[scope];
    if (typeof requirement === 'bigint') bits |= requirement;
  }
  return bits;
}

// MOVED to `~/shared/constants/block-scope.constants` and re-exported here so this
// module's existing importers and its own test are untouched. It had to leave a
// `~/server/**` path because `block-manifest-validator.service.ts` — which is imported by
// `ManifestEditForm.tsx`, i.e. bundled for the CLIENT — now reads it to refuse
// `auth: "oauth"` alongside an `apps:storage:*` scope. See the docblock at the definition.
export { manifestWantsOauthToken } from '~/shared/constants/block-scope.constants';

// MOVED to `~/shared/constants/block-scope.constants` and re-exported here, for the same
// reason as `manifestWantsOauthToken` above: `block-manifest-validator.service.ts` (client-
// bundled) now reads it to refuse `auth: "oauth"` without this scope. See the docblock at
// the definition.
export { OAUTH_BASELINE_BLOCK_SCOPE } from '~/shared/constants/block-scope.constants';

/**
 * Whether an `auth: "oauth"` manifest can mint an OAuth token AT ALL.
 *
 * 🔴 #5127 (F1). A manifest that declares `auth: "oauth"` but NOT
 * `user:read:self` is misdeclared: the token it asks for unavoidably carries
 * `UserRead`, the consent mirror will not claim a bit the viewer never granted,
 * and the hub then refuses — forever, because there is no declared scope for the
 * host to prompt for. Left to run, the refusal is not a quiet degradation but a
 * NON-TERMINATING loop: the fallback reports the viewer's ALREADY-GRANTED
 * consent-gated scopes as `withheld`, the block loses them, the host renders its
 * persistent "missing permissions" banner, and re-consent re-offers the same set.
 *
 * So the caller must not enter the OAuth branch for such a manifest — it gets a
 * clean block JWT with an honest (empty) consent signal instead. A manifest
 * validator rule cannot substitute: it gates SUBMISSION, and the stuck population
 * is manifests that are ALREADY APPROVED. That rule now exists too
 * (`oauthMissingBaselineScopeError` in `block-manifest-validator.service.ts`), so
 * no NEW manifest of this shape is accepted; this fallback stays for the approved ones.
 *
 * `declaredScopes` must be the manifest's declared set (post approved-snapshot
 * intersection), NOT the viewer's granted subset — the question is what the app
 * asked for, not what this viewer has agreed to.
 */
export function manifestCanMintOauthToken(
  manifest: unknown,
  declaredScopes: Iterable<string>
): boolean {
  if (!manifestWantsOauthToken(manifest)) return false;
  for (const scope of declaredScopes) if (scope === OAUTH_BASELINE_BLOCK_SCOPE) return true;
  return false;
}

export function isConsentRequiredError(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === 'consent_required';
}

/** The hub refused the mint (403 access_denied): a suspended app's client, for one. */
export function isAppTokenRefusedError(err: unknown): boolean {
  const e = err as { code?: unknown; status?: unknown } | null;
  return e?.code === 'access_denied' && e.status === 403;
}
