import type { DevPageBlockResolution } from '~/server/services/block-registry.service';
import { BlockRegistry } from '~/server/services/block-registry.service';
import {
  clampTunnelDeclaredScopes,
  resolveDevBuzzBudget,
} from '~/server/services/blocks/dev-scoped-mint.service';
import type { DevTunnelSessionRecord } from '~/server/services/blocks/dev-tunnel.service';
import { BLOCK_SPEND_SCOPE } from '~/shared/constants/block-scope.constants';

export type DevPreviewMintGrant = {
  app: DevPageBlockResolution;
  /** The scopes the preview token is signed with. */
  granted: string[];
  /** The per-call Buzz budget the preview token is signed with; undefined without spend. */
  buzzBudget: number | undefined;
};

/**
 * What the App Assistant / dev-tunnel PREVIEW mint (`tryDevTunnelScopedMint` in
 * `/api/v1/block-tokens`) grants for the caller's own pre-approval app: the resolution,
 * the signed scopes and the signed per-call budget. ONE function so the handler signs
 * exactly what this returns, and the budget can be tested through the real resolver.
 *
 * - SCOPES: the resolver's (own pending manifest, or the session's clamped scopes for an
 *   unsubmitted app, spend stripped while the unsubmitted-spend flag is off), re-clamped
 *   idempotently as defense-in-depth; spend withheld from a muted account.
 * - BUDGET: the app's declared `page.buzzBudgetPerGen`, from the SAME source as the
 *   scopes (own pending manifest, or the session's `declaredBuzzBudget`), clamped to the
 *   dev cap by `resolveDevBuzzBudget`; the flat default when undeclared. As the owned and
 *   private-run mints do. Only meaningful if the spend scope survived.
 *
 * `null` for anything that is not an ephemeral (pre-approval) resolution — a foreign,
 * claimed or invalid slug, or an approved/owned app — which the caller answers with the
 * same bare 404.
 */
export async function resolveDevPreviewMintGrant(opts: {
  slug: string;
  userId: number;
  tunnel: Pick<DevTunnelSessionRecord, 'grantedScopes' | 'declaredBuzzBudget'> | null;
  unsubmittedSpendAllowed: boolean;
  muted: boolean;
}): Promise<DevPreviewMintGrant | null> {
  const { slug, userId, tunnel, unsubmittedSpendAllowed, muted } = opts;
  const app = await BlockRegistry.resolveDevPageBlockForAuthor(slug, userId, {
    db: 'write',
    sessionGrantedScopes: tunnel?.grantedScopes,
    sessionDeclaredBuzzBudget: tunnel?.declaredBuzzBudget,
    unsubmittedSpendAllowed,
  });
  if (!app || app.status !== 'ephemeral') return null;

  const clamped = clampTunnelDeclaredScopes(app.scopes);
  const granted = muted ? clamped.filter((s) => s !== BLOCK_SPEND_SCOPE) : clamped;
  const buzzBudget = resolveDevBuzzBudget(granted, undefined, app.manifestBuzzBudget);
  return { app, granted, buzzBudget };
}
