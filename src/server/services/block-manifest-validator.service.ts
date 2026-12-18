// `manifestWantsOauthToken` is the SAME predicate the two mint paths branch on
// (`/api/v1/block-tokens` page mint and the dev-tunnel mint), so the gate below and the
// runtime that would hand this app an opaque OAuth token cannot disagree about what
// `auth: "oauth"` means. It is read from the SHARED module, not from
// `~/server/services/blocks/block-oauth-scope` (which re-exports it), to keep this file
// client-bundle-safe — see the notes on the imports below.
import {
  appStorageScopesIn,
  isKnownBlockScope,
  manifestWantsOauthToken,
  OAUTH_BASELINE_BLOCK_SCOPE,
  sensitiveScopeJustificationError,
  unjustifiedSensitiveScopes,
  validateBlockScopesAgainstOauthClient,
} from '~/shared/constants/block-scope.constants';
import { parseManifestGoods } from '~/shared/constants/block-goods.constants';
import { parseManifestAnalytics } from '~/shared/constants/block-analytics.constants';
import {
  appStorageScopeErrors,
  collectionSchemaPatterns,
  parseManifestStorage,
} from '~/shared/constants/block-storage.constants';
import { isKnownSlotId, isPageSlot, MODEL_SLOT_IDS } from '~/shared/constants/slot-registry';
import {
  MARKETPLACE_CATEGORIES,
  isMarketplaceCategory,
} from '~/server/services/blocks/marketplace-categories.constants';
// The lexical SSRF hostname guards were EXTRACTED to a shared, dependency-free
// module (no `node:dns`, so this validator stays client-bundle-safe — it is
// imported by `ManifestEditForm.tsx`). `safe-fetch.ts` imports the same helpers,
// so the manifest validator and the fetch-time guard share ONE source of truth.
import { isPublicHttpsUrl } from '@civitai/shared/ssrf-hostname';
// The manifest `repository` rule. `external-app.schema` is dependency-free (plain TS
// over the WHATWG `URL`), so importing it keeps this module client-bundle-safe while
// giving the manifest path and the off-site listing path ONE validator. See the
// re-export block below MANIFEST_TAGLINE_MAX_LENGTH.
import {
  MAX_REPOSITORY_URL_LENGTH,
  REPOSITORY_HOST_ALLOWLIST,
  validateIssueTrackerUrl,
  validateRepositoryUrl,
} from '~/server/schema/blocks/external-app.schema';
// Single source for the per-scope justification length bound — shared with the
// OAuth-connect scope-review validator in @civitai/auth so the two can't drift.
import { SCOPE_JUSTIFICATION_MAX_LENGTH } from '@civitai/auth/token-scope';

/** The refusal for a non-string manifest `bugs` (an object included). */
export const MANIFEST_BUGS_NOT_A_STRING =
  'bugs must be a URL string (an object such as { "url": ... } is not supported)';

/**
 * `warnings` is present only when non-empty: a non-blocking finding (today only a non-conforming
 * `bugs` outside a new submission — see `strictIssueTrackerLink`).
 */
type ValidationResult =
  | { valid: true; warnings?: string[] }
  | { valid: false; errors: string[]; warnings?: string[] };

/** Suffix of the warning a lenient re-validation emits for a non-conforming `bugs`. */
export const MANIFEST_BUGS_IGNORED_SUFFIX = ' — ignored: the store shows no Support link';

/**
 * Options controlling WHICH validation rules run. Defaults to full enforcement
 * (every rule on); a caller passes this only to RELAX a rule for a specific
 * context. Currently the sole knob exempts the sensitive-scope-justification
 * enforcement on the moderator APPROVE re-validation.
 */
export type ManifestValidationOptions = {
  /**
   * Enforce that every declared SENSITIVE scope carries a non-empty
   * justification. Default `true` (the genuine submit / new-version paths). The
   * moderator APPROVE re-validation passes `false` so a LEGACY pending request —
   * submitted before this rule shipped, with a sensitive scope and no
   * justification — stays approvable (grandfathered). No bypass is created: a
   * post-deploy submission already passed this gate at submit time, so
   * re-checking it on approve is redundant, and nothing can reach the approve
   * queue post-deploy without first passing the submit gate. ALL OTHER
   * validation still runs on approve.
   */
  enforceSensitiveScopeJustification?: boolean;
  /**
   * Refuse a non-conforming `bugs` (not a string, or not a valid issue-tracker URL). Default
   * `true` — a NEW submission (submit-version, the developer manifest API). The RE-VALIDATIONS of
   * a manifest that may have been stored before the `bugs` rule existed — moderator approve, the
   * in-app manifest editor, git-push — pass `false`: the finding becomes a WARNING and the
   * mapper (`resolveListingIssueTracker`) publishes no link for it, so such a manifest stays
   * approvable and editable. Every other rule still refuses.
   */
  strictIssueTrackerLink?: boolean;
};

interface RawManifest {
  blockId?: unknown;
  version?: unknown;
  name?: unknown;
  contentRating?: unknown;
  renderMode?: unknown;
  /** Credential the host hands the block; absent means `block-token`. */
  auth?: unknown;
  trustTier?: unknown;
  scopes?: unknown;
  /**
   * OPTIONAL marketplace category. When present it MUST be a member of
   * `MARKETPLACE_CATEGORIES` (single-sourced with the const + the published
   * schema's `category` enum). It flows to the app's `/apps` store listing on
   * moderator-approve (populated onto `AppBlock.category` only when a moderator
   * hasn't already curated one — see `approveRequest`). Absent is fine.
   */
  category?: unknown;
  /**
   * OPTIONAL one-line pitch shown under the app's name on its `/apps` store card
   * + detail page. Manifest-governed (the onsite store listing has NO other
   * author surface for it — see the "ONSITE = ASSETS-ONLY" invariant in
   * `offsite-listing.service`), so it flows to the listing on approve and is
   * re-synced on every subsequent approved version. When present it must be a
   * string whose TRIMMED length is 1..{@link MANIFEST_TAGLINE_MAX_LENGTH}; absent
   * is fine (the store simply shows no tagline).
   */
  tagline?: unknown;
  /**
   * OPTIONAL public source-repository link ("this app is open source"), shown as a
   * `Source` row on the app's `/apps` store DETAIL page. Manifest-governed for the
   * same reason `tagline` is — an onsite listing has no other author surface — so it
   * flows to the listing on approve and is re-synced on every subsequent approved
   * version. When present it must pass {@link validateRepositoryUrl}: https, no
   * credentials, no port, an exact-host match against
   * {@link REPOSITORY_HOST_ALLOWLIST}, and a `/<owner>/<repo>` repository-root path.
   * Absent is fine (the store simply shows no Source row).
   *
   * 🔴 NOT `AppBlock.repoUrl`. That column is the app's INTERNAL Forgejo repository
   * and is platform-owned; this is an author-declared PUBLIC link, and the two must
   * never be conflated in either direction.
   */
  repository?: unknown;
  /**
   * OPTIONAL public issue-tracker / support link: a URL STRING only (the npm `{ url, email }`
   * object form is refused — {@link MANIFEST_BUGS_NOT_A_STRING}). Shown as a `Support` row on the store DETAIL page and re-synced from
   * the manifest on every approved version, like `repository`. The URL must pass
   * `validateIssueTrackerUrl`: https, no credentials, no port, ≤200 chars, any host.
   */
  bugs?: unknown;
  iframe?: {
    src?: unknown;
    minHeight?: unknown;
    maxHeight?: unknown;
    resizable?: unknown;
    sandbox?: unknown;
  };
  requiredContext?: unknown;
  /**
   * Manifest-driven settings declaration (the W3 `manifestSettingsSchema` shape,
   * keyed by snake_case field name). Structurally validated at install/runtime by
   * `manifestSettingsSchema` / `validateBlockSettings`; here the SUBMISSION gate
   * (`validateSubmission`) additionally enforces that any string field's `pattern`
   * is not ReDoS-vulnerable and that a patterned field bounds its input via
   * `max_length`. Optional — most manifests declare no settings.
   */
  settings?: unknown;
  assetBundleUrl?: unknown;
  /**
   * H-3: publisher-controlled allowlist of `settings` keys that listForModel
   * is allowed to expose to anonymous viewers. Anything not listed here is
   * dropped from the public response. Default (omitted/empty) = no keys
   * exposed.
   */
  publicSettingsKeys?: unknown;
  /**
   * Optional DIGITAL GOODS catalog — entitlements the platform sells to a
   * viewer for Buzz on this app's behalf. Review-gated by construction: it
   * rides the existing submit → review → approve pipeline, so the catalog a
   * moderator approved is the only one that can be sold, and a price change
   * needs a new version. Validated by `parseManifestGoods`, which the purchase
   * endpoint also calls — a good that cannot be validated can never be bought.
   */
  goods?: unknown;
  /**
   * Optional CUSTOM EVENTS declaration — `analytics.events` names every event the
   * app may send and the properties each may carry (`enum` / `number` /
   * `boolean` only, no free text). Validated by `parseManifestAnalytics`; any
   * later reader of the declaration must call that parser, not re-implement it.
   */
  analytics?: unknown;
  /**
   * Optional APP STORAGE declaration — `storage.collections` names every collection the
   * app stores documents in, with its visibility, write policy, counters, marks and
   * indexes. Validated by `parseManifestStorage` (and against `scopes` by
   * `appStorageScopeErrors`); any later reader must call that parser.
   */
  storage?: unknown;
  /**
   * Slot targets the app installs into (model-page slots). Each entry's
   * `slotId` MUST be a known registered slot id — previously UN-validated
   * (pre-existing gap, closed in W10).
   */
  targets?: unknown;
  /**
   * W10 — optional full-page surface descriptor. When present, the app can be
   * opened as a standalone full page at `/apps/run/<slug>`. `path` is the
   * sub-path the page mounts at (must start with `/`). `buzzBudgetPerGen` is the
   * optional per-generation Buzz budget the page's `ai:write:budgeted` tokens are
   * minted with (a page is stateless, so unlike a model slot the budget cannot
   * come from an install settings row — it comes from this manifest field,
   * server-clamped to the per-gen cap; omitted ⇒ the platform default).
   */
  page?: unknown;
  /**
   * Config-as-code (CLI `page-vite` template). OPTIONAL + backward-compatible —
   * manifests without these still validate. The datapacket-talos build recipe
   * that HONORS these is a separate follow-up; the validator only has to ACCEPT
   * them so the CLI's generated manifest isn't rejected at submit time.
   *
   * `buildCommand` — the command the build sandbox runs to produce the bundle.
   *   SECURITY: dev-supplied + executes in the build sandbox (gotcha #61: the
   *   sandbox is already unprivileged, network-isolated, credential-less). The
   *   shape-allowlist below is DEFENSE-IN-DEPTH against pipeline/YAML/shell
   *   injection — it bounds the string to a small set of known-safe build
   *   invocations and rejects shell metacharacters, so even if the sandbox were
   *   weakened the command can't fan out into arbitrary shell.
   * `outputDir` — the relative dir the build emits into (served as the bundle).
   *   Must be a safe RELATIVE path (no leading '/', no '..' traversal). Default
   *   `dist` when omitted.
   */
  buildCommand?: unknown;
  outputDir?: unknown;
  /**
   * OPTIONAL per-scope justification — a map of scope-id → free-text rationale
   * the developer supplies to explain WHY the app requests each scope. Surfaced
   * to the moderator in review. Backward-compatible: absent ⇒ still valid, and
   * `scopes` is unchanged. Every key MUST be a scope present in `scopes` (a
   * justification for a scope the app doesn't request is REJECTED, so the mod
   * never sees dangling rationale). Each value is a non-empty string bounded by
   * SCOPE_JUSTIFICATION_MAX_LENGTH. This only CAPTURES the dev's stated claim —
   * the platform does not verify it (verification is a deliberate follow-up).
   */
  scopeJustifications?: unknown;
  [key: string]: unknown;
}

export const ALLOWED_CONTENT_RATINGS = new Set(['g', 'pg', 'pg13', 'r', 'x']);
export const ALLOWED_RENDER_MODES = new Set(['iframe', 'inline', 'hybrid']);
export const ALLOWED_TRUST_TIERS = new Set(['unverified', 'verified', 'internal']);
export type ManifestAuthMode = 'block-token' | 'oauth';
export const ALLOWED_AUTH_MODES = new Set<ManifestAuthMode>(['block-token', 'oauth']);

/**
 * The refusal for `auth: "oauth"` + any `apps:storage:*` scope.
 *
 * 🔴 THE MESSAGE IS THE FEATURE. Without the guard this combination is a SILENT
 * catastrophic failure: `/api/v1/block-tokens` mints an opaque OAuth access token for an
 * `auth: "oauth"` app ONLY when there is a signed-in viewer (`userId != null &&
 * manifestWantsOauthToken(...)`), so an anonymous viewer still gets a block JWT and every
 * storage path works — and then each app-storage resolver re-verifies the RAW bearer with
 * `verifyBlockToken` (which requires a JWS `kid`), so the moment ANYONE signs in every read
 * and every write 401s. The app looks healthy in exactly the state most authors test first.
 * A bare "invalid" here would reproduce that problem one layer up, so the text names the
 * conflicting scopes, the `auth` mode, WHY it fails, both ways out, and that the limitation
 * is current rather than permanent.
 *
 * Built here rather than interpolated at the call site so a test can pin the WHOLE
 * normalised string: a guard on individual WORDS is walkable by rewording, and this string
 * is the entire user-visible product of the guard. See
 * `block-manifest-validator.service.test.ts`.
 */
export function oauthAppStorageConflictError(conflictingScopes: readonly string[]): string {
  const named = conflictingScopes.join(', ');
  return (
    `auth "oauth" cannot be combined with app storage: this manifest declares ${named}. ` +
    `App storage is served to a BLOCK TOKEN only today — an auth "oauth" app is minted an ` +
    `opaque OAuth access token instead of a block JWT, and the app-storage resolvers ` +
    `re-verify that bearer as a block JWT, so every storage read and write returns 401 as ` +
    `soon as a viewer signs in (it appears to work while signed out, because an anonymous ` +
    `viewer is still minted a block JWT). Fix it either way: set "auth" to "block-token", ` +
    `or remove ${named} from "scopes". This is a CURRENT limitation, not a permanent one — ` +
    `teaching the app-storage resolvers to accept the claims the block-scope middleware ` +
    `has already resolved is the intended fix, and this rule is expected to be lifted then.`
  );
}

/**
 * The refusal for `auth: "oauth"` WITHOUT `user:read:self` (OAUTH_BASELINE_BLOCK_SCOPE).
 *
 * 🔴 Without this guard the combination is approved and then fails SILENTLY: every OAuth app
 * token carries `UserRead`, so `manifestCanMintOauthToken` (block-oauth-scope.ts) refuses to
 * enter the OAuth branch for a manifest that never declared the scope (#5127 F1 — otherwise
 * the consent loop never terminates), and `/api/v1/block-tokens` hands the app a block JWT
 * instead. APIs that require an OAuth access token — the orchestrator — answer that bearer
 * with 401, so every such call from the app fails while the app itself loads fine. That
 * runtime fallback is deliberate and stays (it protects manifests approved before this rule);
 * this refusal stops NEW manifests of the shape at submit.
 *
 * Built here, like `oauthAppStorageConflictError`, so a test can pin the WHOLE normalised
 * string. The civitai/cli `validate` command mirrors this text verbatim.
 */
export function oauthMissingBaselineScopeError(): string {
  const scope = OAUTH_BASELINE_BLOCK_SCOPE;
  return (
    `auth "oauth" requires the ${scope} scope: this manifest sets "auth" to "oauth" but does ` +
    `not declare ${scope} in "scopes". Every OAuth token carries ${scope}, so without it no ` +
    `OAuth token can be minted for this app — the host falls back to a block token, and APIs ` +
    `that need an OAuth token (the orchestrator, for one) reject that block token with 401. ` +
    `Fix it either way: add "${scope}" to "scopes", or set "auth" to "block-token".`
  );
}

const SCOPE_RE = /^[a-z0-9_]+(?::[a-z0-9_]+){1,3}$/;

// CANONICAL blockId rule (single-sourced with the published schema at
// https://civitai.com/schemas/app-block/v1.json and the `civitai` CLI). blockId
// becomes the per-app subdomain `<blockId>.civit.ai` (see manifest-normalize.ts /
// APPS_DOMAIN), so it MUST be a valid DNS label: lowercase a–z/0–9/hyphen, must
// start with a letter, must not start or end with a hyphen, 3–40 chars.
const BLOCK_ID_RE = /^[a-z][a-z0-9-]*[a-z0-9]$/;
const BLOCK_ID_MIN_LENGTH = 3;
const BLOCK_ID_MAX_LENGTH = 40;

// CANONICAL version rule: semantic version `x.y.z` with an optional
// `-prerelease` suffix. Single-sourced with the published schema + the CLI.
const VERSION_RE = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

/**
 * CANONICAL `tagline` length cap. Deliberately the SAME bound off-site listings
 * use (`OFFSITE_TAGLINE_MAX` in `~/server/schema/blocks/offsite-listing.schema`)
 * so the two store kinds render consistently in the same card/detail slots.
 *
 * It is re-declared here rather than imported because this module is
 * CLIENT-BUNDLE-SAFE (see the `ssrf-hostname` note above — `ManifestEditForm.tsx`
 * imports it), and `offsite-listing.schema` pulls in zod + the external-app
 * schema graph. A drift-guard test
 * (`manifest-tagline.schema-drift.test.ts`) asserts this const, the canonical
 * published schema's `tagline.maxLength`, and `OFFSITE_TAGLINE_MAX` are all equal,
 * so the duplication can never silently diverge.
 */
export const MANIFEST_TAGLINE_MAX_LENGTH = 140;

/**
 * The manifest `repository` rule is IMPORTED, not re-declared.
 *
 * Unlike the tagline bound above (which is re-declared because
 * `offsite-listing.schema` would drag zod into this client-bundle-safe module),
 * `external-app.schema` has NO imports at all — it is plain TypeScript over the WHATWG
 * `URL` — so importing it here costs the browser bundle nothing and buys ONE
 * implementation of the rule instead of two plus a drift guard. The off-site listing
 * path (`buildListingPatchData`, `submitExternalListing`) calls the same function, so
 * an on-site manifest and an off-site listing form cannot disagree about what a valid
 * repository link is.
 *
 * Re-exported so `ManifestEditForm.tsx` can import the bound + the host list from the
 * validator it already imports, rather than reaching into the schema module directly.
 */
export { MAX_REPOSITORY_URL_LENGTH, REPOSITORY_HOST_ALLOWLIST, validateRepositoryUrl };

// Config-as-code `buildCommand` shape allowlist (defense-in-depth — see the
// field comment in RawManifest). The build sandbox is already isolated; this
// keeps the command AUDITABLE + bounds it to a small, documented set of safe
// build invocations so a dev-supplied string can't smuggle a shell pipeline or
// YAML/command injection into the build recipe.
//
// Accepted shapes (anchored, no surrounding whitespace permitted):
//   - `npm run <script>` / `pnpm run <script>` / `yarn run <script>`
//     where <script> is a package.json script name: [a-zA-Z0-9:_-]+
//   - `vite build` or `npx vite build`
// Anything else — extra args, flags, shell metacharacters, multiple commands —
// is rejected. The separate SHELL_METACHAR_RE below is a redundant second gate
// so the rejection reason is explicit when a metachar is what tripped it.
export const BUILD_COMMAND_MAX_LENGTH = 128;
export const BUILD_COMMAND_RE = /^(?:(?:npm|pnpm|yarn) run [a-zA-Z0-9:_-]+|(?:npx )?vite build)$/;
// Shell metacharacters that must never appear in a buildCommand. Checked first
// so the error is specific ("contains shell metacharacters") rather than the
// generic allowlist-miss message.
const SHELL_METACHAR_RE = /[;|&$`<>(){}\\!*?\[\]'"\n\r]/;

// Max length of a single per-scope justification string (scopeJustifications
// map value). Bounded so a malicious/careless manifest can't bloat the stored
// blob or the mod-review render. LIFTED to @civitai/auth/token-scope (imported
// above) so the App Blocks manifest path and the OAuth-connect scope-review
// path share ONE literal; re-exported here to keep existing importers stable.
export { SCOPE_JUSTIFICATION_MAX_LENGTH };

// Min/max for the iframe height envelope. The host clamps incoming
// RESIZE_IFRAME to these bounds, but rejecting absurd values at
// registration time is cheaper than fighting them at runtime.
const HEIGHT_MIN_FLOOR = 40;
const HEIGHT_MAX_CEILING = 4000;

// SSRF gate for iframe.src and assetBundleUrl. `isPublicHttpsUrl` (and the
// `PRIVATE_HOSTNAME_PATTERNS` it uses) live in `@civitai/shared/ssrf-hostname` (a
// shared, dependency-free module) so this validator, the read-path anchors, and
// the fetch-time guard in `safe-fetch.ts` can't drift. It is PURELY LEXICAL — a
// server-side fetch of one of these URLs must additionally DNS-resolve + check
// every address at fetch time (see safe-fetch.ts).

// Sandbox is a positive allowlist gated by trust tier. Anything not listed
// is rejected even if HTML's iframe sandbox accepts it. This stops the
// well-known boundary-escape combos (allow-same-origin + allow-scripts;
// allow-popups-to-escape-sandbox; allow-top-navigation) by default.
//
// A manifest still cannot DECLARE allow-same-origin below `internal`. The host adds it
// itself (`mayGrantSameOrigin`, src/components/AppBlocks/sandbox.ts) for a trusted tier,
// or for an unverified frame with the viewer's `appBlocksSameOriginFrames` flag on, and
// only when `iframe.src` is https, portless and the app's OWN frame host: `<its blockId>`
// or a dev tunnel label under the apps domain, or a preview session label under the App
// Assistant preview domain (never a review host, never a root on the embedding site).
// That host check is what keeps the grant off a JOB_TOKEN manifest's src: that path binds
// `iframe.src` to the client's `allowedOrigins` below rather than stamping the canonical
// one, so such a src can name another app's host, which gets no grant.
const SANDBOX_ALLOWLIST: Record<'unverified' | 'verified' | 'internal', Set<string>> = {
  // M-POPUPS (audit medium / app-exploits-user): `allow-popups` is dropped from
  // the unverified tier. With it, any approved-but-unverified block could
  // window.open() an arbitrary URL from a visually-trusted `.civit.ai`
  // subdomain — a credential-phishing surface. Popups stay available to the
  // verified/internal tiers (mod-vetted publishers) only.
  unverified: new Set(['allow-scripts', 'allow-forms']),
  verified: new Set([
    'allow-scripts',
    'allow-forms',
    'allow-popups',
    'allow-modals',
    'allow-pointer-lock',
    'allow-downloads',
  ]),
  internal: new Set([
    'allow-scripts',
    'allow-forms',
    'allow-popups',
    'allow-modals',
    'allow-pointer-lock',
    'allow-downloads',
    'allow-same-origin',
  ]),
};

function validateSandbox(
  sandbox: string,
  trustTier: 'unverified' | 'verified' | 'internal',
  errors: string[]
) {
  const tokens = sandbox.split(/\s+/).filter(Boolean);
  // M5: an effectively empty sandbox attribute (e.g. " " or "\t") would
  // otherwise pass with zero errors. The blank-string spec means "no
  // permissions," which is fine — but explicitly require at least one
  // token so manifest authors don't accidentally ship a permissions-empty
  // sandbox attribute when they meant the property entirely omitted.
  if (tokens.length === 0) {
    errors.push('iframe.sandbox must contain at least one token');
    return;
  }
  const allowed = SANDBOX_ALLOWLIST[trustTier];
  const seen = new Set<string>();
  for (const token of tokens) {
    if (seen.has(token)) continue;
    seen.add(token);
    if (!allowed.has(token)) {
      errors.push(`sandbox token "${token}" is not allowed for trustTier=${trustTier}`);
    }
  }
  // Defense in depth: explicit boundary-escape combos that should never
  // pass even if a future allowlist expansion adds the individual tokens.
  if (seen.has('allow-same-origin') && seen.has('allow-scripts') && trustTier !== 'internal') {
    errors.push(
      'sandbox MUST NOT combine allow-same-origin with allow-scripts outside internal trust tier'
    );
  }
}

/**
 * Validates a block manifest at registration time.
 *
 * Performs semantic validation that goes beyond raw JSON Schema:
 *   - scope strings are colon-separated lowercase (rejects PascalCase, etc.)
 *   - sandbox does not combine allow-same-origin with allow-scripts
 *   - sandbox does not include allow-top-navigation
 *   - requested scopes are a subset of `oauthClient.allowedScopes`
 *   - renderMode `inline` or `hybrid` requires trust tier `verified`/`internal`
 */
export interface AppContext {
  /** OauthClient.allowedScopes bitmask — used for scope-subset validation. */
  allowedScopes: bigint;
  /**
   * OauthClient.allowedOrigins normalized to lowercase scheme://host. H8:
   * iframe.src and assetBundleUrl must be hosted on an origin the registrant
   * actually controls. Empty array = no manifest URL can pass.
   */
  allowedOrigins: string[];
}

function normalizeOriginLoose(raw: string): string | null {
  try {
    const u = new URL(raw.startsWith('http') ? raw : `https://${raw}`);
    return `${u.protocol}//${u.host}`.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * The error a manifest that declares NO surface gets, or `null` when it declares one. A surface is a
 * non-empty `targets` array (model-page slots) or a `page` object (a full-page app). This is the
 * same test the build pipeline's manifest check runs on every build, review and production: a
 * manifest it refuses fails its build only after a moderator approved it, so the submission gate
 * ({@link BlockManifestValidator.validateSubmission}) refuses it first. Only presence and type are
 * tested here; the entries themselves are validated by `validate`.
 */
export function manifestSurfaceError(manifest: unknown): string | null {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return null;
  const m = manifest as RawManifest;
  const hasTargets = Array.isArray(m.targets) && m.targets.length > 0;
  const hasPage = !!m.page && typeof m.page === 'object' && !Array.isArray(m.page);
  if (hasTargets || hasPage) return null;
  return (
    'manifest must declare at least one surface: add a "page" object for a full-page app ' +
    '(e.g. "page": { "path": "/", "title": "My App" }), or a non-empty "targets" array for a ' +
    `model-page slot app (e.g. "targets": [{ "slotId": "${MODEL_SLOT_IDS[0]}" }])`
  );
}

function urlOriginIfPublic(raw: string): string | null {
  const r = isPublicHttpsUrl(raw);
  if (!r.ok) return null;
  try {
    const u = new URL(raw);
    return `${u.protocol}//${u.host}`.toLowerCase();
  } catch {
    return null;
  }
}

/** The manifest keys that set an on-site store listing's text and links, beside `description`. */
export type ManifestListingTextKey = 'category' | 'tagline' | 'repository' | 'bugs';

/**
 * Why a new submission would refuse `value` as the manifest's `key`, or `null` when it is accepted.
 * The validator's own rule for each key (it calls this), so App Assistant's listing-text card refuses
 * exactly what a submit would. Client-bundle-safe like the rest of this module.
 */
export function manifestListingTextError(
  key: ManifestListingTextKey,
  value: unknown
): string | null {
  switch (key) {
    // When present it must be one of the known MARKETPLACE_CATEGORIES (referenced directly — never a
    // second hardcoded copy, so the validator, the const, and the published schema's `category`
    // enum can't drift). On approve, a present+valid category is copied onto AppBlock.category
    // only when a moderator hasn't already curated one (see approveRequest).
    case 'category':
      return isMarketplaceCategory(value)
        ? null
        : `category must be one of ${MARKETPLACE_CATEGORIES.join(', ')}`;
    // A STRING whose TRIMMED length is 1..140 — trimmed so a whitespace-only value is rejected
    // here rather than silently landing as a blank tagline on the store card, and so the cap
    // can't be evaded with padding. The cap mirrors off-site listings (see
    // MANIFEST_TAGLINE_MAX_LENGTH) so both store kinds render the same slot.
    case 'tagline': {
      if (typeof value !== 'string') return 'tagline must be a string';
      const trimmed = value.trim();
      if (trimmed.length === 0) return 'tagline must not be blank (omit it instead)';
      if (trimmed.length > MANIFEST_TAGLINE_MAX_LENGTH)
        return `tagline must be ≤${MANIFEST_TAGLINE_MAX_LENGTH} chars`;
      return null;
    }
    // The SHARED `validateRepositoryUrl` — the same function the off-site listing form uses —
    // rather than a second copy of the host allowlist and path rule here. The error is
    // re-labelled to the MANIFEST key name, because an on-site author who typed this into
    // `block.manifest.json` never saw a field called `sourceRepoUrl`.
    //
    // 🔴 TRIMMED, matching the tagline convention above: the validator measures the trimmed value
    // while the published JSON Schema's `maxLength` counts the raw string, so the schema stays no
    // MORE permissive than the server. `validateRepositoryUrl` trims internally; passing the raw
    // value keeps that single-sourced.
    case 'repository': {
      const repo = validateRepositoryUrl(value);
      return repo.ok ? null : repo.error.replace('sourceRepoUrl', 'repository');
    }
    // A URL STRING only, like `repository`. The npm `{ url, email }` object form is REFUSED with a
    // message rather than ignored, so an author who wrote it learns why no Support link appears.
    // The URL goes through the SHARED `validateIssueTrackerUrl`, re-labelled to the manifest key.
    case 'bugs': {
      if (typeof value !== 'string') return MANIFEST_BUGS_NOT_A_STRING;
      const tracker = validateIssueTrackerUrl(value);
      return tracker.ok ? null : tracker.error.replace('issueTrackerUrl', 'bugs');
    }
  }
}

export class BlockManifestValidator {
  // Back-compat overload: the existing test suite passes a bare bitmask (a number or a bigint).
  // Real callers pass the AppContext shape (with allowedOrigins) so the
  // H8 binding check actually runs.
  static validate(
    manifest: unknown,
    app: AppContext | bigint | number,
    opts?: ManifestValidationOptions
  ): ValidationResult {
    const ctx: AppContext =
      typeof app === 'number' || typeof app === 'bigint'
        ? { allowedScopes: BigInt(app), allowedOrigins: [] }
        : app;
    const errors: string[] = [];
    const oauthClientAllowedScopes = ctx.allowedScopes;

    if (!manifest || typeof manifest !== 'object') {
      return { valid: false, errors: ['manifest must be a JSON object'] };
    }
    const m = manifest as RawManifest;

    // blockId becomes the per-app subdomain `<blockId>.civit.ai`, so it must be
    // a DNS-label-safe slug (canonical rule, single-sourced with the published
    // schema + the CLI): lowercase, starts with a letter, no leading/trailing
    // hyphen, a–z/0–9/hyphen only, 3–40 chars.
    if (typeof m.blockId !== 'string') {
      errors.push('blockId must be a string');
    } else if (
      m.blockId.length < BLOCK_ID_MIN_LENGTH ||
      m.blockId.length > BLOCK_ID_MAX_LENGTH ||
      !BLOCK_ID_RE.test(m.blockId)
    ) {
      errors.push(
        'blockId must be 3–40 chars, lowercase, start with a letter, and contain only a–z, 0–9, hyphen (it becomes <blockId>.civit.ai)'
      );
    }
    // version must be a semantic version (canonical rule, single-sourced).
    if (typeof m.version !== 'string') {
      errors.push('version must be a string');
    } else if (!VERSION_RE.test(m.version)) {
      errors.push('version must be semver (e.g. 1.0.0)');
    }
    if (typeof m.name !== 'string' || m.name.length === 0) {
      errors.push('name must be a non-empty string');
    }

    if (typeof m.contentRating !== 'string' || !ALLOWED_CONTENT_RATINGS.has(m.contentRating)) {
      errors.push(`contentRating must be one of ${[...ALLOWED_CONTENT_RATINGS].join(', ')}`);
    }

    const renderMode = (m.renderMode as string | undefined) ?? 'iframe';
    if (!ALLOWED_RENDER_MODES.has(renderMode)) {
      errors.push(`renderMode must be one of ${[...ALLOWED_RENDER_MODES].join(', ')}`);
    }
    const trustTier = (m.trustTier as string | undefined) ?? 'unverified';
    if (!ALLOWED_TRUST_TIERS.has(trustTier)) {
      errors.push(`trustTier must be one of ${[...ALLOWED_TRUST_TIERS].join(', ')}`);
    }

    if ((renderMode === 'inline' || renderMode === 'hybrid') && trustTier === 'unverified') {
      errors.push('INLINE_REQUIRES_VERIFIED_TIER');
    }

    if (
      m.auth !== undefined &&
      (typeof m.auth !== 'string' || !ALLOWED_AUTH_MODES.has(m.auth as ManifestAuthMode))
    ) {
      errors.push(`auth must be one of ${[...ALLOWED_AUTH_MODES].join(', ')}`);
    }

    // Optional `category`, `tagline` and `repository` (absent is fine): each rule is
    // `manifestListingTextError`'s, which App Assistant's listing-text card also runs before it
    // writes one of these keys.
    for (const key of ['category', 'tagline', 'repository'] as const) {
      if (m[key] === undefined) continue;
      const error = manifestListingTextError(key, m[key]);
      if (error !== null) errors.push(error);
    }

    // Optional `bugs` (the public issue-tracker / support link): refused on a new submission,
    // only a warning on a re-validation (`strictIssueTrackerLink`).
    const warnings: string[] = [];
    if (m.bugs !== undefined) {
      const bugsError = manifestListingTextError('bugs', m.bugs);
      if (bugsError !== null) {
        if (opts?.strictIssueTrackerLink === false) {
          warnings.push(bugsError + MANIFEST_BUGS_IGNORED_SUFFIX);
        } else {
          errors.push(bugsError);
        }
      }
    }

    if (!Array.isArray(m.scopes)) {
      errors.push('scopes must be an array of strings');
    } else {
      for (const scope of m.scopes) {
        if (typeof scope !== 'string') {
          errors.push('scopes entries must be strings');
          continue;
        }
        if (!SCOPE_RE.test(scope)) {
          errors.push(`scope "${scope}" must be lowercase colon-separated (e.g. models:read:self)`);
          continue;
        }
        // Membership check (canonical, single-sourced): the scope must be one of
        // the known block scopes (BLOCK_SCOPE_TO_OAUTH_BIT — the authoritative
        // set). A well-formed-but-unknown scope (e.g. models:read:all) is
        // rejected here rather than silently ignored downstream.
        if (!isKnownBlockScope(scope)) {
          errors.push(`scope "${scope}" is not a known block scope`);
        }
      }
      const blockScopes = (m.scopes as unknown[]).filter((s): s is string => typeof s === 'string');
      const scopeCheck = validateBlockScopesAgainstOauthClient(
        blockScopes,
        oauthClientAllowedScopes
      );
      if (!scopeCheck.valid) {
        errors.push(
          `requested scopes exceed OAuth client allowedScopes: ${scopeCheck.rejectedScopes.join(
            ', '
          )}`
        );
      }

      // CROSS-FIELD: `auth: "oauth"` × any `apps:storage:*` scope is refused. Placed
      // INSIDE the `Array.isArray(m.scopes)` arm, after the per-element checks, because it
      // is a statement about the declared scope SET — a manifest whose `scopes` is not an
      // array already has its own error and nothing to cross-check. Deliberately does NOT
      // depend on `m.auth` being a VALID mode: `manifestWantsOauthToken` is an equality
      // test, so a garbage `auth` value yields false here and is reported once, by the
      // auth-mode check above, instead of twice.
      //
      // Why a refusal and not a downgrade to `block-token`: the `auth` mode is the author's
      // declared credential shape and the whole OAuth surface (consent, refresh, the app's
      // own REST calls) is built on it. Silently rewriting it would hand back a manifest the
      // author did not write; refusing tells them which of the two things to change.
      const storageScopes = appStorageScopesIn(m.scopes as unknown[]);
      if (manifestWantsOauthToken(m) && storageScopes.length > 0) {
        errors.push(oauthAppStorageConflictError(storageScopes));
      }

      // CROSS-FIELD: `auth: "oauth"` without `user:read:self` is refused — no OAuth token can
      // be minted for it, so the runtime falls back to a block JWT that OAuth-only APIs 401.
      // Same placement and same `manifestWantsOauthToken` predicate as the rule above, for the
      // same reasons. Independent of it: a manifest can trip both, and each names its own fix.
      if (manifestWantsOauthToken(m) && !m.scopes.includes(OAUTH_BASELINE_BLOCK_SCOPE)) {
        errors.push(oauthMissingBaselineScopeError());
      }
    }

    // Optional per-scope justifications (scope-id → rationale). Backward-compatible:
    // absent ⇒ nothing to check. When present it must be a plain object; every key
    // must be a scope the manifest actually declares (a justification for a scope
    // NOT in `scopes` is rejected, so no dangling rationale reaches the mod), and
    // every value must be a non-empty string ≤ SCOPE_JUSTIFICATION_MAX_LENGTH. The
    // platform only CAPTURES the dev's stated rationale here — it does not verify it.
    if (m.scopeJustifications !== undefined) {
      if (
        !m.scopeJustifications ||
        typeof m.scopeJustifications !== 'object' ||
        Array.isArray(m.scopeJustifications)
      ) {
        errors.push(
          'scopeJustifications must be an object mapping scope-id to a justification string'
        );
      } else {
        const declaredScopes = new Set(
          Array.isArray(m.scopes)
            ? (m.scopes as unknown[]).filter((s): s is string => typeof s === 'string')
            : []
        );
        for (const [scope, justification] of Object.entries(
          m.scopeJustifications as Record<string, unknown>
        )) {
          if (!declaredScopes.has(scope)) {
            errors.push(
              `scopeJustifications references scope "${scope}" which is not in the manifest's scopes`
            );
            continue;
          }
          if (typeof justification !== 'string' || justification.length === 0) {
            errors.push(`scopeJustifications["${scope}"] must be a non-empty string`);
          } else if (justification.length > SCOPE_JUSTIFICATION_MAX_LENGTH) {
            errors.push(
              `scopeJustifications["${scope}"] must be ≤${SCOPE_JUSTIFICATION_MAX_LENGTH} chars`
            );
          }
        }
      }
    }

    // ENFORCEMENT (was presentation-only): every declared SENSITIVE scope — the
    // subset that can spend/read the viewer's Buzz, read their PRIVATE data, or
    // write data other users see (see SENSITIVE_BLOCK_SCOPES) — MUST carry a
    // non-empty justification. `scopeJustifications` used to be fully optional;
    // for sensitive scopes it is now REQUIRED, so a moderator always sees WHY an
    // elevated-risk permission was requested. An entirely-absent
    // `scopeJustifications` (previously valid) now fails when any sensitive scope
    // is declared. Reuses the single-sourced sensitive set (never re-hardcodes
    // it), and runs for every SUBMIT path because both the CLI submit-version and
    // the web `updateManifest` funnel through `validateSubmission` → this
    // `validate`.
    //
    // SUBMIT-ONLY (default on): the moderator APPROVE re-validation passes
    // `enforceSensitiveScopeJustification:false` so a LEGACY pending request
    // (submitted before this shipped, no justification) stays approvable. Only
    // THIS rule is exempted on approve — every other check above still runs.
    if (opts?.enforceSensitiveScopeJustification !== false) {
      // DRY: the rule (which sensitive scopes are unjustified + the message) is
      // single-sourced in block-scope.constants so this validator and the
      // submit-time gate in `submitVersion` can never drift. The `!== false`
      // gate (approve exemption for legacy pending requests) stays HERE; the
      // helper is the pure rule and always evaluates.
      const unjustifiedSensitive = unjustifiedSensitiveScopes(m);
      if (unjustifiedSensitive.length > 0) {
        errors.push(sensitiveScopeJustificationError(unjustifiedSensitive));
      }
    }

    // H8: build the app-bound origin allowlist. Manifest URLs (iframe.src,
    // assetBundleUrl) must be on origins the registrant actually controls,
    // not arbitrary HTTPS endpoints. Without this binding, anyone with
    // JOB_TOKEN access could register a manifest pointing at
    // `https://victim.civitai.com/` and impersonate the victim app at
    // token-issuance time.
    const allowedOriginSet = new Set(
      ctx.allowedOrigins.map((o) => normalizeOriginLoose(o)).filter((s): s is string => !!s)
    );
    function checkAppOriginBinding(field: string, raw: string) {
      const origin = urlOriginIfPublic(raw);
      if (!origin) return; // already failed isPublicHttpsUrl earlier
      if (allowedOriginSet.size === 0) {
        errors.push(`${field} rejected: app has no allowedOrigins registered`);
        return;
      }
      if (!allowedOriginSet.has(origin)) {
        errors.push(`${field} rejected: origin ${origin} not in OauthClient.allowedOrigins`);
      }
    }

    // assetBundleUrl is a v2 surface but ships in the manifest blob today.
    // Validate it now so Phase 2 can fetch the bundle without re-validation
    // (stored SSRF: http://169.254.169.254/...).
    if (m.assetBundleUrl !== undefined) {
      if (typeof m.assetBundleUrl !== 'string') {
        errors.push('assetBundleUrl must be a string');
      } else {
        const check = isPublicHttpsUrl(m.assetBundleUrl);
        if (!check.ok) errors.push(`assetBundleUrl rejected: ${check.reason}`);
        else checkAppOriginBinding('assetBundleUrl', m.assetBundleUrl);
      }
    }

    // H-3: publicSettingsKeys is an optional allowlist of `settings` keys
    // that listForModel is allowed to echo to anonymous viewers. Each key
    // must be a plain string; empty/omitted = no public exposure. We cap
    // the array length so a malicious manifest can't slowly bloat the
    // response shape.
    if (m.publicSettingsKeys !== undefined) {
      if (!Array.isArray(m.publicSettingsKeys)) {
        errors.push('publicSettingsKeys must be an array of strings');
      } else if (m.publicSettingsKeys.length > 32) {
        errors.push('publicSettingsKeys must contain at most 32 entries');
      } else {
        for (const k of m.publicSettingsKeys) {
          if (typeof k !== 'string' || k.length === 0 || k.length > 64) {
            errors.push('publicSettingsKeys entries must be non-empty strings ≤64 chars');
            break;
          }
        }
      }
    }

    // DIGITAL GOODS catalog. `parseManifestGoods` is the single rule: this gate
    // and the purchase endpoint both call it, so a catalog entry that cannot be
    // validated here is also unbuyable there rather than sellable on terms no
    // moderator approved.
    for (const goodsError of parseManifestGoods(m).errors) errors.push(goodsError);
    // Declaring a catalog without the scope to sell it is a dead manifest, and
    // silently accepting it means the author finds out from a 403 in production.
    if (Array.isArray(m.goods) && m.goods.length > 0) {
      const declared = Array.isArray(m.scopes) ? m.scopes : [];
      if (!declared.includes('goods:purchase:self')) {
        errors.push('goods requires the goods:purchase:self scope');
      }
    }

    for (const analyticsError of parseManifestAnalytics(m).errors) errors.push(analyticsError);

    // APP STORAGE declaration. `parseManifestStorage` is the single rule (shape, cross-field
    // and the phase switch `APP_STORAGE_ENABLED_FEATURES`); `appStorageScopeErrors` ties it
    // to the declared scopes. The storage routes will read the same parse, so a collection
    // that cannot be validated here is unreachable there.
    const storage = parseManifestStorage(m);
    for (const storageError of storage.errors) errors.push(storageError);
    for (const scopeError of appStorageScopeErrors(m.scopes, storage)) errors.push(scopeError);

    if (!m.iframe || typeof m.iframe !== 'object') {
      // For renderMode=inline+verified, iframe may be omitted in v2. v1: require iframe.
      if (renderMode === 'iframe') errors.push('iframe block is required for renderMode=iframe');
    } else {
      const iframe = m.iframe;
      if (typeof iframe.src !== 'string') {
        errors.push('iframe.src must be a string');
      } else {
        const check = isPublicHttpsUrl(iframe.src);
        if (!check.ok) errors.push(`iframe.src rejected: ${check.reason}`);
        else checkAppOriginBinding('iframe.src', iframe.src);
      }
      if (
        typeof iframe.minHeight !== 'number' ||
        iframe.minHeight < HEIGHT_MIN_FLOOR ||
        iframe.minHeight > HEIGHT_MAX_CEILING
      ) {
        errors.push(
          `iframe.minHeight must be a number in [${HEIGHT_MIN_FLOOR}, ${HEIGHT_MAX_CEILING}]`
        );
      }
      if (
        iframe.maxHeight !== null &&
        (typeof iframe.maxHeight !== 'number' ||
          iframe.maxHeight < HEIGHT_MIN_FLOOR ||
          iframe.maxHeight > HEIGHT_MAX_CEILING)
      ) {
        errors.push(
          `iframe.maxHeight must be null or a number in [${HEIGHT_MIN_FLOOR}, ${HEIGHT_MAX_CEILING}]`
        );
      }
      if (
        typeof iframe.minHeight === 'number' &&
        typeof iframe.maxHeight === 'number' &&
        iframe.maxHeight < iframe.minHeight
      ) {
        errors.push('iframe.maxHeight must be ≥ iframe.minHeight');
      }
      if (typeof iframe.resizable !== 'boolean') {
        errors.push('iframe.resizable must be a boolean');
      }
      const tierForSandbox = (ALLOWED_TRUST_TIERS.has(trustTier) ? trustTier : 'unverified') as
        | 'unverified'
        | 'verified'
        | 'internal';
      if (typeof iframe.sandbox !== 'string' || iframe.sandbox.length === 0) {
        errors.push('iframe.sandbox must be a non-empty string');
      } else {
        validateSandbox(iframe.sandbox, tierForSandbox, errors);
      }
    }

    // W10 (+ pre-existing gap closure): validate `targets[].slotId`. Each target
    // must be an object whose `slotId` is a KNOWN registered slot id. This was
    // previously UN-validated — a manifest could declare an arbitrary slot
    // string that listForModel / the registry would never match (silent
    // mis-install). Optional (a page-only app may have no model targets).
    if (m.targets !== undefined) {
      if (!Array.isArray(m.targets)) {
        errors.push('targets must be an array');
      } else {
        if (m.targets.length > 16) {
          errors.push('targets must contain at most 16 entries');
        }
        for (const t of m.targets) {
          if (!t || typeof t !== 'object') {
            errors.push('each target must be an object');
            continue;
          }
          const slotId = (t as { slotId?: unknown }).slotId;
          if (typeof slotId !== 'string' || slotId.length === 0) {
            errors.push('each target must carry a non-empty slotId string');
            continue;
          }
          if (!isKnownSlotId(slotId)) {
            errors.push(`target slotId "${slotId}" is not a known slot`);
            continue;
          }
          // A model-page target must be a model (region) slot, not the page
          // slot — the page surface is declared via the `page` field, not a
          // `targets` entry.
          if (isPageSlot(slotId)) {
            errors.push(
              `target slotId "${slotId}" is the page slot — declare a full page via the "page" field, not targets`
            );
          }
        }
      }
    }

    // W10 — validate the optional `page` descriptor. When present it must be an
    // object with a string `path` that starts with '/'; `title` is required
    // (shown in the host chrome) and `icon` is an optional string. A page app
    // also needs an iframe.src (validated above) — that is the bundle the page
    // route iframes.
    if (m.page !== undefined) {
      if (!m.page || typeof m.page !== 'object' || Array.isArray(m.page)) {
        errors.push('page must be an object');
      } else {
        const page = m.page as {
          path?: unknown;
          title?: unknown;
          icon?: unknown;
          buzzBudgetPerGen?: unknown;
        };
        if (typeof page.path !== 'string' || page.path.length === 0) {
          errors.push('page.path must be a non-empty string');
        } else if (!page.path.startsWith('/')) {
          errors.push('page.path must start with "/"');
        } else if (page.path.length > 256) {
          errors.push('page.path must be ≤256 chars');
        }
        if (typeof page.title !== 'string' || page.title.length === 0) {
          errors.push('page.title must be a non-empty string');
        } else if (page.title.length > 128) {
          errors.push('page.title must be ≤128 chars');
        }
        if (page.icon !== undefined && (typeof page.icon !== 'string' || page.icon.length > 128)) {
          errors.push('page.icon must be a string ≤128 chars');
        }
        // W10 generation spend — optional per-gen Buzz budget for the page's
        // `ai:write:budgeted` tokens. Must be a positive, finite integer when
        // present (the mint handler clamps it to BUZZ_BUDGET_CAP, so an over-cap
        // value isn't rejected here — it's silently capped at issuance — but a
        // non-positive / non-integer / non-finite value is a manifest bug).
        if (page.buzzBudgetPerGen !== undefined) {
          const b = page.buzzBudgetPerGen;
          if (typeof b !== 'number' || !Number.isFinite(b) || !Number.isInteger(b) || b <= 0) {
            errors.push('page.buzzBudgetPerGen must be a positive integer');
          }
        }
        // A page app must ship an iframe block (the bundle the full page mounts).
        if (!m.iframe || typeof m.iframe !== 'object') {
          errors.push('a manifest declaring "page" must also declare an iframe block');
        }
      }
    }

    // Config-as-code: buildCommand (optional). dev-supplied + runs in the build
    // sandbox — shape-constrain it (defense-in-depth) to a documented allowlist
    // and reject shell metacharacters. Optional + backward-compatible: a manifest
    // without buildCommand still validates.
    if (m.buildCommand !== undefined) {
      if (typeof m.buildCommand !== 'string') {
        errors.push('buildCommand must be a string');
      } else if (m.buildCommand.length === 0) {
        errors.push('buildCommand must be a non-empty string');
      } else if (m.buildCommand.length > BUILD_COMMAND_MAX_LENGTH) {
        errors.push(`buildCommand must be ≤${BUILD_COMMAND_MAX_LENGTH} chars`);
      } else if (SHELL_METACHAR_RE.test(m.buildCommand)) {
        errors.push('buildCommand must not contain shell metacharacters');
      } else if (!BUILD_COMMAND_RE.test(m.buildCommand)) {
        errors.push(
          'buildCommand must match an allowed build invocation ' +
            '(e.g. "npm run build", "pnpm run <script>", "vite build", "npx vite build")'
        );
      }
    }

    // Config-as-code: outputDir (optional). A safe RELATIVE path the build emits
    // into. No leading '/', no '..' traversal, no backslashes / NUL. Default is
    // `dist` (applied downstream when omitted — the validator only enforces the
    // shape of an explicit value). Optional + backward-compatible.
    if (m.outputDir !== undefined) {
      if (typeof m.outputDir !== 'string') {
        errors.push('outputDir must be a string');
      } else if (m.outputDir.length === 0) {
        errors.push('outputDir must be a non-empty string');
      } else if (m.outputDir.length > 256) {
        errors.push('outputDir must be ≤256 chars');
      } else if (m.outputDir.startsWith('/')) {
        errors.push('outputDir must be a relative path (no leading "/")');
      } else if (
        // Reject any path traversal segment ('..'), backslash separators, NUL,
        // and Windows drive prefixes (C:\). Split on both separators so a
        // `foo/../bar` or `foo\..\bar` traversal is caught regardless of OS form.
        m.outputDir.includes('\0') ||
        m.outputDir.includes('\\') ||
        /(^|\/)\.\.(\/|$)/.test(m.outputDir) ||
        /^[a-zA-Z]:/.test(m.outputDir)
      ) {
        errors.push('outputDir must not contain path traversal ("..") or absolute/Windows paths');
      }
    }

    const warned = warnings.length > 0 ? { warnings } : {};
    return errors.length === 0 ? { valid: true, ...warned } : { valid: false, errors, ...warned };
  }

  /**
   * SUBMISSION gate. Runs the synchronous shape/security `validate` above, the
   * build pipeline's surface rule ({@link manifestSurfaceError}), AND the
   * accurate ReDoS + input-bound check on `settings` field patterns, merging the
   * errors. This is the method every manifest SUBMISSION path must call (git-push
   * webhook, developer manifest API, `blocks.updateManifest`, publish-request
   * approve) — it makes "a stored/approved manifest ⇒ its setting patterns are
   * non-exponential and input-bounded" an ENFORCED invariant, giving the
   * developer real feedback at submit time instead of a silent fail-open later.
   *
   * `validate` stays synchronous (client-safe, used everywhere else). The ReDoS
   * analysis lives in a SERVER-ONLY module reached via dynamic `import()` so
   * `recheck` never enters the client bundle, and it is only loaded when the
   * manifest actually declares a string pattern (the common no-pattern manifest
   * pays nothing).
   */
  static async validateSubmission(
    manifest: unknown,
    app: AppContext | bigint | number,
    opts?: ManifestValidationOptions
  ): Promise<ValidationResult> {
    const base = this.validate(manifest, app, opts);
    const errors: string[] = base.valid ? [] : [...base.errors];

    const surfaceError = manifestSurfaceError(manifest);
    if (surfaceError) errors.push(surfaceError);

    const settings =
      manifest && typeof manifest === 'object' && !Array.isArray(manifest)
        ? (manifest as RawManifest).settings
        : undefined;
    // Only pay the recheck load when there's at least one string `pattern` to
    // analyze — keeps the overwhelmingly-common no-pattern submission cheap.
    const hasStringPattern =
      !!settings &&
      typeof settings === 'object' &&
      !Array.isArray(settings) &&
      Object.values(settings as Record<string, unknown>).some(
        (def) =>
          !!def &&
          typeof def === 'object' &&
          !Array.isArray(def) &&
          typeof (def as { pattern?: unknown }).pattern === 'string'
      );
    if (hasStringPattern) {
      const { collectSettingsPatternErrors } = await import(
        '~/server/services/blocks/settings-pattern-guard'
      );
      errors.push(...(await collectSettingsPatternErrors(settings)));
    }

    // The same ReDoS gate for every `pattern` in a storage collection's `schema`, which the
    // document store runs on every write. `parseManifestStorage` already bounded each pattern's
    // input (`maxLength`), which cannot save an exponential one, and the manifest's pattern
    // count (APP_STORAGE_MANIFEST_MAX_PATTERNS). Fail-closed like settings. Analysed with the
    // flags the store compiles them with, and each distinct (pattern, flags) once: every
    // analysis blocks the event loop.
    const schemaPatterns = collectionSchemaPatterns(parseManifestStorage(manifest));
    if (schemaPatterns.length > 0) {
      const { isPatternRedosVulnerable } = await import(
        '~/server/services/blocks/settings-pattern-guard'
      );
      const verdicts = new Map<string, boolean>();
      for (const { at, pattern, flags } of schemaPatterns) {
        const key = JSON.stringify([pattern, flags]);
        let vulnerable = verdicts.get(key);
        if (vulnerable === undefined) {
          vulnerable = await isPatternRedosVulnerable(pattern, flags);
          verdicts.set(key, vulnerable);
        }
        if (vulnerable) {
          errors.push(
            `${at} is vulnerable to ReDoS (catastrophic backtracking) — remove nested or overlapping unbounded quantifiers (e.g. "(a+)+") or simplify the expression`
          );
        }
      }
    }

    const warned = base.warnings && base.warnings.length > 0 ? { warnings: base.warnings } : {};
    return errors.length === 0 ? { valid: true, ...warned } : { valid: false, errors, ...warned };
  }
}
