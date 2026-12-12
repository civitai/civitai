import type { NextApiRequest, NextApiResponse } from 'next';
import * as z from 'zod';
import { env } from '~/env/server';
import { withAxiom } from '@civitai/next-axiom';
import { dbRead, dbWrite } from '~/server/db/client';
import { emitMintAuditToStdout } from '~/server/logging/mint-audit-stdout';

// H2 (audit-10): cap the request body BEFORE Next's default 1MB parse runs.
// slotContext is z.record(z.string(), z.unknown()) so a determined attacker
// under the 120/min per-IP limit could still push ~120MB/min of parse
// pressure through legitimate IPs. 8KB is comfortably above any realistic
// slotContext (the projection allowlist clamps fields anyway).
export const config = {
  api: {
    bodyParser: { sizeLimit: '8kb' },
  },
};
import { isSystemAccountMeta } from '@civitai/auth';
import { getApiAuthSession } from '~/server/auth/api-auth-session';
import { requireFullScopeSession } from '~/server/utils/require-full-scope-session';
import {
  handleRunnerMint,
  isRunnerMintRequest,
} from '~/server/services/blocks/runner-mint-handler';
import {
  handleDelegateMint,
  isDelegateMintRequest,
} from '~/server/services/blocks/delegate-mint-handler';
import { refuseWhileImpersonating } from '~/server/auth/refuse-while-impersonating';
import {
  admitImpersonatedMint,
  mintRacedImpersonationCut,
  recordImpersonatedMint,
  sessionImpersonation,
  type Impersonation,
} from '~/server/services/blocks/impersonated-mint.service';
import {
  impersonatedMintScopes,
  resolveStaffActAs,
  type StaffActAsGrant,
} from '~/server/services/blocks/staff-act-as.service';
import { getTrustedClientIp } from '~/server/utils/client-ip';
import { BlockRegistry } from '~/server/services/block-registry.service';
import { resolveDevPreviewMintGrant } from '~/server/services/blocks/dev-preview-mint.service';
import { BLOCK_TOKEN_MINT_RATE_LIMIT } from '~/server/common/block-token-mint-rate-limit';
import { BlockTokenService } from '~/server/services/block-token.service';
import { resolveAppDataInit } from '~/server/services/apps/app-data-writes-routing';
import { redis, REDIS_KEYS } from '~/server/redis/client';
import { getFeatureFlags } from '~/server/services/feature-flags.service';
import {
  getAllServerHosts,
  getRequestDomainColor,
  isHostForColor,
  isMatureContentRating,
  ratingAllowedOnHost,
} from '~/server/utils/server-domain';
import {
  allBrowsingLevelsFlag,
  domainBrowsingCeiling,
} from '~/shared/constants/browsingLevel.constants';
import { ratingHiddenByBrowsingLevel } from '~/server/services/blocks/app-listing-store-gate';
import {
  resolvePerCallBuzzBudget,
  isAppStorageScope,
  isKnownBlockScope,
  validateBlockScopesAgainstOauthClient,
} from '~/shared/constants/block-scope.constants';
import { isLaunchSlot, isPageSlot, PAGE_FORBIDDEN_SCOPES } from '~/shared/constants/slot-registry';
import { canMountModelSlot } from '~/shared/utils/app-blocks-access';
import {
  getGrantedScopes,
  partitionByConsent,
  consentGatedScopes,
} from '~/server/services/blocks/scope-grant.service';
import {
  isAppTokenRefusedError,
  isConsentRequiredError,
  manifestCanMintOauthToken,
  manifestWantsOauthToken,
  oauthScopeBitsFor,
} from '~/server/services/blocks/block-oauth-scope';
import {
  clampPrivateRunScopes,
  clampTunnelDeclaredScopes,
  FORCED_SFW_CEILING,
  parseManifestBuzzBudget,
  resolveDevBuzzBudget,
  signDevScopedPageToken,
  signPrivateRunPageToken,
  withoutSpendScope,
} from '~/server/services/blocks/dev-scoped-mint.service';
import type { SessionUser } from '~/types/session';
import {
  viewerEffectiveBrowsingLevel,
  viewerOwnBrowsingLevel,
} from '~/server/services/blocks/viewer-browsing-level';
import {
  importScopeCoverage,
  withholdUncoveredImportScope,
} from '~/server/services/apps/storage-import-grant.service';
import type { Logger } from '@civitai/next-axiom';
import { blockOutputCeilingFromClaims } from '~/server/services/blocks/block-output-restriction';
import {
  blockViewerImageUserSelect,
  projectBlockViewerImage,
  type BlockViewerImage,
} from '~/server/services/blocks/block-viewer-image';
import { appRateLimitMeta, sendAppRateLimited } from '~/server/utils/app-rate-limit';
import { withPreviewApiGate } from '~/server/auth/preview-api-gate';
import { isBlockMountId } from '~/shared/utils/block-mount-id';

/**
 * `BLOCK_INIT.viewer.image` for this mint, as `{ viewerImage }` — or `{}` (the key ABSENT)
 * for an anonymous viewer, a token without `user:read:self`, or a failed read.
 *
 * The rule is `projectBlockViewerImage`, the one `/api/v1/blocks/me` and
 * `blocks.getMyViewer` apply, against the ceiling `blockOutputCeilingFromClaims` derives
 * from the `maxBrowsingLevel` / viewer level this response reports — so a block reading
 * its avatar from BLOCK_INIT and from `/blocks/me` gets the same answer. `scopes` is the
 * set the token was SIGNED with: the avatar rides the same consent as the REST read.
 * A failed read never fails the mint; the block can still ask `/blocks/me`.
 */
async function mintViewerImage(args: {
  userId: number | null;
  scopes: readonly string[];
  maxBrowsingLevel: number | undefined;
  viewerBrowsingLevel: number | undefined;
  log?: Logger;
}): Promise<{ viewerImage?: BlockViewerImage }> {
  if (args.userId == null || !args.scopes.includes('user:read:self')) return {};
  try {
    const user = await dbRead.user.findUnique({
      where: { id: args.userId },
      select: blockViewerImageUserSelect,
    });
    const ceiling = blockOutputCeilingFromClaims({
      sub: `user:${args.userId}`,
      maxBrowsingLevel: args.maxBrowsingLevel,
      viewerBrowsingLevel: args.viewerBrowsingLevel,
    });
    return { viewerImage: projectBlockViewerImage(user, ceiling) };
  } catch (err) {
    args.log?.warn?.('app-blocks.mint.viewer-image-failed', {
      error: err instanceof Error ? err.message : String(err),
    });
    return {};
  }
}

/** Call only after the host gate: the site rule takes precedence over the level. */
function hiddenByViewerBrowsingLevel(
  contentRating: unknown,
  req: NextApiRequest,
  sessionUser: SessionUser | undefined
): boolean {
  return (
    typeof contentRating === 'string' &&
    isMatureContentRating(contentRating) &&
    ratingHiddenByBrowsingLevel(contentRating, viewerOwnBrowsingLevel(req, sessionUser)) != null
  );
}

/**
 * POST /api/v1/block-tokens
 *
 * Issues an RS256-signed block-scoped JWT for a single block instance.
 * Token lifetime: 15 minutes. Rate limits: 120/min per IP, 60/min per (subject, instance).
 *
 * Anon viewers receive a token with `sub: "anon"`. Scopes requiring an
 * authenticated subject (buzz:read:self, social:tip:self, user:read:self)
 * are rejected downstream by the block-scope middleware.
 *
 * A bearer credential must be a full-access personal API key
 * (`requireFullScopeSession`); any other bearer credential gets 403.
 *
 * CSRF posture: SAME-ORIGIN ONLY with EXACT host equality. The host page on
 * civitai.com fetches the token here and passes it into the iframe via
 * BLOCK_INIT — the iframe at blocks.civitai.com never calls this endpoint
 * directly. We deliberately do NOT use the shared addCorsHeaders helper
 * because that matcher uses `origin.startsWith(allowedOrigin)` which would
 * accept `https://civitai.com.attacker.tld` against the allowlist entry
 * `https://civitai.com`. We use exact normalized-origin equality here.
 *
 * If a future Phase wants iframes to self-refresh tokens, this gate widens
 * and brings its own CSRF mitigation (Origin+Referer check, double-submit
 * cookie, or per-block CSRF token).
 */

// slotContext is sent by the iframe host (useBlockToken.ts) and carries the
// browsing context. It is now ENTITY-AWARE (W10): an optional `entityType`
// discriminator selects the binding shape. The default (omitted entityType) is
// the historical MODEL contract — modelId required — so existing model
// producers (ModelVersionDetails) are byte-identical. A `none` (page) request
// carries no modelId.
//
// MODEL: requires modelId + slotId. resolveBlockInstance uses them as the auth
// pin for synthetic blockInstanceIds (`pdb_*`, `bus_*`) — those rows don't
// carry modelId themselves and the resolver re-validates the claim against the
// source predicates before mint. The resolver returns the *validated*
// modelId/slotId from the source row (not the client's), and only those
// validated values reach the JWT ctx.
//
// NONE (page): viewer-scoped, no entity. slotId is the page slot; no modelId.
const modelSlotContextSchema = z
  .object({
    entityType: z.literal('model').optional(),
    modelId: z.coerce.number().int().positive(),
    slotId: z.string().min(1).max(64),
  })
  .passthrough();

const pageSlotContextSchema = z
  .object({
    entityType: z.literal('none'),
    slotId: z.string().min(1).max(64),
  })
  .passthrough();

const slotContextSchema = z.union([pageSlotContextSchema, modelSlotContextSchema]);

const requestSchema = z.object({
  blockInstanceId: z.string().min(1).max(64),
  slotContext: slotContextSchema,
  // NB: the on-site tunnel mint NEVER sources scopes from the request body. A
  // BRAND-NEW (unsubmitted) ephemeral app's scopes come from the AUTHENTICATED CLI's
  // dev-tunnel session (server-stored, clamped) — see `tryDevTunnelScopedMint` — so
  // a block's iframe JS can never self-declare/widen its own scopes. (The bearer
  // `/api/v1/blocks/dev-token` localhost path legitimately body-sources; this
  // cookie-authed page-host path does not.)
  //
  // `devTunnel` — sent by `DevTunnelBlockHost`. It can only NARROW a token: the
  // ordinary mint drops every document-store scope when it is set, and the
  // tunnel-only branches ignore it. A client-asserted flag is therefore safe —
  // omitting it yields exactly what `/apps/run/<slug>` already mints for this viewer.
  devTunnel: z.boolean().optional(),
  // The app version the run page's frame loaded; signed into a page token only.
  runningVersionSha: z.string().max(64).nullable().optional(),
  // This page load's id (`isBlockMountId`); signed into a page token only.
  mountId: z.string().refine(isBlockMountId).optional(),
});

// W10 — synthetic block-instance id prefix for a stateless full-page app. The
// id is `page_<appBlockId>`; there is no install row (Decision 2).
const PAGE_INSTANCE_PREFIX = 'page_';

// PHASE 2 (App Dev Tunnel) — the synthetic appBlockId namespace a PRE-APPROVAL
// app carries (built by BlockRegistry.resolveEphemeralDevPageBlock as
// `ephemeral-<slug>`). It can NEVER equal a real AppBlock.id (`apb_<ulid>`) nor an
// OauthClient.id (UUIDv4 / `appblk-<slug>`), so recordSpendAttribution's
// `oauthClient.findUnique` MISSES (no forged attribution) and the durable
// per-spend audit row lands in the nullable-appBlockId path. The dev instance id
// is therefore `page_ephemeral-<slug>`.
const EPHEMERAL_APP_ID_PREFIX = 'ephemeral-';

const PER_IP_RATE_LIMIT_WINDOW_SECONDS = 60;
const PER_IP_RATE_LIMIT_MAX = 120;

/** `scopes` minus the whole `isAppStorageScope` family, legacy scopes included. */
function withoutDocumentStoreScopes(scopes: readonly string[]): string[] {
  return scopes.filter((s) => !isAppStorageScope(s));
}

function projectClientCtx(slotContext: Record<string, unknown>): Record<string, unknown> {
  // What goes in the JWT ctx claim is ONLY what a downstream scope might
  // bind against (e.g. modelId for models:read:self). Everything else —
  // modelVersionId, modelName, modelType, modelNsfwLevel, viewer fields,
  // theme — flows to the iframe through the BLOCK_INIT payload's
  // `context` field, which is NOT trust-bearing.
  //
  // M7 (audit-10): modelVersionId was previously projected into JWT ctx
  // even though no scope binds to it. JWT ctx is for binding; the BLOCK_INIT
  // payload is for display/state. They're different channels and shouldn't
  // be conflated. ModelSlotContext-as-a-whole reaches the iframe via
  // BLOCK_INIT (see IframeHost.buildInitPayload), so blocks still see
  // modelVersionId; it just doesn't get baked into trust-bearing claims.
  //
  // NB: modelId and slotId are validated by resolveBlockInstance against
  // the source row and stamped into ctx by the handler AFTER this call —
  // never read them from slotContext here.
  void slotContext; // intentionally unused — see comment
  return {};
}

/**
 * Returns the set of normalized origins that may call this endpoint. Same
 * set as addCorsHeaders' `allowedOrigins`, but pre-normalized (lowercase
 * scheme+host, no trailing slash) so the equality check is robust.
 */
function normalizeOrigin(raw: string): string | null {
  try {
    const u = new URL(raw);
    return `${u.protocol}//${u.host}`.toLowerCase();
  } catch {
    return null;
  }
}

let _sameOriginAllowedCache: Set<string> | null = null;
function getSameOriginAllowed(): Set<string> {
  const cached = _sameOriginAllowedCache;
  if (cached) return cached;
  const set = new Set<string>();
  const candidates: Array<string | undefined> = [
    env.NEXTAUTH_URL,
    ...(env.TRPC_ORIGINS ?? []),
    ...getAllServerHosts(),
  ];
  for (const c of candidates) {
    if (!c) continue;
    const withScheme = c.startsWith('http') ? c : `https://${c}`;
    const norm = normalizeOrigin(withScheme);
    if (norm) set.add(norm);
  }
  _sameOriginAllowedCache = set;
  return set;
}

const isBearerOnlyMint = (req: NextApiRequest) =>
  /^Bearer\s/i.test(req.headers.authorization ?? '') &&
  (isRunnerMintRequest(req.body) || isDelegateMintRequest(req.body));

/**
 * H1 fix: exact host equality. The shared addCorsHeaders uses startsWith,
 * which would accept `https://civitai.com.attacker.tld` for the allowlist
 * entry `https://civitai.com`. CORS still blocks read because ACAO is set
 * to the allowlist entry (not the request origin) — but the server still
 * processes the request, which is a foothold the moment any side effect
 * lands on token issuance.
 */
function setSameOriginCors(req: NextApiRequest, res: NextApiResponse): 'handled' | 'continue' {
  const origin = req.headers.origin;
  const norm = origin ? normalizeOrigin(origin) : null;
  const isAllowedOrigin = !!(norm && getSameOriginAllowed().has(norm) && origin);

  if (isAllowedOrigin && origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  }
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return 'handled';
  }

  // B1: outright reject cross-origin POSTs. Pre-fix, an attacker could send
  // a Content-Type:text/plain POST without a preflight, the server would
  // process the request (mint + discard a token), and the victim's per-
  // (subject, instance) rate-limit bucket would be consumed. Modern browsers
  // always send Origin on POST. A missing-Origin POST is either a non-browser
  // tool (curl, server-to-server) or a same-page non-CORS request — both
  // cases legitimately POSTing the token endpoint should be rare and we
  // accept the breakage in exchange for closing the DoS path.
  // A runner's or delegate agent's mint is exempt: it is a server-side caller with no Origin. Safe
  // only while its handler never falls back to the cookie session (even on a bad bearer) and this
  // route refuses the cross-site preflight a browser needs to attach an Authorization header.
  if (req.method === 'POST' && !isAllowedOrigin && !isBearerOnlyMint(req)) {
    res.status(403).json({ error: 'cross-origin POST rejected' });
    return 'handled';
  }
  return 'continue';
}

/**
 * Returns the IP used for per-IP rate limiting.
 *
 * This derivation started out here as a file-local helper. It is now
 * the shared `getTrustedClientIp` in `~/server/utils/client-ip` — same rule
 * (cf-connecting-ip only alongside cf-ray, otherwise the socket peer), one
 * definition, so the download endpoints and this one cannot drift apart. The
 * only behaviour change is that both candidates are now validated as real IP
 * addresses, and an unresolvable one yields the same `'unknown'` bucket this
 * helper already returned when the socket had no address.
 */
function getClientIp(req: NextApiRequest): string {
  return getTrustedClientIp(req) ?? 'unknown';
}

// M-2 (audit): in-process LRU fallback for the per-IP rate limit when Redis
// is unreachable. Fully fail-open on a credentials-minting endpoint is the
// wrong default — an extended Redis outage would otherwise leave token
// issuance unbounded. Process-local enforcement is weaker than Redis (each
// pod has its own bucket) but stops the single-IP flood case.
//
// Cap at 1024 entries (insertion-order LRU drop) so a flood of unique IPs
// can't grow the Map unbounded.
const PROCESS_RL_MAX_ENTRIES = 1024;
const processRlBuckets = new Map<string, { count: number; resetAt: number }>();

function processFallbackRateLimit(ip: string): boolean {
  const now = Date.now();
  const windowMs = PER_IP_RATE_LIMIT_WINDOW_SECONDS * 1000;
  const existing = processRlBuckets.get(ip);
  if (!existing || existing.resetAt <= now) {
    if (processRlBuckets.size >= PROCESS_RL_MAX_ENTRIES) {
      const oldest = processRlBuckets.keys().next().value;
      if (oldest != null) processRlBuckets.delete(oldest);
    }
    processRlBuckets.set(ip, { count: 1, resetAt: now + windowMs });
    return true;
  }
  existing.count += 1;
  return existing.count <= PER_IP_RATE_LIMIT_MAX;
}

async function checkPerIpRateLimit(ip: string): Promise<boolean> {
  const key = `${REDIS_KEYS.BLOCKS.TOKEN_RATE_LIMIT}:ip:${ip}` as const;
  try {
    const count = await redis.incrBy(key as never, 1);
    if (count === 1) {
      await redis.expire(key as never, PER_IP_RATE_LIMIT_WINDOW_SECONDS);
    } else {
      const ttl = await redis.ttl(key as never);
      if (ttl < 0) await redis.expire(key as never, PER_IP_RATE_LIMIT_WINDOW_SECONDS);
    }
    return count <= PER_IP_RATE_LIMIT_MAX;
  } catch {
    // M-2: fall back to in-process LRU instead of full fail-open on a
    // credential-minting endpoint.
    return processFallbackRateLimit(ip);
  }
}

function resolveBuzzBudget(
  scopes: string[],
  publisherSettings: Record<string, unknown>
): number | null {
  if (!scopes.includes('ai:write:budgeted')) return null;
  // Model slots and pages arrive here identically, as `buzz_budget_per_gen` (install
  // settings, or mapped from manifest `page.buzzBudgetPerGen`). 0 is the sentinel the
  // caller rejects with 422.
  return resolvePerCallBuzzBudget(publisherSettings?.buzz_budget_per_gen);
}

type OauthMintOutcome =
  | { outcome: 'minted'; token: string; expiresAt: string }
  | { outcome: 'consent_required'; withheld: string[] };

/**
 * Hub-minted OAuth access token for an `auth: "oauth"` manifest. The consent
 * row is mirrored from the grant right before asking, so grants that predate
 * the mirror still mint; a missing grant or a hub `consent_required` refusal
 * falls back to the JWT path with the consent signal set, never a 500.
 *
 * 🔴 #5127: the "missing grant" half of that sentence was a CLAIM, not a
 * behaviour, until the mirror was fixed. `syncOauthConsentFromGrant` used to
 * WRITE an `OauthConsent` row for a viewer with no grant at all — ORing in
 * `UserRead` — so this function never saw the `null` it branches on and the hub
 * validated consent against the row the platform had just manufactured. This
 * comment described the intended design while the code did the opposite. The
 * mirror now also returns `null` for a grant row that does not carry
 * `user:read:self`, so "a missing grant" reads more precisely as "consent that
 * cannot support an OAuth token".
 */
async function mintDevTunnelOauth(args: {
  userId: number;
  clientId: string;
  scopes: string[];
  impersonatedBy: number | null;
}): Promise<{ token: string; expiresAt: string }> {
  const { mintDevTunnelOauthToken } = await import(
    '~/server/services/blocks/dev-tunnel-oauth.service'
  );
  return mintDevTunnelOauthToken(args);
}

async function devTunnelClientIdFor(userId: number, slug: string): Promise<string> {
  const { devTunnelClientId } = await import('~/server/services/blocks/dev-tunnel-oauth.service');
  return devTunnelClientId(userId, slug);
}

async function mintOauthAppToken(args: {
  userId: number;
  appBlockId: string;
  clientId: string;
  scopes: string[];
  impersonatedBy: number | null;
}): Promise<OauthMintOutcome> {
  const { userId, appBlockId, clientId, scopes, impersonatedBy } = args;
  const [{ syncOauthConsentFromGrant }, { mintAppToken }] = await Promise.all([
    import('~/server/services/blocks/oauth-consent-sync.service'),
    import('@civitai/auth'),
  ]);
  if (impersonatedBy != null)
    throw new Error('block token: no OAuth app token under impersonation');
  const consent = await syncOauthConsentFromGrant({ userId, appBlockId, scopes, origin: 'mint' });
  if (!consent) return { outcome: 'consent_required', withheld: consentGatedScopes(scopes) };
  try {
    const minted = await mintAppToken({
      userId,
      clientId,
      scope: oauthScopeBitsFor(scopes),
      impersonatedBy,
    });
    return { outcome: 'minted', token: minted.accessToken, expiresAt: minted.expiresAt };
  } catch (err) {
    if (isConsentRequiredError(err)) {
      return { outcome: 'consent_required', withheld: consentGatedScopes(scopes) };
    }
    throw err;
  }
}

/**
 * PHASE 2 — App Dev Tunnel author-own SCOPED mint.
 *
 * `resolvePageBlock` only resolves APPROVED page apps; a PRE-APPROVAL (ephemeral)
 * app the AUTHOR is iterating on inside the dev tunnel (`/apps/dev/<blockId>`)
 * misses it and would 404, so scoped features (real Buzz-spend generation) can
 * never work pre-approval (Phase 1). This branch mints a SCOPED, forced-SFW,
 * self-bound, budget-capped dev token for that case — reusing the SAME audited
 * clamp+sign belt as `/api/v1/blocks/dev-token` (dev-scoped-mint.service), MINUS
 * `apps:storage:*` (Decision 1: App Storage stays 403 until approval).
 *
 * CONTAINMENT (every gate server-side + fail-closed):
 *   - COOKIE-authed author only: `isAppBlocksAuthorEnabled` on the SESSION user
 *     PLUS the `app-blocks-dev-tunnel` kill-switch (defense-in-depth over the SSR
 *     dev host, which already gates both). Banned/deleted account → refused.
 *   - OWNERSHIP + ANTI-SHADOW: `resolveDevPageBlockForAuthor(slug, userId)` — a
 *     foreign / already-claimed / structurally-invalid slug returns the SAME bare
 *     null → the caller-facing 404 (no ownership/existence oracle beyond the
 *     pre-existing, tolerated claimed-vs-unclaimed signal). Must resolve to
 *     `status:'ephemeral'` (a just-approved app self-corrects on client reload via
 *     the prod path).
 *   - SPEND CONTAINMENT: the token is self-bound (`sub` = the session user), so at
 *     RUNTIME `submitWorkflow` spends the AUTHOR's OWN Buzz, bounded by the per-call
 *     `buzzBudget` claim (DEV_BUZZ_BUDGET_CAP) and the aggregate per-user / per-app
 *     caps in `reserveBlockBuzzSpendForClaims`. There is NO bearer credential here,
 *     so the dev-token 7f AIServicesWrite ceiling doesn't map → `spendEntitled: true`
 *     (and `spendRequested: true`, since this path has no request body — the
 *     declaring manifest IS the request); the SELF-BOUND `sub` plus those caps are
 *     the substitute for the missing bearer ceiling.
 *     🔴 CORRECTED 2026-09-27: this bullet used to name `assertViewerIsAppDeveloper(sub)`
 *     as the gate and "the runtime author-flag re-check" as the substitute. Neither
 *     exists on the submit path — the two same-named helpers are module-private to
 *     `blocks/user-settings.service.ts` and `apps/app-storage.service.ts`, and their
 *     only call sites are a viewer SETTINGS write and the mod review STORAGE branch.
 *     `blocks.router.ts`'s header records that the gate left the runtime procedures
 *     deliberately. Do not widen a gate that is not there.
 *   - SCOPE SOURCE (the resolver is the single authority — `app.scopes`): the
 *     caller's OWN pending submission's SERVER-READ `manifest.scopes` (pending), else
 *     the AUTHENTICATED CLI's dev-tunnel SESSION `grantedScopes` (brand-new — NEVER a
 *     browser body, so a block can't self-widen). Both pass the identical
 *     `clampTunnelDeclaredScopes` belt (TUNNEL allowlist, no OAuth ceiling). Real
 *     spend on a brand-new (never-reviewed) app is additionally gated by the
 *     dedicated `app-blocks-dev-tunnel-unsubmitted-spend` flag (else read-only).
 *
 * Returns 'handled' iff it wrote a 200 token response; 'continue' on ANY
 * non-match / refusal so the caller falls through to the uniform bare 404 (no
 * oracle). An empty scope source mints a valid READ-only token (no spend) — a
 * strict improvement over the Phase-1 404.
 */
async function tryDevTunnelScopedMint(args: {
  req: NextApiRequest & { log?: Logger };
  res: NextApiResponse;
  appBlockId: string;
  blockInstanceId: string;
  slotId: string;
  sessionUser: SessionUser | undefined;
  userId: number | null;
  impersonatedBy: number | null;
}): Promise<'handled' | 'continue'> {
  const { req, res, appBlockId, blockInstanceId, slotId, sessionUser, userId, impersonatedBy } =
    args;

  // Cookie-authed author only; only the ephemeral synthetic namespace is a
  // pre-approval dev mint. Anything else → not our branch.
  if (userId == null || !sessionUser) return 'continue';
  if (!appBlockId.startsWith(EPHEMERAL_APP_ID_PREFIX)) return 'continue';
  // The instance id is `page_<appBlockId>` by construction; a mismatch is not a
  // legitimate dev mint.
  if (blockInstanceId !== `${PAGE_INSTANCE_PREFIX}${appBlockId}`) return 'continue';
  if (sessionUser.bannedAt) return 'continue';

  // Author capability + dev-tunnel kill-switch + the DEDICATED unsubmitted-spend
  // gate (all fail-closed). Dynamic import so the flag module (Flipt/redis
  // transitive deps) isn't eager-loaded on the prod-mint import path.
  const {
    isAppBlocksAuthorEnabled,
    isAppBlocksDevTunnelEnabled,
    isAppBlocksDevTunnelUnsubmittedSpendEnabled,
  } = await import('~/server/services/app-blocks-flag');
  if (!(await isAppBlocksAuthorEnabled({ user: sessionUser }))) return 'continue';
  if (!(await isAppBlocksDevTunnelEnabled({ user: sessionUser }))) return 'continue';

  // Soft-delete gate (M1 parity with the prod path). A session that survived a
  // soft-delete must not mint.
  const userRow = await dbWrite.user.findUnique({
    where: { id: userId },
    select: { deletedAt: true, bannedAt: true, muted: true },
  });
  if (!userRow || userRow.deletedAt || userRow.bannedAt) return 'continue';

  const slug = appBlockId.slice(EPHEMERAL_APP_ID_PREFIX.length);

  // SCOPE SOURCE for the BRAND-NEW (no-pending-row) case = the caller's dev-tunnel
  // SESSION's clamped `grantedScopes` (set by the AUTHENTICATED CLI from the local
  // manifest at tunnel start) — NEVER a browser body, so a block's iframe JS can
  // never widen. Real spend on a never-reviewed app is gated by the DEDICATED
  // `app-blocks-dev-tunnel-unsubmitted-spend` flag. Both reads only on the rare
  // dev-mint path. (Pending apps ignore the session — see the resolver.)
  const { getActiveDevTunnel } = await import('~/server/services/blocks/dev-tunnel.service');
  const tunnel = await getActiveDevTunnel(userId, slug);
  const unsubmittedSpendAllowed = await isAppBlocksDevTunnelUnsubmittedSpendEnabled({
    user: sessionUser,
  });

  // OWNERSHIP + ANTI-SHADOW resolve, SCOPES and BUDGET in ONE call (any refusal → the
  // same bare null → 404). The resolver is the SINGLE scope authority: `app.scopes` is
  // the clamped granted set for BOTH the pending (own submission → server-read manifest)
  // and brand-new (session-declared, flag-gated) cases — so this JWT and the SSR
  // `declaredScopes` derive from the same function and can NEVER diverge. The budget is
  // the app's declared `page.buzzBudgetPerGen` from that same source, clamped to the dev
  // cap. A resolved approved/owned row (status !== 'ephemeral') fails closed. See
  // `resolveDevPreviewMintGrant`.
  const grant = await resolveDevPreviewMintGrant({
    slug,
    userId,
    tunnel,
    unsubmittedSpendAllowed,
    muted: !!userRow.muted,
  });
  if (!grant) return 'continue';
  const { app, granted, buzzBudget } = grant;

  // Belt-and-suspenders: the page slot must be a real page slot (the caller
  // already validated this, but the dev branch re-asserts before signing).
  if (!isPageSlot(slotId)) return 'continue';

  const wantsOauth = tunnel?.declaredAuth ? tunnel.declaredAuth === 'oauth' : app.auth === 'oauth';
  const oauth =
    wantsOauth && env.APP_BLOCK_OAUTH_TOKENS_ENABLED
      ? await mintDevTunnelOauth({
          userId,
          clientId: await devTunnelClientIdFor(userId, slug),
          scopes: granted,
          impersonatedBy,
        })
      : null;

  // SIGN — synthetic, non-resolving ids (`ephemeral-<slug>`), the client's page
  // instance id, self-bound sub, forced-SFW, dev-capped budget, dev:true (4h).
  const result =
    oauth ??
    (await signDevScopedPageToken({
      userId,
      signBlockId: app.blockId,
      signAppId: app.appId,
      signAppBlockId: app.appBlockId,
      blockInstanceId,
      granted,
      buzzBudget,
    }));

  // MINT-TIME AUDIT (dev-token.ts `blocks.dev-token.*-mint` parity): a synthetic
  // `ephemeral-<slug>` app has NO durable AppBlock-backed row, so this structured
  // event (NEVER the token) is the forensic record of granting a (possibly
  // spend-capable) dev token to an un-approved app. The runtime `bsi` row records the
  // later SPEND invocation — this records the GRANT decision.
  //
  // DUAL SINK: `req.log?.info` (Axiom) plus `emitMintAuditToStdout`, because the
  // next-axiom logger writes nothing to stdout once AXIOM_* is set, so the
  // stdout-scraped log store cannot see the Axiom copy — see
  // `src/server/logging/mint-audit-stdout.ts`.
  const mintAudit = {
    mode: app.ephemeralSource,
    userId,
    slug,
    sessionId: tunnel?.sessionId,
    scopes: granted,
    spendGranted: granted.includes('ai:write:budgeted'),
    // The per-call budget granted, now the app's own declaration (up to the dev cap)
    // rather than always the flat default: the one spend input this grant took from
    // the author.
    buzzBudget,
    kind: oauth ? 'oauth' : 'block',
  };
  req.log?.info('app-blocks.dev-tunnel.mint', mintAudit);
  emitMintAuditToStdout('app-blocks.dev-tunnel.mint', mintAudit);

  // Still narrowed by the author's OWN browsing level: forced-SFW caps the
  // domain half, it says nothing about the viewer half. An author with NSFW
  // off dogfoods at PG here, exactly as they would on the public run page.
  const effectiveBrowsingLevel = viewerEffectiveBrowsingLevel({
    req,
    sessionUser,
    maxBrowsingLevel: FORCED_SFW_CEILING,
  });
  const viewerImage = await mintViewerImage({
    userId,
    scopes: granted,
    maxBrowsingLevel: FORCED_SFW_CEILING,
    viewerBrowsingLevel: effectiveBrowsingLevel,
    log: req.log,
  });

  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json({
    token: result.token,
    expiresAt: result.expiresAt,
    kind: oauth ? 'oauth' : 'block',
    buzzBudget,
    // Dev tokens are self-bound + mod/author-gated; there is no per-user consent
    // ledger for a synthetic pre-approval app, so no consent signal is surfaced.
    needsConsent: false,
    missingScopes: [],
    // Forced-SFW: the dev mint never reads the request host.
    domain: null,
    maxBrowsingLevel: FORCED_SFW_CEILING,
    effectiveBrowsingLevel,
    ...viewerImage,
  });
  return 'handled';
}

/**
 * PHASE 2 — App Dev Tunnel: OWNED, NON-APPROVED (real `apb_…`) SCOPED mint.
 *
 * The COMPANION to `tryDevTunnelScopedMint`, closing the SSR↔mint asymmetry for an
 * app that HAS a real AppBlock row but is NOT `approved`. The SSR dev route
 * (`resolveDevPageBlockForAuthor`) mounts an OWNED app at ANY status → the host
 * requests a token for `page_<apb_…>`. But `resolvePageBlock` requires
 * `status:'approved'`, and `tryDevTunnelScopedMint` only rescues the synthetic
 * `ephemeral-*` namespace — so a previously-approved app that is now suspended /
 * pending (re-submitted) / deprecated falls through BOTH branches to the bare 404,
 * which the host renders as "Couldn't authenticate this app". This branch mints a
 * SCOPED, forced-SFW, self-bound, budget-capped dev token for that case, reusing the
 * IDENTICAL audited clamp + budget + sign belt as the ephemeral path.
 *
 * PRODUCT INTENT (confirmed — this is NOT a suspension bypass or a bug): a suspended
 * (or pending / deprecated) app is DELIBERATELY still runnable by its OWNER, in the
 * owner's OWN dev tunnel ONLY — never publicly. Suspension blocks the PUBLIC listing +
 * public run, NOT the owner's own dev-tunnel dogfood: the owner must be able to keep
 * iterating on / diagnosing a suspended app to get it back into review. The action is
 * fully contained — self-bound (owner spends only their own Buzz), forced-SFW,
 * dev-budget-capped, tunnel- AND flag-gated, NON-public, with no cross-user spend and no
 * bounty attribution (the runtime row self-voids), and scope power bounded to the prior
 * moderator-`approvedScopes` snapshot (never the re-published manifest). A future
 * reader/moderator should NOT mistake this for a suspension escape hatch.
 *
 * SECURITY INVARIANTS (ALL required — a failure of any → 'continue' → the SAME bare
 * 404, no oracle, no mint):
 *   1. OWNERSHIP — `resolveOwnedNonApprovedPageBlock` enforces `app.userId === caller`
 *      IN the query. A non-owner requesting a suspended app's token gets the bare 404
 *      (no cross-user mint, no existence oracle).
 *   2. ACTIVE DEV TUNNEL — an ACTIVE `getActiveDevTunnel(caller, blockId)` is REQUIRED
 *      (the SAME check the ephemeral/scoped mint uses). No active tunnel → 404. This is
 *      NOT a general un-suspend: the app stays non-runnable publicly + without a tunnel.
 *   3. FLAG-GATED — behind `app-blocks-enabled` (the outer handler's `appBlocks` gate),
 *      `appBlocksAuthor`, AND the `app-blocks-dev-tunnel` kill-switch, all evaluated for
 *      the caller. Any off → 404. (No `unsubmitted-spend` flag: unlike a never-reviewed
 *      ephemeral app, this app's scopes ARE a prior moderator-approved snapshot.)
 *   4. SELF-BOUND — the token `sub` is the caller (the owner), so at RUNTIME it spends
 *      the caller's OWN Buzz, bounded by the per-call `buzzBudget` claim and the
 *      aggregate per-user / per-app caps in `reserveBlockBuzzSpendForClaims`. Budget =
 *      the manifest `page.buzzBudgetPerGen` clamped to the dev cap (default as the
 *      ephemeral path), forced-SFW.
 *      🔴 CORRECTED 2026-09-27: this invariant used to read "under
 *      `assertViewerIsAppDeveloper(sub)`", naming a call that is not on the submit
 *      path (see the Phase 2 branch's docblock above for the full correction). The
 *      SELF-BOUND `sub` in this invariant's own title is what does the work here —
 *      the token cannot spend anyone else's Buzz — not an author-flag re-check.
 *   5. SCOPES — sourced from the app's APPROVED SNAPSHOT (`approvedScopes`), NEVER the
 *      raw/re-published manifest, then run through the SAME `clampTunnelDeclaredScopes`
 *      belt (TUNNEL allowlist, no widening). No scope escalation.
 *   6. NO PUBLIC-PATH BYPASS — this ONLY affects the dev-tunnel mint (gated on an active
 *      tunnel for the caller). The public run-mint (`resolvePageBlock`) + SSR run page
 *      still require `status:'approved'` and are untouched — a suspended app stays
 *      non-runnable publicly.
 *
 * The token carries the app's REAL ids (unlike the synthetic ephemeral path), so the
 * runtime spend-attribution row resolves the real OauthClient and lands as a
 * `self_spend`-VOIDED row (spender == app owner) — no forged attribution, no bounty.
 */
async function tryDevTunnelOwnedNonApprovedMint(args: {
  req: NextApiRequest & { log?: Logger };
  res: NextApiResponse;
  appBlockId: string;
  blockInstanceId: string;
  slotId: string;
  sessionUser: SessionUser | undefined;
  userId: number | null;
  impersonatedBy: number | null;
}): Promise<'handled' | 'continue'> {
  const { req, res, appBlockId, blockInstanceId, slotId, sessionUser, userId, impersonatedBy } =
    args;

  // Cookie-authed author only. This branch is the REAL-id companion to
  // tryDevTunnelScopedMint — the synthetic ephemeral namespace is handled THERE, so
  // an `ephemeral-*` id is not ours.
  if (userId == null || !sessionUser) return 'continue';
  if (appBlockId.startsWith(EPHEMERAL_APP_ID_PREFIX)) return 'continue';
  // The instance id is `page_<appBlockId>` by construction; a mismatch is not a
  // legitimate dev mint.
  if (blockInstanceId !== `${PAGE_INSTANCE_PREFIX}${appBlockId}`) return 'continue';
  if (sessionUser.bannedAt) return 'continue';

  // Author capability + dev-tunnel kill-switch (both fail-closed). Dynamic import so
  // the flag module isn't eager-loaded on the prod-mint import path. NO
  // unsubmitted-spend flag: the scope source is a prior moderator-approved snapshot,
  // not a never-reviewed manifest.
  const { isAppBlocksAuthorEnabled, isAppBlocksDevTunnelEnabled } = await import(
    '~/server/services/app-blocks-flag'
  );
  if (!(await isAppBlocksAuthorEnabled({ user: sessionUser }))) return 'continue';
  if (!(await isAppBlocksDevTunnelEnabled({ user: sessionUser }))) return 'continue';

  // Soft-delete gate (M1 parity with the prod path + the ephemeral branch).
  const userRow = await dbWrite.user.findUnique({
    where: { id: userId },
    select: { deletedAt: true, bannedAt: true, muted: true },
  });
  if (!userRow || userRow.deletedAt || userRow.bannedAt) return 'continue';

  // OWNERSHIP + NON-APPROVED resolve (any refusal → bare null → 404, no oracle). The
  // resolver enforces `app.userId === caller` AND `status != approved` in the query.
  const app = await BlockRegistry.resolveOwnedNonApprovedPageBlock(appBlockId, userId, {
    db: 'write',
  });
  if (!app) return 'continue';

  // Belt-and-suspenders: the page slot must be a real page slot.
  if (!isPageSlot(slotId)) return 'continue';

  // ACTIVE dev tunnel REQUIRED (invariant 2). NOT a general un-suspend: without an
  // active tunnel for (caller, slug) this app cannot mint. Resolved server-side from
  // (userId, blockId) — the SAME check the ephemeral/scoped mint + the runtime
  // per-session spend backstop use.
  const { getActiveDevTunnel } = await import('~/server/services/blocks/dev-tunnel.service');
  const tunnel = await getActiveDevTunnel(userId, app.blockId);
  if (!tunnel) return 'continue';

  // SCOPE SOURCE = the app's APPROVED SNAPSHOT (moderator-reviewed, pinned) — NEVER
  // the raw manifest. Clamped through the SAME tunnel belt as the ephemeral path
  // (TUNNEL allowlist, no OAuth ceiling, no widening; force-adds user:read:self).
  //
  // 🔴 LOAD-BEARING INVARIANT — the spend safety of this whole branch rests on:
  //   `approvedScopes` is non-empty  ⟹  the app was moderator-approved at some point.
  // `approvedScopes` is written ONLY by the mod-approval flow (it snapshots the scopes a
  // moderator signed off on). A NEVER-approved app therefore has `approvedScopes = []`,
  // and `clampTunnelDeclaredScopes([])` cannot invent `ai:write:budgeted` — so its dev
  // token is READ-ONLY and can spend NOTHING. That is the only thing stopping this branch
  // from minting a spend-capable token for an app no moderator ever vetted. Any future
  // code that writes `approvedScopes` OUTSIDE the mod-approval flow (e.g. copying the raw
  // manifest scopes into it) would silently break dev-tunnel spend safety here.
  const clamped = clampTunnelDeclaredScopes(app.approvedScopes);
  const granted = userRow.muted ? withoutSpendScope(clamped) : clamped;
  // BUDGET = the manifest's page.buzzBudgetPerGen (clamped to the dev cap), defaulting
  // as the ephemeral path when absent. Only meaningful if ai:write:budgeted survived.
  const manifestBudget = parseManifestBuzzBudget((app.manifest as { page?: unknown }).page);
  const buzzBudget = resolveDevBuzzBudget(granted, undefined, manifestBudget);

  const wantsOauth = tunnel.declaredAuth
    ? tunnel.declaredAuth === 'oauth'
    : manifestWantsOauthToken(app.manifest);
  // The hub mints nothing for a suspended app's client; its owner keeps the dev-scoped token below.
  const oauth =
    wantsOauth && env.APP_BLOCK_OAUTH_TOKENS_ENABLED
      ? await mintDevTunnelOauth({
          userId,
          clientId: app.appId,
          scopes: granted,
          impersonatedBy,
        }).catch((err) => {
          if (isAppTokenRefusedError(err)) return null;
          throw err;
        })
      : null;

  // SIGN with the app's REAL ids (appId/appBlockId/blockId), the client's page
  // instance id, self-bound sub, forced-SFW, dev-capped budget, dev:true (4h).
  const result =
    oauth ??
    (await signDevScopedPageToken({
      userId,
      signBlockId: app.blockId,
      signAppId: app.appId,
      signAppBlockId: app.appBlockId,
      blockInstanceId,
      granted,
      buzzBudget,
    }));

  // MINT-TIME AUDIT (parity with the ephemeral branch): the forensic record of
  // granting a (possibly spend-capable) dev token to a NON-approved owned app. Never
  // the token itself. DUAL-SINKED to Axiom AND stdout for the reason given at the
  // ephemeral branch's audit above (`src/server/logging/mint-audit-stdout.ts`).
  const mintAudit = {
    status: app.status,
    userId,
    slug: app.blockId,
    sessionId: tunnel.sessionId,
    scopes: granted,
    spendGranted: granted.includes('ai:write:budgeted'),
    kind: oauth ? 'oauth' : 'block',
  };
  req.log?.info('app-blocks.dev-tunnel.owned-nonapproved-mint', mintAudit);
  emitMintAuditToStdout('app-blocks.dev-tunnel.owned-nonapproved-mint', mintAudit);

  // See the ephemeral branch above: forced-SFW is the DOMAIN half only.
  const effectiveBrowsingLevel = viewerEffectiveBrowsingLevel({
    req,
    sessionUser,
    maxBrowsingLevel: FORCED_SFW_CEILING,
  });
  const viewerImage = await mintViewerImage({
    userId,
    scopes: granted,
    maxBrowsingLevel: FORCED_SFW_CEILING,
    viewerBrowsingLevel: effectiveBrowsingLevel,
    log: req.log,
  });

  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json({
    token: result.token,
    expiresAt: result.expiresAt,
    kind: oauth ? 'oauth' : 'block',
    scopes: granted,
    buzzBudget,
    needsConsent: false,
    missingScopes: [],
    domain: null,
    maxBrowsingLevel: FORCED_SFW_CEILING,
    effectiveBrowsingLevel,
    ...viewerImage,
  });
  return 'handled';
}

/**
 * PHASE 3 — PRIVATE RUN of a DELISTED / SUSPENDED app's ALREADY-DEPLOYED bundle, for
 * its OWNER, an ACCEPTED listing collaborator, or a MODERATOR.
 *
 * ── HOW IT DIFFERS FROM PHASE 2, WHICH IT SITS DIRECTLY AFTER ────────────────────
 * PHASE 2 (`tryDevTunnelOwnedNonApprovedMint`) serves the OWNER'S LOCAL CODE through an
 * ACTIVE DEV TUNNEL. PHASE 3 serves the app's DEPLOYED bundle at its real origin, and
 * requires NO tunnel. The two are MUTUALLY EXCLUSIVE BY CONSTRUCTION in the direction
 * that matters: PHASE 2 requires a tunnel, so a tunnelled owner is handled there and
 * never reaches this branch — which is deliberate, because when a tunnel exists the
 * author's local code is the artifact they asked for. An owner WITHOUT a tunnel falls
 * through to here and gets the deployed bundle instead of a 404.
 *
 * 🔴 ORDERING IS THEREFORE LOAD-BEARING AND NOT ALPHABETICAL. Placing PHASE 3 before
 * PHASE 2 would silently take the dev tunnel away from every owner of a suspended app:
 * both branches would match, and the first one wins.
 *
 * ── SECURITY INVARIANTS (any failure → 'continue' → the SAME bare 404) ───────────
 *  1. ACCESS — `resolvePrivateRunAccess`, the ONE predicate the SSR route also calls.
 *     It resolves the role through the REAL `resolveAppAccess` rather than a
 *     re-implementation, which is the whole point: the defect that created PHASE 2 was
 *     an SSR↔mint asymmetry where SSR allowed what the mint refused.
 *  2. FLAG — `isAppBlocksPrivateRunEnabled`, evaluated FOR THE CALLER, and NOTHING
 *     ELSE. 🔴 Do NOT add `isAppBlocksAuthorEnabled`: it would refuse a moderator who
 *     has never published an app, i.e. the audience this branch exists for.
 *  3. SELF-BOUND — the token `sub` is the VIEWER in every audience, so nobody ever
 *     spends another user's Buzz. This is the invariant that actually bounds spend
 *     here; it is not an author-flag re-check.
 *  4. SCOPES — `clampPrivateRunScopes(app.approvedScopes, audience)`: the moderator-
 *     approved SNAPSHOT, never the re-published manifest, then the tunnel belt, then
 *     the tip-rail strip, then the editor read-only strip. An app with
 *     `approvedScopes: []` mints a VALID token that can spend nothing.
 *  5. DEPLOY GATE — inside the predicate, LAST. A never-deployed app is refused with
 *     the bare 404, NOT the public path's `409 'Block is not yet deployed'`, which
 *     would be an existence oracle.
 *  6. NO `dev: true` — `reserveAppSpend` (the per-app velocity cap) is skipped for a
 *     `dev` token, so a `dev` private-run token would hand every admitted viewer an
 *     uncapped per-app surface on an app the platform has taken down. Enforced three
 *     times over: here (we call the private-run signer), at the signer (throws), and
 *     at the verifier (rejects the pair).
 *  7. NO PUBLIC-PATH BYPASS — `resolvePageBlock` and `resolvePageBlockBySlug` keep
 *     `status: 'approved'` and are untouched. A suspended app stays non-runnable
 *     publicly, and the store stays hidden.
 *
 * PRODUCT INTENT (this is NOT a suspension bypass): a delist removes the PUBLIC
 * listing and the PUBLIC run. It does not, and should not, stop the owner iterating to
 * get the app back into review, a collaborator diagnosing it, or a moderator
 * reproducing what got it taken down. The action is fully contained — self-bound,
 * forced-SFW, budget-capped per call AND per (viewer, app), scope-clamped to the prior
 * approval snapshot with the tip rail removed, flag-gated, and non-public.
 */
async function tryPrivateRunMint(args: {
  req: NextApiRequest & { log?: Logger };
  res: NextApiResponse;
  appBlockId: string;
  blockInstanceId: string;
  slotId: string;
  sessionUser: SessionUser | undefined;
  userId: number | null;
  impersonation: Impersonation | null;
  startedAtMs: number;
}): Promise<'handled' | 'continue'> {
  const { req, res, appBlockId, blockInstanceId, slotId, sessionUser, userId, impersonation } =
    args;

  // Cookie-authed caller only, and the REAL-id namespace only — the synthetic
  // `ephemeral-*` ids belong to PHASE 2's own branch and have no deployed bundle.
  if (userId == null || !sessionUser) return 'continue';
  if (appBlockId.startsWith(EPHEMERAL_APP_ID_PREFIX)) return 'continue';
  // ⚠️ STRUCTURALLY UNREACHABLE ON THIS PATH, AND SAID SO RATHER THAN LEFT TO READ AS A
  // GATE. The caller derives `appBlockId` BY SLICING this very string
  // (`blockInstanceId.slice(PAGE_INSTANCE_PREFIX.length)`) after the handler's own gate
  // has already required the `page_` prefix — so `page_${appBlockId}` reconstructs
  // `blockInstanceId` exactly, always, and this comparison can never be true. PHASE 2
  // carries the identical line with the identical property; this is a copy of that
  // belt, kept for symmetry with the branch beside it rather than deleted, because the
  // two branches being byte-comparable is worth more than one dead line is worth
  // removing.
  //
  // 🔴 IT IS DELIBERATELY NOT TESTED, and that is the point of this comment. A test
  // asserting "a mismatched instance id is refused" CANNOT construct the input on this
  // path, so it would either pass vacuously or be written against a different branch
  // and read as coverage for this one. An unreachable guard that nobody has claimed is
  // tested is harmless; one that appears in a coverage list stops the next person
  // looking for the real gate — which is the handler's `startsWith` check plus this
  // derivation.
  if (blockInstanceId !== `${PAGE_INSTANCE_PREFIX}${appBlockId}`) return 'continue';
  // Belt-and-suspenders: the page slot must be a real page slot.
  if (!isPageSlot(slotId)) return 'continue';

  // FLAG, evaluated for THIS caller. Dynamic import so the flag module stays off the
  // prod-mint import path, matching PHASE 2.
  const { isAppBlocksPrivateRunEnabled } = await import('~/server/services/app-blocks-flag');
  const privateRunEnabled = await isAppBlocksPrivateRunEnabled({ user: sessionUser });

  // ACCESS — the shared predicate. `db: 'write'` so a freshly-suspended, freshly-
  // relisted or freshly-seated row cannot be read through a replication-lag window in
  // either direction; the whole mint reads the primary for this reason.
  //
  // 🔴 SOFT-DELETE / BAN ARE RE-READ FROM THE PRIMARY *INSIDE* THE PREDICATE, and this
  // branch therefore performs NO copy of its own — see the note where THIS BRANCH's copy
  // used to be, below. (It said "PHASE 2's copy" for one commit, which was wrong twice
  // over: PHASE 2's copies were never removed and are ABOVE, not below —
  // `tryDevTunnelScopedMint` and `tryDevTunnelOwnedNonApprovedMint` each still hold one.
  // A reader following that pointer for PHASE 2's check landed on a note saying it had
  // been deleted.) (This comment said the re-read was "kept here too, below" for one
  // commit after the read had moved; two comments in one function then gave opposite
  // instructions, and the stale one was the first a reader hit while looking for the
  // check. Corrected rather than deleted, because the property it describes — a session
  // that survived a soft-delete must not mint — is still the requirement.)
  const { resolvePrivateRunAccess } = await import(
    '~/server/services/blocks/private-run-access.service'
  );
  const access = await resolvePrivateRunAccess({
    by: { appBlockId },
    viewer: sessionUser,
    db: 'write',
    privateRunEnabled,
  });

  // 🔴 EVERY REFUSAL MAPS TO THE SAME `'continue'`, WHICH THE CALLER TURNS INTO THE
  // PRE-EXISTING BARE 404. The predicate's `reason` is rich on purpose — it feeds the
  // audit line below and the guard tests — and it must NEVER reach the response. A
  // status code or body that varies by reason is an existence oracle: it would tell an
  // unauthenticated prober whether a slug exists and whether it is theirs.
  if (!access.allowed) {
    // AUDIT THE REFUSAL. Same dual sink as the grant, so "who tried to privately run
    // what, and which gate stopped them" is answerable — and it is the only place that
    // question CAN be answered, because the response is a bare 404 that says nothing.
    // Flags and identifiers only.
    //
    // 🔴 EXCEPT `flag-off`, WHICH IS DELIBERATELY NOT LOGGED, AND THE REASON IS VOLUME
    // RATHER THAN TASTE. That gate is answered before any database read, so it is the
    // CHEAPEST request in the set and the one an unauthenticated-but-signed-in prober
    // can issue for any `page_<anything>` id that the public mint and PHASE 2 both
    // miss. With the flag off — the shipping state — logging it would write two records
    // per such request, forever, carrying no information at all: "the feature is
    // disabled" is already known from the flag. The SSR route declines to log for
    // exactly this reason, and the two surfaces taking opposite decisions on the same
    // enumerable input is what review caught.
    //
    // Every OTHER reason is logged. ⚠️ AND THE JUSTIFICATION FOR THAT IS NARROWER THAN
    // THIS COMMENT FIRST CLAIMED — it said "each of them means a real app was resolved
    // and a real gate refused a real viewer", which is FALSE for `no-app`, `approved`
    // and `not-a-page`: `no-app` is produced for any `page_<garbage>` id and is
    // therefore the highest-volume enumerable reason after `flag-off`.
    //
    // It is still the right call, for a different reason: `no-app` at volume is exactly
    // how you would DETECT enumeration, so it earns its lines in a way `flag-off` never
    // did. The bound is the per-IP limit (the per-(subject,instance) bucket keys on the
    // instance id, so a prober rotating ids never exhausts it). If that volume ever
    // matters, SAMPLE `no-app` rather than dropping it — dropping it removes the signal.
    //
    // 🔴 A SEPARATE EVENT NAME FROM THE GRANT, NOT `outcome` ON ONE NAME. Two reasons,
    // and the second is the one that decided it. (a) A log store can then count
    // refusals without parsing a field. (b) `mint-audit-stdout.call-site-ledger`
    // enumerates emit sites as a LIST, not a set, so it also implicitly asserts ONE
    // site per event name — emitting one name from two sites made that ledger red, and
    // the alternative was to dedupe its comparison, which would have quietly removed a
    // property it was enforcing. Splitting the name keeps that guard intact.
    //
    // 🔴 AND THE NAME CONTAINS "mint" ON PURPOSE. That ledger's Axiom-side scan filters
    // its population with `/mint/i`, deliberately a SUBSTRING match because an anchored
    // suffix was once escapable by spelling. A ledgered event NOT containing "mint" is
    // the inverse hole: it appears in the stdout population, is filtered out of the
    // Axiom one, and reads as "mirrored but the rich sink was dropped". `mint-refused`
    // satisfies the filter and is the accurate name — this IS a refused mint — so the
    // guard needed no widening.
    if (access.reason !== 'flag-off') {
      const refusalAudit = {
        outcome: 'refused',
        reason: access.reason,
        userId,
        appBlockId,
      };
      req.log?.info('app-blocks.private-run.mint-refused', refusalAudit);
      emitMintAuditToStdout('app-blocks.private-run.mint-refused', refusalAudit);
    }
    return 'continue';
  }

  const app = access.block;

  if (!ratingAllowedOnHost(app.contentRating, req.headers.host ?? '')) {
    res.status(403).json({ error: 'This app is only available on civitai.red.' });
    return 'handled';
  }
  // Owners and moderators get no exemption from the browsing level.
  if (hiddenByViewerBrowsingLevel(app.contentRating, req, sessionUser)) {
    res.status(403).json({ error: 'This app is hidden by your browsing settings.' });
    return 'handled';
  }

  // 🔴 NO SOFT-DELETE / BAN RE-READ HERE — `resolvePrivateRunAccess` owns it, against
  // the PRIMARY, and refuses `viewer-ineligible`. This branch used to perform its own
  // copy (the fourth in this file), which is what created the asymmetry review found:
  // the mint re-read the row authoritatively and the SSR route did not, so a
  // soft-deleted viewer whose session lacked `deletedAt` got a full render and only then
  // failed here. One read in the shared predicate serves both callers and removes the
  // copy. Do not re-add it: a second read cannot make the answer more true, and a
  // divergence between the two callers is the one defect this predicate exists to
  // prevent.

  // SCOPES — the approved snapshot through the private-run clamp. See
  // `clampPrivateRunScopes` for all three steps and why the editor strip is there.
  if (
    impersonation &&
    (access.audience !== 'owner' ||
      !(await admitImpersonatedMint({ impersonation, userId, appBlockId: app.appBlockId })))
  ) {
    refuseWhileImpersonating({ impersonatedBy: impersonation.impersonatedBy }, res);
    return 'handled';
  }
  const clamped = clampPrivateRunScopes(app.approvedScopes, access.audience);
  const unmuted = access.viewerMuted ? withoutSpendScope(clamped) : clamped;
  const staff = impersonation
    ? await resolveStaffActAs({ ...impersonation, userId }, app.appBlockId)
    : null;
  const granted = impersonation ? impersonatedMintScopes(unmuted, staff) : unmuted;
  // BUDGET — the manifest's `page.buzzBudgetPerGen` clamped to the dev cap, defaulting
  // as every other non-public page path does. Only meaningful if `ai:write:budgeted`
  // survived the clamp, which it never does for an editor.
  const manifestBudget = parseManifestBuzzBudget((app.manifest as { page?: unknown }).page);
  const buzzBudget = resolveDevBuzzBudget(granted, undefined, manifestBudget);

  // SIGN with the app's REAL ids. 🔴 THE REAL IDS ARE A DELIBERATE DIVERGENCE FROM THE
  // REVIEW SANDBOX, which signs a non-resolving synthetic `pending-<id>` to make both
  // money rails miss. Copying that here would break three things this surface needs:
  // per-app storage namespacing (`apps:storage:*` resolves against the real app), the
  // ban-revocation instance id `page_<appBlockId>` (which this token inherits for
  // free), and every runtime metric label. The money rails are closed EXPLICITLY
  // instead, by the signed `privateRun` claim's two arms.
  //
  // No OAuth branch: a private run is a first-party diagnostic surface on a taken-down
  // app, and minting a hub OAuth token for one would widen the credential surface for
  // no stated need.
  const result = await signPrivateRunPageToken({
    userId,
    signBlockId: app.blockId,
    signAppId: app.appId,
    signAppBlockId: app.appBlockId,
    blockInstanceId,
    granted,
    buzzBudget,
    audience: access.audience,
    impersonation: impersonation
      ? { ...impersonation, ...(staff ? { staffActAs: true as const } : {}) }
      : undefined,
  });
  if (impersonation && (await mintRacedImpersonationCut(impersonation, userId, args.startedAtMs))) {
    refuseWhileImpersonating({ impersonatedBy: impersonation.impersonatedBy }, res);
    return 'handled';
  }
  if (
    impersonation &&
    !(await recordImpersonatedMint({
      impersonation,
      userId,
      appBlockId: app.appBlockId,
      appId: app.appId,
      blockInstanceId,
      scopes: granted,
      jti: result.jti,
      expiresAt: result.expiresAt,
      path: 'private_run',
      staffActAs: staff !== null,
    }))
  ) {
    res.status(503).json({ error: 'Audit unavailable' });
    return 'handled';
  }

  // MINT-TIME AUDIT — the forensic record of granting a (possibly spend-capable) token
  // for an app the platform has taken down. Never the token itself. DUAL-SINKED to
  // Axiom AND stdout for the reason given at PHASE 2's audit.
  //
  // 🔴 THIS LINE IS WHERE THE AUDIENCE LIVES, and that is a design decision recorded in
  // two other files: the attribution void arm is deliberately audience-BLIND so it
  // holds for whichever audiences the clamp admits, so "how many private runs, by whom,
  // on what" is answerable HERE and nowhere else. `MintAuditFields` permits only flat
  // scalars and scalar arrays — that narrowness IS the non-throwing guarantee; do not
  // widen it to carry a nested object.
  const mintAudit = {
    outcome: 'granted',
    status: app.status,
    listingStatus: app.listingStatus,
    audience: access.audience,
    userId,
    slug: app.blockId,
    appBlockId: app.appBlockId,
    scopes: granted,
    spendGranted: granted.includes('ai:write:budgeted'),
    kind: 'block',
  };
  req.log?.info('app-blocks.private-run.mint', mintAudit);
  emitMintAuditToStdout('app-blocks.private-run.mint', mintAudit);

  // Forced-SFW is the DOMAIN half only; see PHASE 2's identical note.
  const effectiveBrowsingLevel = viewerEffectiveBrowsingLevel({
    req,
    sessionUser,
    maxBrowsingLevel: FORCED_SFW_CEILING,
  });
  const viewerImage = await mintViewerImage({
    userId,
    scopes: granted,
    maxBrowsingLevel: FORCED_SFW_CEILING,
    viewerBrowsingLevel: effectiveBrowsingLevel,
    log: req.log,
  });

  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json({
    token: result.token,
    expiresAt: result.expiresAt,
    kind: 'block',
    scopes: granted,
    buzzBudget,
    // No consent round-trip on this surface: the scope set is the prior approval
    // snapshot, not a consent-gated request, and a grant would re-mint a WIDER token at
    // the request of code the platform has taken down.
    needsConsent: false,
    missingScopes: [],
    domain: null,
    maxBrowsingLevel: FORCED_SFW_CEILING,
    effectiveBrowsingLevel,
    ...viewerImage,
  });
  return 'handled';
}

const blockTokensHandler = withAxiom(async function handler(
  req: NextApiRequest,
  res: NextApiResponse
) {
  const startedAtMs = Date.now();
  const cors = setSameOriginCors(req, res);
  if (cors === 'handled') return;

  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Method not allowed' });
    return;
  }

  if (!env.BLOCK_TOKEN_PRIVATE_KEY || !env.BLOCK_TOKEN_PUBLIC_KEY) {
    res.status(503).json({ error: 'Block tokens not configured' });
    return;
  }

  // H-2 / H2: the App Blocks feature-flag gate for this route is the PER-USER
  // `getFeatureFlags({ user }).appBlocks` check below (after the session load).
  // The previous GLOBAL pre-check here (`isAppBlocksEnabled()` with no user)
  // could never match the live `moderators`-segmented flag, so it 503'd EVERY
  // caller — including moderators — before the per-user gate ran (the H2
  // divergence). Removing it lets the per-user gate be authoritative: a mod
  // passes, a non-mod / anon caller is still refused (403) before any DB read.

  // A recipe runner's mint takes its own path, before the per-IP limit: one runner address
  // serves many users, and it authenticates with its OAuth token, never a session.
  if (isRunnerMintRequest(req.body)) return handleRunnerMint(req, res);
  // A delegate agent's mint likewise: its OAuth token names the client, the client's binding the app.
  if (isDelegateMintRequest(req.body)) return handleDelegateMint(req, res);

  const parsed = requestSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid request body', details: parsed.error.flatten() });
    return;
  }
  const { blockInstanceId, slotContext, devTunnel, runningVersionSha, mountId } = parsed.data;

  // H3 order: per-IP rate limit FIRST (before any DB read). The per-(subject,
  // instance) limit runs after the session lookup but BEFORE findUnique.
  const clientIp = getClientIp(req);
  const ipOk = await checkPerIpRateLimit(clientIp);
  if (!ipOk) {
    // Both mint limits are fixed windows read without their TTL: the window bounds the wait.
    sendAppRateLimited(
      res,
      appRateLimitMeta('apps.block-token-mint-ip', PER_IP_RATE_LIMIT_WINDOW_SECONDS),
      'Rate limit exceeded'
    );
    return;
  }

  const session = await getApiAuthSession({ req, res }, { whenBanned: 'refuse' });
  if (session === false) return;
  if (!requireFullScopeSession(req, res)) return;
  const userId = session?.user?.id ?? null;
  const impersonation = sessionImpersonation(session);
  if (
    session?.impersonatedBy != null &&
    (!impersonation || userId == null || devTunnel === true || slotContext.entityType !== 'none')
  ) {
    refuseWhileImpersonating(session, res);
    return;
  }

  // Graduation gate: who may mint a block token is governed by the `appBlocks`
  // feature flag, evaluated for THIS caller (possibly anon), and system accounts
  // are refused whatever the flag says. Today the flag is `availability: ['mod']`,
  // so anon/non-mod callers fail the flag and are refused. When the flag is later
  // widened (preview/GA → `['user']`/`['public']` via Flipt or the registry),
  // anon/non-mod callers start passing here and the anon-scope stripping below
  // keeps the issued token safe (no money/self scope).
  //
  // Block tokens are the linchpin — the entire block-token runtime (workflow
  // submit/poll/cancel/estimate, KV storage, /blocks/me) is reachable only with
  // a minted token. The per-call assertViewerIsModerator checks in blocks/apps
  // routers remain the defense-in-depth layer on top of this. Evaluate right
  // after the session load (before the per-(subject,instance) rate-limit +
  // resolveBlockInstance DB read) so a refused caller can't probe install
  // existence or consume those buckets.
  const appBlocksAvailable = getFeatureFlags({ user: session?.user, req }).appBlocks;
  if (!appBlocksAvailable || isSystemAccountMeta(session?.user?.meta)) {
    res.status(403).json({ error: 'Apps are not available to this account' });
    return;
  }

  // M1: gate banned and deleted users at issuance. Muted users can still
  // hold read-tokens (they can still see the page) but downstream interaction
  // routes enforce their own mute gates. Deleted accounts are rejected — a
  // valid session that survived a soft-delete shouldn't mint new tokens.
  if (session?.user) {
    const u = session.user;
    if (u.bannedAt) {
      res.status(403).json({ error: 'banned' });
      return;
    }
    // SessionUser may or may not carry deletedAt depending on the auth path;
    // we re-read it from dbWrite below if needed. Keep this guard cheap.
  }

  // H3: per-(subject, instance) rate limit BEFORE findUnique. The IP gate
  // already ran; this catches credentialed brute-force from many IPs.
  // For anon callers the bucket also includes clientIp so an unauthenticated
  // attacker can't fresh-mint a bucket by rotating blockInstanceId strings.
  const instanceOk = await BlockTokenService.checkRateLimit(userId, blockInstanceId, clientIp);
  if (!instanceOk) {
    sendAppRateLimited(
      res,
      appRateLimitMeta('apps.block-token-mint', BLOCK_TOKEN_MINT_RATE_LIMIT.windowSeconds),
      'Rate limit exceeded'
    );
    return;
  }

  // Entity dispatch (W10). `entityType` is the discriminator: a `none` request
  // is a STATELESS full-page app (entity=none), everything else is the
  // historical MODEL path. The two paths resolve the approved AppBlock
  // differently but converge on the same scope-intersection + sign logic below.
  const entityType: 'model' | 'none' = slotContext.entityType === 'none' ? 'none' : 'model';

  // The resolved install shape both paths feed into the scope/sign logic.
  // For a page there is no install row, so modelId is null and installedBy is
  // null (no per-content owner); settings are empty.
  type ResolvedForMint = {
    appBlock: NonNullable<
      Awaited<ReturnType<typeof BlockRegistry.resolveBlockInstance>>
    >['appBlock'];
    modelId: number | null;
    slotId: string;
    installedByUserId: number | null;
    settings: Record<string, unknown>;
  };
  let resolved: ResolvedForMint | null = null;

  // Discriminate on slotContext.entityType (the zod union discriminator) so TS
  // narrows `slotContext` to the model variant (with `modelId`) in the else.
  if (slotContext.entityType === 'none') {
    // PAGE PATH (W10) — stateless, viewer-scoped, NO money scopes.
    //
    // Gate 1: the dedicated `appBlocksPages` flag must be available to this
    // caller (in addition to the master `appBlocks` gate above). So the page
    // surface enables independently and stays dark until its own flag is lit.
    const pagesAvailable = getFeatureFlags({ user: session?.user, req }).appBlocksPages;
    if (!pagesAvailable) {
      res.status(403).json({ error: 'App pages are not available to this account' });
      return;
    }
    // Gate 2: the slot must be a registered PAGE slot (defense in depth — a
    // page request carrying a model slotId is rejected, not silently coerced).
    if (!isPageSlot(slotContext.slotId)) {
      res.status(400).json({ error: 'entityType=none requires a page slot' });
      return;
    }
    // Gate 3: the instance id MUST be the synthetic `page_<appBlockId>` form.
    // The page surface has no other id namespace; reject anything else so a
    // model/synthetic id can't be smuggled into the page path.
    if (!blockInstanceId.startsWith(PAGE_INSTANCE_PREFIX)) {
      res.status(400).json({ error: 'page tokens require a page_<appBlockId> instance id' });
      return;
    }
    const appBlockId = blockInstanceId.slice(PAGE_INSTANCE_PREFIX.length);
    const resolvedPage = await BlockRegistry.resolvePageBlock(appBlockId, { db: 'write' });
    // 🔴 THE LISTING'S VISIBILITY LEVEL — the same gate the `/apps/run/<slug>` SSR applies
    // (`pageAppRunVisibleTo`). A viewer the level excludes is folded into the resolver's own
    // `null`, so they fall through the same PHASE 2/3 branches as a missing app (each refuses
    // an approved app for a non-owner) to the same bare 404. Without this the run page would
    // 404 while a hand-built `page_<id>` request still minted a token for the app.
    // Imported here, like the PHASE 2/3 branches, so the listing modules stay off the mint's
    // import path.
    let page: typeof resolvedPage = null;
    if (resolvedPage) {
      const [{ pageAppRunVisibleTo }, { readAppBlockListingVisibility }] = await Promise.all([
        import('~/server/services/blocks/page-run-visibility.service'),
        import('~/server/services/blocks/app-listing-visibility.service'),
      ]);
      const admitted = await pageAppRunVisibleTo({
        appBlockId,
        level: await readAppBlockListingVisibility({ appBlockId }, dbWrite),
        viewer: session?.user,
        db: 'write',
      });
      if (admitted) page = resolvedPage;
    }
    if (!page && impersonation) {
      const privateRunMint = await tryPrivateRunMint({
        req,
        res,
        appBlockId,
        blockInstanceId,
        slotId: slotContext.slotId,
        sessionUser: session?.user,
        userId,
        impersonation,
        startedAtMs,
      });
      if (privateRunMint === 'handled') return;
      res.status(404).json({ error: 'Page app not found' });
      return;
    }
    if (!page) {
      // PHASE 2 — before the bare 404, try the App Dev Tunnel author-own SCOPED
      // mint (pre-approval ephemeral app the caller OWNS). Any non-match / refusal
      // returns 'continue' → the SAME bare 404 (no ownership/existence oracle).
      const devMint = await tryDevTunnelScopedMint({
        req,
        res,
        appBlockId,
        blockInstanceId,
        slotId: slotContext.slotId,
        sessionUser: session?.user,
        userId,
        impersonatedBy: session?.impersonatedBy ?? null,
      });
      if (devMint === 'handled') return;
      // PHASE 2 (owned non-approved) — a REAL `apb_…` page id the caller OWNS but
      // that is NOT approved (suspended / pending / deprecated). Same audited belt,
      // gated on an ACTIVE dev tunnel for the caller; any non-match → 'continue' →
      // the SAME bare 404 (no oracle). Mutually exclusive with the ephemeral branch
      // above (that one matches ONLY `ephemeral-*` ids; this one matches ONLY real
      // ids), so exactly one can ever handle a given request.
      const ownedMint = await tryDevTunnelOwnedNonApprovedMint({
        req,
        res,
        appBlockId,
        blockInstanceId,
        slotId: slotContext.slotId,
        sessionUser: session?.user,
        userId,
        impersonatedBy: session?.impersonatedBy ?? null,
      });
      if (ownedMint === 'handled') return;
      // PHASE 3 — PRIVATE RUN of a DELISTED / SUSPENDED app's already-DEPLOYED bundle,
      // for its owner, an accepted listing collaborator, or a moderator. Requires NO
      // dev tunnel, which is what makes it mutually exclusive with PHASE 2 above: a
      // tunnelled owner is already handled there and never arrives here, so the
      // author's local code keeps winning whenever a tunnel exists. Any non-match /
      // refusal → 'continue' → the SAME bare 404 below (no role, status, deploy or
      // existence oracle).
      const privateRunMint = await tryPrivateRunMint({
        req,
        res,
        appBlockId,
        blockInstanceId,
        slotId: slotContext.slotId,
        sessionUser: session?.user,
        userId,
        impersonation: null,
        startedAtMs,
      });
      if (privateRunMint === 'handled') return;
      // Missing / not-approved / not-a-page / not-yours / not-deployed app → 404
      // (never leaks which).
      res.status(404).json({ error: 'Page app not found' });
      return;
    }
    // W10 generation spend: a page is stateless (no install settings row), so
    // its per-gen Buzz budget is sourced from the APPROVED manifest's
    // `page.buzzBudgetPerGen` field rather than from install settings. We map it
    // onto the same `buzz_budget_per_gen` settings key the model path uses, so
    // the existing resolveBuzzBudget(install.settings) calls below treat pages
    // and model slots IDENTICALLY — the same arbiter, the same clamp, the same
    // 422 on a non-positive value:
    //   - manifest declares a finite number   → pass it through verbatim;
    //     resolveBuzzBudget clamps >CAP to CAP and turns <=0 into the 0 sentinel
    //     → 422 INVALID_BUZZ_BUDGET (fail-closed, never a silent 0-budget token).
    //   - manifest omits it / non-number      → settings stay EMPTY so
    //     resolveBuzzBudget falls back to BUZZ_BUDGET_DEFAULT.
    // Passing a number through unconditionally (not pre-filtering to >0) keeps
    // a non-positive manifest budget a HARD ERROR rather than a silent default,
    // matching the model-slot contract.
    const pageManifest = (page.appBlock.manifest ?? {}) as {
      page?: { buzzBudgetPerGen?: unknown };
    };
    const manifestBudget = pageManifest.page?.buzzBudgetPerGen;
    const pageSettings: Record<string, unknown> =
      typeof manifestBudget === 'number' && Number.isFinite(manifestBudget)
        ? { buzz_budget_per_gen: manifestBudget }
        : {};
    resolved = {
      appBlock: page.appBlock,
      modelId: null,
      slotId: slotContext.slotId,
      installedByUserId: null,
      settings: pageSettings,
    };
  } else {
    // MODEL PATH (unchanged). Use dbWrite (primary) so a freshly-suspended
    // block can't be installed through a replication-lag window.
    // resolveBlockInstance handles all four blockInstanceId namespaces (real
    // install `bki_*`, platform default `pdb_*`, publisher subscription
    // `bus_pub_*`, viewer subscription `bus_view_*`) and re-validates the
    // caller's (modelId, slotId) claim against the source row — for synthetic
    // ids that's the only cross-check, since the row itself isn't per-model.
    //
    // 🔴 A `page_<appBlockId>` id is minted ONLY by the page branch above. `resolveBlockInstance`
    // also resolves `page_` ids (for buzz-attribution re-derivation), but without the page
    // branch's gates — above all the listing-level run gate (`pageAppRunVisibleTo`) — so a body
    // that leaves out `entityType: 'none'` must not reach it here. Refused as the same 404 an
    // unknown install gets. Every in-repo page host sends `entityType: 'none'`.
    if (blockInstanceId.startsWith(PAGE_INSTANCE_PREFIX)) {
      res.status(404).json({ error: 'Block install not found' });
      return;
    }
    // Gate: the model-page slot's own flag (`canMountModelSlot` = `appBlocks &&
    // appBlocksModelSlots`, the predicate `BlockSlot` and `blocks.listForModel` read),
    // checked BEFORE the resolveBlockInstance read so a caller outside the slot's cohort
    // can neither mint a model-slot token nor probe install existence. Mirrors the page
    // branch's `appBlocksPages` gate above.
    if (!canMountModelSlot(getFeatureFlags({ user: session?.user, req }))) {
      res.status(403).json({ error: 'Model-page apps are not available to this account' });
      return;
    }
    const install = await BlockRegistry.resolveBlockInstance({
      blockInstanceId,
      modelId: slotContext.modelId,
      slotId: slotContext.slotId,
      viewerUserId: userId,
      db: 'write',
    });
    if (!install) {
      res.status(404).json({ error: 'Block install not found' });
      return;
    }
    resolved = {
      appBlock: install.appBlock,
      modelId: install.modelId,
      slotId: install.slotId,
      installedByUserId: install.installedByUserId,
      settings: install.settings,
    };
  }

  const install = resolved;
  const block = install.appBlock;
  if (!block || block.status !== 'approved') {
    res.status(403).json({ error: 'Block is not approved' });
    return;
  }
  // DEPLOY-GATE (generic, all app-blocks): an approved app whose
  // `<slug>.<APPS_DOMAIN>` origin has NEVER successfully deployed renders a bare
  // 404 in the iframe. `currentVersionDeployedAt` is set (to now()) ONLY on a
  // successful apply (build-callback.ts) and left UNCHANGED on build
  // failure/timeout, so NULL ⇔ never-served → refuse the run-token mint. A
  // non-null value means a live deployment exists (the app keeps serving the
  // OLD version while a NEW one re-builds), so a re-deploying app is NOT gated.
  // The mod-preview / dev-tunnel ephemeral sandbox mint is a separate flow that
  // returns earlier (status:'ephemeral', never reaches here) and is unaffected.
  if (block.currentVersionDeployedAt == null) {
    res.status(409).json({ error: 'Block is not yet deployed' });
    return;
  }
  if (
    impersonation &&
    userId != null &&
    !(await admitImpersonatedMint({ impersonation, userId, appBlockId: block.id }))
  ) {
    refuseWhileImpersonating(session, res);
    return;
  }

  // PAGE-ONLY LAUNCH GATE (belt at the mint — defense-in-depth over the install
  // path). The public (non-moderator) audience may only mint a token for a
  // LAUNCH slot (page apps). A non-mod model-slot install shouldn't exist after
  // the install-path gate, but the mint refuses one anyway. Moderators are
  // grandfathered so the live mod-only generate-from-model model-slot token
  // keeps minting. Mod status is the server-stamped session flag (same source
  // the per-call assertViewerIsModerator belts use), so it can't be spoofed.
  // `isLaunchSlot` is the single source of truth; the page path naturally
  // passes (app.page IS a launch slot) and is unchanged.
  const isModerator = session?.user?.isModerator === true;
  if (!isModerator && !isLaunchSlot(install.slotId)) {
    res.status(403).json({ error: 'This app type isn’t available yet.' });
    return;
  }

  // M1 (continued): if the session is authenticated, confirm the user row
  // isn't soft-deleted. SessionUser may not carry deletedAt; the row read
  // here is cheap and authoritative.
  let subjectMuted = false;
  if (userId != null) {
    const userRow = await dbWrite.user.findUnique({
      where: { id: userId },
      select: { deletedAt: true, bannedAt: true, muted: true },
    });
    if (!userRow || userRow.deletedAt || userRow.bannedAt) {
      res.status(403).json({ error: 'account unavailable' });
      return;
    }
    subjectMuted = userRow.muted;
  }

  const rawManifestScopes = Array.isArray((block.manifest as { scopes?: unknown }).scopes)
    ? ((block.manifest as { scopes: string[] }).scopes.filter(
        (s) => typeof s === 'string'
      ) as string[])
    : [];

  // Graceful deprecation: drop any scope that is no longer part of the known
  // block-scope vocabulary BEFORE the OAuth / approved-snapshot gates below.
  // A scope can become unknown when it is deprecated AFTER an app was approved
  // (e.g. the removed decorative `media:read:owned` / `block:settings:*`). Such
  // a scope carries no capability — the runtime gate (`enforceContextBinding`)
  // rejects it and it is never signed into a token — so a legacy app that
  // historically declared one must keep minting its OTHER scopes rather than
  // 403ing the whole request. (Without this pre-filter, an unknown scope would
  // be flagged by `validateBlockScopesAgainstOauthClient` and hard-fail the
  // mint.) The capability-bearing (known) scopes are still fully gated below.
  //
  // INTENTIONAL: if the manifest declared ONLY removed/unknown scopes this
  // filters to an EMPTY set and we go on to sign a valid ZERO-scope token (not
  // an error). That is correct — the app simply has no capabilities, and every
  // scope-gated endpoint fails closed at the deny-by-default runtime gate. A
  // useless-but-valid token is the right graceful outcome, not a 403.
  const knownManifestScopes = rawManifestScopes.filter(isKnownBlockScope);

  const oauthAllowed = block.app?.allowedScopes ?? 0n;
  const scopeCheck = validateBlockScopesAgainstOauthClient(knownManifestScopes, oauthAllowed);
  if (!scopeCheck.valid) {
    res.status(403).json({
      error: 'block manifest carries scopes outside the OAuth client allowlist',
      rejected: scopeCheck.rejectedScopes,
    });
    return;
  }

  // H-2: intersect requested scopes with the approved-scope snapshot. An
  // approved manifest re-published with added scopes already loses approval
  // (status → 'pending', filtered above), but the approved_scopes column is
  // the authoritative pinning. An empty snapshot is fail-closed ONLY against a
  // manifest that actually asks for something. Checked on the known-scope
  // subset — an unknown scope was dropped above (capability-less), so an
  // anti-swap check on it would only mislead; a KNOWN scope added outside the
  // approved snapshot is still caught here.
  //
  // ZERO-SCOPE APPS: an app whose manifest declares `scopes: []` (or only
  // removed/unknown scopes — see the INTENTIONAL note above) is legitimately
  // approved with an EMPTY snapshot. It is asking for no capabilities, so there
  // is nothing to fail closed on and it must mint a valid zero-scope token
  // rather than be locked out of running at all. Guarding this branch on the
  // manifest actually declaring known scopes is what restores that: with an
  // empty manifest there is nothing to intersect, and the token that gets
  // signed grants nothing (every scope-gated endpoint fails closed at the
  // deny-by-default runtime gate).
  //
  // The dangerous shape — a manifest that DOES declare known scopes against an
  // empty snapshot — is unchanged, and is in fact caught twice: this branch
  // reports it as "no approved scopes", and the intersection immediately below
  // would independently reject every one of those scopes as outside the
  // snapshot. This branch is kept as the more precise diagnostic (and as a belt
  // if the intersection is ever refactored) — but ONLY for the empty-snapshot
  // half. It does NOT cover the PARTIAL-snapshot case: a manifest declaring
  // `A`+`B` against a snapshot holding only `A` reaches this branch with
  // `approvedScopes.size === 1`, passes it, and is caught solely by the
  // intersection below. Deleting that intersection on the strength of this
  // "belt" would sign `B` into the token. Both checks are load-bearing.
  const approvedScopes = new Set(block.approvedScopes ?? []);
  if (knownManifestScopes.length > 0 && approvedScopes.size === 0) {
    res.status(403).json({ error: 'block has no approved scopes' });
    return;
  }
  const outsideApproved = knownManifestScopes.filter((s) => !approvedScopes.has(s));
  if (outsideApproved.length > 0) {
    res.status(403).json({
      error: 'block manifest carries scopes outside the approved snapshot',
      rejected: outsideApproved,
    });
    return;
  }
  const requestedScopes = knownManifestScopes;

  // W10 PAGE HARD RULE (belt over the manifest + approved-scope intersection):
  // a page (kind==='page', entity=none) is viewer-scoped with no model entity
  // and no per-content install — money/spend scopes have nothing to bind or
  // attribute against, so they are UNCONDITIONALLY rejected here. Even if an
  // app's approved manifest declared `ai:write:budgeted` / `buzz:read:self` /
  // `social:tip:self`, a page mint refuses to issue. This is the deterministic
  // server-side gate, independent of the SDK/manifest declaration.
  if (entityType === 'none' && isPageSlot(install.slotId)) {
    const forbidden = new Set<string>(PAGE_FORBIDDEN_SCOPES);
    const offending = requestedScopes.filter((s) => forbidden.has(s));
    if (offending.length > 0) {
      res.status(403).json({
        error: 'page apps cannot carry money/spend scopes',
        rejected: offending,
      });
      return;
    }
  }

  // A6 (audit HIGH / design-gaps C2): intersect the scopes about to be signed
  // with the viewer's per-user grant for this (user, app_block). Any scope the
  // app's approved manifest requests but the user has NOT granted is WITHHELD
  // from the minted token and reported back to the host as `needs_consent` so
  // it can surface a re-consent prompt. This is the per-user layer beneath the
  // manifest/approved ceiling: a v2 that adds a scope no longer silently mints
  // that scope for an existing install — the user must re-consent first.
  //
  // The per-user grant gate only applies to authenticated callers. Anon callers
  // (allowed through the mint gate once the appBlocks flag is public) are handled
  // by the anon-scope strip immediately below — they have no grant ledger. The
  // grant lookup is keyed on (userId, appBlockId); a missing grant row → empty
  // set → every consent-gated scope is withheld (fail-closed). The consent-exempt
  // scopes (CONSENT_EXEMPT_SCOPES — among them the four legacy `apps:storage:*`
  // scopes and `apps:storage`) always pass through — see partitionByConsent.
  // NOT the whole storage family: `apps:storage:publish` is consent-gated, so an
  // ungranted one is withheld here and reported as `needs_consent`.
  let manifestScopes = requestedScopes;
  let needsConsent = false;
  let missingScopes: string[] = [];
  if (userId != null) {
    const granted = await getGrantedScopes({ userId, appBlockId: block.id, db: 'write' });
    const { signable, missing } = withholdUncoveredImportScope(
      partitionByConsent(requestedScopes, granted),
      await importScopeCoverage(userId, block, requestedScopes, req.headers.host ?? '')
    );
    manifestScopes = signable;
    missingScopes = missing;
    needsConsent = missing.length > 0;
  }
  if (subjectMuted) {
    manifestScopes = withoutSpendScope(manifestScopes);
    missingScopes = withoutSpendScope(missingScopes);
    needsConsent = missingScopes.length > 0;
  }

  // Anonymous conversion: a logged-out viewer gets a token carrying ONLY the
  // anon-safe scope subset rather than a 403. The anon-safe subset is the
  // manifest scopes with every consent-gated scope STRIPPED — which is exactly
  // every `:self` / owned / money / tip scope (`user:read:self`,
  // `buzz:read:self`, `social:tip:self`,
  // `ai:write:budgeted`, `models:read:self`, …). `consentGatedScopes` is the
  // single source of truth for "requires a per-user grant"; an anon viewer has
  // no grant and never can, so the entire consent-gated set is withheld.
  //
  // What remains for anon is only the consent-exempt scopes (the four legacy
  // `apps:storage:*` scopes, `apps:storage`, and the other CONSENT_EXEMPT_SCOPES
  // members; `apps:storage:publish` is consent-gated and so stripped here;
  // `block:settings:*` is additionally installer-only and gets rejected just
  // below for anon). For generate-from-model the manifest is
  // `models:read:self` + `ai:write:budgeted`, so the anon subset is empty — the
  // block renders from the (scope-free) BLOCK_INIT context (showcase + form),
  // and Generate stays server-gated: with no `ai:write:budgeted` scope the
  // submitWorkflow path rejects, which the block converts into a sign-in prompt.
  //
  // SECURITY INVARIANT: no money/self/owned/tip scope can appear in an anon
  // token. Because the strip set is the COMPLEMENT of the consent-exempt set
  // (not an allowlist of "known bad" scopes), any future money/self-class scope
  // added to the vocabulary is stripped for anon by default (fail-closed),
  // unless it is explicitly added to CONSENT_EXEMPT_SCOPES.
  if (userId == null) {
    const stripped = consentGatedScopes(manifestScopes);
    manifestScopes = manifestScopes.filter((s) => !stripped.includes(s));
    // No consent signal for anon — the host converts an attempted gated action
    // into a sign-in prompt, not a re-consent flow.
    missingScopes = [];
    needsConsent = false;
  }

  // civitai#2989 Decision 1: a tunnel preview's token carries no document-store
  // scopes, whatever the app's approval state (the tunnel-only branches enforce it
  // for non-approved apps through their allowlists). Stripped from the consent
  // signal too, so the preview is never prompted for a scope it cannot receive.
  if (devTunnel === true) {
    manifestScopes = withoutDocumentStoreScopes(manifestScopes);
    missingScopes = withoutDocumentStoreScopes(missingScopes);
    needsConsent = missingScopes.length > 0;
  }

  let staff: StaffActAsGrant | null = null;
  if (impersonation) {
    if (
      manifestCanMintOauthToken(block.manifest, requestedScopes) &&
      env.APP_BLOCK_OAUTH_TOKENS_ENABLED
    ) {
      refuseWhileImpersonating(session, res);
      return;
    }
    staff = userId != null ? await resolveStaffActAs({ ...impersonation, userId }, block.id) : null;
    const staffScopes = staff ? requestedScopes.filter((s) => staff?.scopes.includes(s)) : [];
    manifestScopes = impersonatedMintScopes(
      [...manifestScopes, ...(subjectMuted ? withoutSpendScope(staffScopes) : staffScopes)],
      staff
    );
    missingScopes = [];
    needsConsent = false;
  }

  // C8 (now INERT — retained as fail-safe): settings scopes were publisher-only,
  // requiring caller == install.installedByUserId. `block:settings:*` has since
  // been removed from the known block-scope vocabulary, so it is filtered out of
  // `manifestScopes` above (never known) and this branch can no longer fire. Kept
  // as harmless defense-in-depth so re-introducing a settings scope re-arms the
  // installer gate rather than silently minting it. (See block-scope.constants.ts.)
  const wantsSettingsScope = manifestScopes.some(
    (s) => s === 'block:settings:read' || s === 'block:settings:write'
  );
  if (wantsSettingsScope) {
    if (userId == null || userId !== install.installedByUserId) {
      res.status(403).json({
        error: 'block:settings:* tokens require the block installer',
      });
      return;
    }
  }

  if (manifestScopes.includes('ai:write:budgeted') && !staff) {
    const budget = resolveBuzzBudget(
      manifestScopes,
      (install.settings ?? {}) as Record<string, unknown>
    );
    if (budget === null || budget <= 0) {
      res.status(422).json({ error: 'INVALID_BUZZ_BUDGET' });
      return;
    }
  }

  let buzzBudget = !manifestScopes.includes('ai:write:budgeted')
    ? undefined
    : staff
    ? staff.budget
    : resolveBuzzBudget(manifestScopes, (install.settings ?? {}) as Record<string, unknown>) ??
      undefined;

  // M3 + M4: ctx is fully server-stamped except for the projected scalars
  // from slotContext. The client's slotId, if any, is dropped.
  //
  // ENTITY-AWARE ctx (W10):
  //  - MODEL path: ctx is `{ modelId, slotId }` — BYTE-IDENTICAL to pre-W10.
  //    No `entityType` field is added, so `enforceContextBinding` (reads
  //    ctx.modelId), `getEffectiveCheckpoint`, and `updateUserSettings` see
  //    exactly the claims they saw before. The model entity is implicit in the
  //    presence of `modelId`. (Regression-locked: the model token's claims for
  //    `generate-from-model` must be byte-identical.)
  //  - PAGE path (entity=none): ctx is `{ slotId, entityType: 'none' }` — NO
  //    modelId. A page token therefore can NEVER satisfy a model-bound check
  //    (`models:read:self` needs ctx.modelId, which is absent → 403) and the
  //    page-forbidden money scopes were already rejected at mint.
  const ctx: Record<string, unknown> =
    entityType === 'none'
      ? {
          ...projectClientCtx(slotContext),
          slotId: install.slotId,
          entityType: 'none',
        }
      : {
          ...projectClientCtx(slotContext),
          modelId: install.modelId,
          slotId: install.slotId,
        };

  // MATURITY ENFORCEMENT (GA gate). Stamp the AUTHORITATIVE color-domain
  // maturity ceiling into the token AT MINT, derived from the request host
  // (the same host the CORS allowlist above already trusts). This claim is the
  // generation/catalog maturity boundary for the token's whole 15-min lifetime:
  // a token minted on green/blue carries the SFW ceiling, red carries the
  // mature ceiling. The block submit/estimate path derives `allowMatureContent`
  // from THIS claim (never a client body field), so a SFW-domain block cannot
  // generate mature output even if its own code is wrong or malicious.
  //
  // NSFW-APP-RED-ONLY: `domainBrowsingCeiling(getRequestDomainColor(req))` would
  // return the SFW ceiling on civitai.red, because `getRequestDomainColor`
  // first-matches blue for .red (it is configured as BOTH blue and red). For the
  // block path we want the host's RED capability to drive the ceiling: a
  // red-capable host (`isHostForColor(host, 'red')` — TRUE for civitai.red and
  // its aliases) mints the FULL mature ceiling; every other host keeps the
  // domain-color SFW derivation. Scoped to the block path only — the global
  // color resolution / domainBrowsingCeiling semantics are untouched.
  //
  // Fail-closed: an unknown/missing host or a non-red host → the SFW ceiling. We
  // always emit the claim so consumers can distinguish a legacy (pre-feature)
  // token — which has NO claim and is treated as SFW by the consumer — from an
  // explicit red mint.
  const host = req.headers.host ?? '';
  const redCapableHost = host !== '' && isHostForColor(host, 'red');
  const domainColor = getRequestDomainColor(req);
  const maxBrowsingLevel = redCapableHost
    ? allBrowsingLevelsFlag
    : domainBrowsingCeiling(domainColor);
  // Same red test as the ceiling: `getRequestDomainColor` reads civitai.red as blue.
  const tokenDomain = redCapableHost ? 'red' : domainColor ?? null;

  // DEFENSE-IN-DEPTH cross-check (fail-closed, refuse): a mature-rated app
  // (contentRating ∈ {r, x}, the authoritative manifest field the validator
  // requires + approve stores) may NEVER mint a token on a non-red-capable host.
  // The run-page SSR gate + the listing filter already hide/404 mature apps off
  // .red, so a mint request for one on .com should not happen through the UI —
  // but a direct API caller could try, so we refuse here rather than down-clamp
  // (a clamp would still hand back a usable token; refusal is unambiguous and
  // leaves the run-page 404 as the only surface). The dev-token path is a
  // SEPARATE endpoint (forced-SFW) and is unaffected.
  const appContentRating = (block.manifest as { contentRating?: unknown }).contentRating;
  if (
    typeof appContentRating === 'string' &&
    isMatureContentRating(appContentRating) &&
    !redCapableHost
  ) {
    res.status(403).json({ error: 'This app is only available on civitai.red.' });
    return;
  }
  // …and on .red, only for a viewer whose browsing level includes it (page AND model-slot mints).
  if (hiddenByViewerBrowsingLevel(appContentRating, req, session?.user)) {
    res.status(403).json({ error: 'This app is hidden by your browsing settings.' });
    return;
  }

  // 🔴 #5127 (F1): `manifestCanMintOauthToken`, not `manifestWantsOauthToken`. An
  // `auth: "oauth"` manifest that does not DECLARE `user:read:self` cannot mint —
  // the token unavoidably carries `UserRead`, the consent mirror will not claim a
  // bit the viewer never granted, and the hub refuses. Entering the branch anyway
  // turns that refusal into a NON-TERMINATING consent loop: `withheld` below is
  // `consentGatedScopes(manifestScopes)`, i.e. scopes this viewer ALREADY granted,
  // which get stripped from the token and reported as missing, so the host renders
  // its persistent "missing permissions" banner and re-consent re-offers the same
  // already-granted set for ever. Skipping the branch gives such a manifest a clean
  // block JWT with an honest, empty consent signal. `requestedScopes` (the DECLARED,
  // approved-snapshot-intersected set) is the right input — not `manifestScopes`,
  // which is this viewer's granted subset and would also skip the branch for the
  // ungranted viewer of a correctly-declared manifest, suppressing the prompt they
  // do need.
  const oauth =
    !impersonation &&
    userId != null &&
    manifestCanMintOauthToken(block.manifest, requestedScopes) &&
    env.APP_BLOCK_OAUTH_TOKENS_ENABLED
      ? await mintOauthAppToken({
          userId,
          appBlockId: block.id,
          clientId: block.appId,
          scopes: manifestScopes,
          impersonatedBy: session?.impersonatedBy ?? null,
        })
      : null;
  if (oauth?.outcome === 'consent_required') {
    manifestScopes = manifestScopes.filter((s) => !oauth.withheld.includes(s));
    missingScopes = [...missingScopes, ...oauth.withheld];
    needsConsent = true;
    if (!manifestScopes.includes('ai:write:budgeted')) buzzBudget = undefined;
  }

  const effectiveBrowsingLevel = viewerEffectiveBrowsingLevel({
    req,
    sessionUser: session?.user,
    maxBrowsingLevel,
  });

  const result =
    oauth?.outcome === 'minted'
      ? oauth
      : await BlockTokenService.sign({
          userId,
          blockId: block.blockId,
          appId: block.appId,
          appBlockId: block.id,
          blockInstanceId,
          scopes: manifestScopes,
          ctx,
          buzzBudget,
          domain: tokenDomain,
          maxBrowsingLevel,
          viewerBrowsingLevel: effectiveBrowsingLevel,
          runningVersionSha: entityType === 'none' ? runningVersionSha : undefined,
          mountId: entityType === 'none' ? mountId : undefined,
          impersonation: impersonation
            ? { ...impersonation, ...(staff ? { staffActAs: true as const } : {}) }
            : undefined,
        });
  if (
    impersonation &&
    userId != null &&
    (await mintRacedImpersonationCut(impersonation, userId, startedAtMs))
  ) {
    refuseWhileImpersonating({ impersonatedBy: impersonation.impersonatedBy }, res);
    return;
  }
  if (
    impersonation &&
    userId != null &&
    !(await recordImpersonatedMint({
      impersonation,
      userId,
      appBlockId: block.id,
      appId: block.appId,
      blockInstanceId,
      scopes: manifestScopes,
      jti: 'jti' in result ? result.jti : '',
      expiresAt: result.expiresAt,
      path: 'page',
      staffActAs: staff !== null,
    }))
  ) {
    res.status(503).json({ error: 'Audit unavailable' });
    return;
  }

  // An OAuth token is not signed here: its budget is resolved when it is verified,
  // from the manifest alone (`resolveHubTokenClaims`), never from install settings.
  const reportedBuzzBudget =
    oauth?.outcome === 'minted' && buzzBudget !== undefined
      ? resolvePerCallBuzzBudget(
          (block.manifest as { page?: { buzzBudgetPerGen?: unknown } }).page?.buzzBudgetPerGen
        )
      : buzzBudget;

  const tokenKind = oauth?.outcome === 'minted' ? 'oauth' : 'block';
  const viewerImage = await mintViewerImage({
    userId,
    scopes: manifestScopes,
    maxBrowsingLevel,
    viewerBrowsingLevel: effectiveBrowsingLevel,
    log: (req as { log?: Logger }).log,
  });
  // The App Storage writes cutover: `{ appData: { url, slug } }` only for a production page run
  // of an app the `app-data-writes-via-service` flag is on for, with a block token; `{}` (the key
  // ABSENT) otherwise. Decided here, never by the host. See app-data-writes-routing.ts.
  const appDataInit = await resolveAppDataInit({
    entityType,
    devTunnel: devTunnel === true,
    tokenKind,
    appBlockId: block.id,
    blockId: block.blockId,
    manifest: block.manifest,
  });

  // A6: surface the consent signal alongside the token. The token carries only
  // the granted subset; `needsConsent` + `missingScopes` tell the host to prompt
  // the user to re-consent for the scopes the app's approved manifest declares
  // but the user hasn't granted. The host renders the block with the granted
  // scopes meanwhile (a block requesting only ungranted scopes still gets a
  // valid token — it just can't use the withheld capabilities until consent).
  res.status(200).json({
    token: result.token,
    expiresAt: result.expiresAt,
    kind: tokenKind,
    scopes: manifestScopes,
    // The per-call budget this token carries, so the host forwards it to the block
    // instead of deriving its own: an install setting it can resolve from is not
    // always visible to the client. Absent when the token carries no spend scope.
    buzzBudget: reportedBuzzBudget,
    needsConsent,
    missingScopes,
    // Advisory maturity signal for the host → BLOCK_INIT. The AUTHORITATIVE
    // enforcement is the same claim baked into the token above; this is the
    // plaintext mirror so the host doesn't JWT-decode and blocks can
    // self-filter their catalog reads / blur. See projectBlockInit.ts.
    domain: tokenDomain,
    maxBrowsingLevel,
    // The PER-VIEWER narrowing of the line above. `maxBrowsingLevel` is a
    // property of the domain and is identical for every viewer on it; this is
    // that ceiling intersected with the viewer's own NSFW browsing level, and
    // it is what a block should render mature affordances against. Always a
    // subset of `maxBrowsingLevel` — see `viewerEffectiveBrowsingLevel`.
    effectiveBrowsingLevel,
    // The viewer's avatar (`BLOCK_INIT.viewer.image`) when the token carries
    // `user:read:self`; the key is ABSENT otherwise. See `mintViewerImage`.
    ...viewerImage,
    ...appDataInit,
  });
});

export default withPreviewApiGate(blockTokensHandler);
