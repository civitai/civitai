import { decodeProtectedHeader, jwtVerify } from 'jose';
import { isBrowsingLevelClaim } from '@civitai/auth/browsing-level-claim';
import type { NextApiHandler, NextApiRequest, NextApiResponse } from 'next';
import { env } from '~/env/server';
import type { BearerCredential } from '~/server/auth/full-user-credential';
import { isImpersonationCut } from '~/server/auth/impersonation-cut';
import { APP_STORAGE_BASE_SCOPE } from '~/shared/constants/block-storage.constants';
import {
  blockClaimsAppLabel,
  blockRequestResult,
  ensureRegisterAppBlockRuntimeMetrics,
  recordBlockConsentMarkerUnavailable,
  recordBlockRestApprovalVerdict,
  recordConsentStrip,
  recordBlockRevocationRefusal,
  type AppBlockEndpoint,
} from '~/server/metrics/app-block-runtime.metrics';
import { isAppBlocksRuntimeEnabled } from '~/server/services/app-blocks-flag';
import { sessionHostDomains, sessionHostKind } from '~/server/services/blocks/dev-tunnel-session';
import { previewHostHash } from '~/server/services/blocks/preview-session-host';
import { resolveRestApprovalVerdict } from '~/server/services/blocks/block-approval.service';
import { BlockRevocation } from '~/server/services/block-revocation.service';
import {
  applyRevocations,
  ConsentRevocation,
  revokedScopesForToken,
  shouldConsultMarker,
} from '~/server/services/blocks/consent-revocation.service';
// Static, not the dynamic `await import(...)` this file uses for `getGrantedScopes` further
// down: `consent-revocation.service` above already pulls `scope-grant.service` into this
// module's static graph, so naming one more pure predicate from it adds no edge and no cycle.
//
// ⚠️ AND THAT MEANS THE DYNAMIC FORM BELOW IS VESTIGIAL, NOT CYCLE-AVOIDANCE — do not read the
// contrast as a warning. By the time it runs the module is already loaded; it is the same
// lazy-load idiom that function uses two lines later for `server-domain`. Said explicitly
// because leaving the contrast unexplained invites the next reader to "restore consistency" by
// making this one dynamic too, for a reason that does not exist.
import { isConsentExemptScope } from '~/server/services/blocks/scope-grant.service';
import {
  BLOCK_TOKEN_AUDIENCE,
  BLOCK_TOKEN_ISSUER,
  DEV_TOKEN_LIFETIME_SECONDS,
  RUNNER_TOKEN_LIFETIME_SECONDS,
  DELEGATE_TOKEN_LIFETIME_SECONDS,
  getBlockTokenVerificationKeysByKid,
} from '~/server/services/block-token.service';
import {
  ANON_SUBJECT,
  HUB_TOKEN_JTI_PREFIX,
  isValidSubject,
  subjectForUserId,
  USER_SUB_RE,
} from '~/server/services/block-token-subject';
import { effectiveBlockScopes } from '~/shared/constants/block-effective-scopes';
import { isBlockMountId } from '~/shared/utils/block-mount-id';
import {
  resolvePerCallBuzzBudget,
  isKnownBlockScope,
  isPrivateRunAudience,
  impersonatedScopeAllowed,
  IMPERSONATION_DOC_READ_OPS,
  type PrivateRunAudience,
} from '~/shared/constants/block-scope.constants';
import {
  allBrowsingLevelsFlag,
  domainBrowsingCeiling,
} from '~/shared/constants/browsingLevel.constants';
import {
  isBlockActionDetail,
  type BlockActionDetail,
} from '~/shared/constants/block-action-detail';

/**
 * Block-scope middleware — wraps a Next.js API handler with block JWT
 * validation, scope enforcement, context binding, and CORS.
 *
 * Behavior matrix:
 *   - No Authorization: Bearer header           → fall through to existing handler (session auth)
 *   - Authorization: Bearer <opaque API key>    → fall through (legacy API key path)
 *   - Authorization: Bearer <hub OAuth token>   → if its OauthClient owns an AppBlock: build block
 *                                                 claims from the viewer's grant, set req.blockClaims
 *   - Authorization: Bearer <RS256 block JWT>   → validate, bind to context, set req.blockClaims
 *
 * See docs/features/app-blocks.md for the overall architecture.
 */

export interface BlockTokenClaims {
  iss: string;
  aud: string;
  sub: string;
  iat: number;
  exp: number;
  jti: string;
  blockId: string;
  appId: string;
  /**
   * AppBlock.id (`apb_<ulid>`). Distinct from `appId` which is the
   * OauthClient.id. Used to write BlockScopeInvocation rows without
   * a per-request DB lookup.
   */
  appBlockId: string;
  blockInstanceId: string;
  ctx: Record<string, unknown>;
  scopes: string[];
  /**
   * The per-call generation ceiling the app declared (`page.buzzBudgetPerGen` /
   * `settings.buzz_budget_per_gen`), clamped by the minting resolver.
   *
   * 🔴 A SUBMIT GATE READS IT ONLY THROUGH `blockPerCallBudget` — see that
   * function for what the indirection is and is not doing today. The read
   * surfaces that merely REPORT the number to the block (`/api/v1/blocks/me`,
   * `blocks.getMyViewer`) project it directly and are ledgered as such in
   * `src/server/services/__tests__/no-direct-block-budget-claim-read.test.ts`.
   */
  buzzBudget?: number;
  /**
   * AUTHORITATIVE color-domain maturity ceiling (bitwise browsing-level flag,
   * from `domainBrowsingCeiling`) stamped at mint. The block generation path
   * derives `allowMatureContent` from this — never from a client body field.
   * ABSENT on legacy tokens minted before the maturity feature → consumers
   * MUST fail closed (treat as SFW). The block catalog endpoints
   * (/api/v1/blocks/models, /api/v1/blocks/images) likewise intersect the
   * requested browsing level with this ceiling so a SFW-domain token can never
   * widen to mature catalog content.
   */
  maxBrowsingLevel?: number;
  /**
   * The viewer's own browsing level intersected with `maxBrowsingLevel`, stamped
   * at mint. Absent on tokens minted before it existed: consumers fail closed to
   * PG (`resolveViewerBrowsingLevel`).
   */
  viewerBrowsingLevel?: number;
  /** Advisory: the color domain the token was minted on (`green`|`blue`|`red`). */
  domain?: string;
  /**
   * DEV-TOKEN marker. ⚠️ THIS USED TO SAY "ONLY on tokens minted by the mod-gated
   * dev-token endpoint (`/api/v1/blocks/dev-token`) for the `dev:live` localhost
   * harness", and that is wrong in the direction that matters: the claim is stamped
   * unconditionally by `signDevScopedPageToken`, which is reached by SIX mint paths
   * across `/api/v1/blocks/dev-token` (approved / pending / local-manifest),
   * `/api/v1/block-tokens` (ephemeral tunnel / owner-non-approved tunnel) and the tRPC
   * review-sandbox mint. So `dev === true` identifies a LIFETIME class, not a caller and
   * not a capability — reading it as "the dev:live harness" is how a guard came to exempt
   * all six from the approved-status check (clawgate #571). Anything deciding
   * AUTHORIZATION on this claim must narrow it further; see
   * `resolveAppBlockApprovalVerdict` for the population table.
   * It selects the per-token-type max-age cap in `verifyBlockToken`
   * (4h for dev, 15min for every other token). The claim is only trustworthy
   * BECAUSE the signature (RS256, our kid) is verified before it's read — a
   * forged `dev:true` can't pass the signature gate. The claim is optional and
   * MUST be a boolean if present; an absent OR non-boolean `dev` fails safe to
   * the SHORTER 15min cap (and a non-boolean is rejected outright).
   */
  dev?: boolean;
  /**
   * MOD REVIEW SANDBOX "run for real" marker (#2831) — present (true) ONLY on a
   * token minted by `mintReviewBlockToken({ runForReal: true })` (a moderator's
   * consent-gated opt-in). The runtime spend paths (submitWorkflow / customComfy)
   * read it to enforce the TIGHT per-(mod, publishRequestId) AGGREGATE Buzz
   * ceiling instead of the ordinary per-user daily cap. Trustworthy ONLY because
   * the RS256 signature is verified before it is read. Optional; MUST be a boolean
   * if present (a non-boolean is rejected outright; absent → treated as false).
   */
  reviewRunForReal?: boolean;
  /**
   * PRIVATE-RUN marker — present (true) ONLY on a token minted for a private run of
   * a DELISTED / SUSPENDED app (owner, accepted listing collaborator, or moderator).
   * The two MONEY arms read it: `recordSpendAttribution` voids the spend-attribution
   * row, and `resolveBlockAuthorFeePayee` refuses the per-generation author fee
   * before any debit. Trustworthy ONLY because the RS256 signature is verified
   * before it is read. Optional; MUST be a boolean if present (a non-boolean is
   * rejected outright; absent → treated as false, i.e. an ordinary chargeable run).
   *
   * 🔴 ABSENT MUST MEAN "CHARGE NORMALLY", NOT "SUPPRESS". Both arms test
   * `=== true`, so a missing or garbage claim fails toward the pre-existing
   * behaviour rather than silently disabling a live money rail for every token.
   * ⚠️ What actually makes that safe is the TOKEN BOUNDARY, not the comparison:
   * the guard below rejects any non-boolean outright, so neither arm can be
   * reached with a truthy non-boolean in the first place. A third arm added later
   * must not rely on truthiness on the strength of this paragraph.
   *
   * 🔴 TWO MONEY ARMS READ IT TODAY, BUT THAT IS NOT THE CLOSED SET OF READERS A
   * PRIVATE RUN NEEDS, AND READING IT AS ONE IS THE EXPENSIVE MISTAKE. A private
   * run serves a DELISTED / SUSPENDED app's bundle, so it must also pass
   * `resolveAppBlockApprovalVerdict` (`blocks/block-approval.service.ts`) — the
   * ONE place that decides which signed claim exempts a token from the
   * approved-status decision, today only the `dev && reviewRunForReal` PAIR. The
   * arm for a private run belongs THERE, keyed the same paired way, not
   * open-coded as a status bypass in a new mint branch: that predicate is
   * ledgered by `services/__tests__/no-unguarded-block-rest-token.test.ts`, and a
   * second spelling of it is exactly what that ledger exists to prevent.
   *
   * 🔴 AND IT IS NOT THE CLOSED SET OF MONEY RAILS EITHER. `social:tip:self`
   * (`pages/api/v1/blocks/tip.ts`) moves IRREVERSIBLE Buzz from the viewer to any
   * `toUserId` the block's own code names, has no status check of its own, and is
   * not in `PAGE_FORBIDDEN_SCOPES` — so it is refused on a delisted app ONLY by
   * the approval verdict above. Widening that verdict for a private run admits
   * this route in the same move. The sibling owner-crediting rail
   * `goods:purchase:self` is already closed (it requires an approved block).
   * ✅ BOTH ITEMS ABOVE ARE NOW CLOSED, and each is recorded where it landed so this
   * docblock cannot go stale in the direction that matters (claiming an open hazard
   * that is shut, which is how a guard gets "fixed" twice or deleted once):
   *   - the approval-verdict arm is `resolveAppBlockApprovalVerdict`'s
   *     `private_run_exempt` branch, keyed on the `privateRun` + `privateRunAudience`
   *     PAIR exactly as this docblock asked;
   *   - `social:tip:self` is stripped in `clampPrivateRunScopes` via
   *     `PRIVATE_RUN_FORBIDDEN_SCOPES`, so the third rail is closed by scope rather
   *     than by a third arm.
   * The "two money arms" wording remains correct as a statement about the author-fee
   * and attribution rails; the tip rail is closed by the clamp, not by an arm.
   */
  privateRun?: boolean;
  /**
   * WHICH audience a private run was admitted as: `owner`, `editor` or `moderator`.
   *
   * Present ONLY alongside `privateRun: true` (the signer refuses the lone form, and
   * the shape guard below refuses it again on the consume side). Two readers, both of
   * which BRANCH on it rather than merely carrying it:
   *   - `resolveAppBlockApprovalVerdict` requires the PAIR to grant
   *     `private_run_exempt`, so a status exemption is never one flipped bit wide;
   *   - the runtime editor read-only belt in `blocks.router.ts` refuses a spend for
   *     `'editor'`, behind the mint-time `ai:write:budgeted` strip.
   *
   * Validated against the closed `PRIVATE_RUN_AUDIENCES` set, not merely typeof-string:
   * an unrecognised value would otherwise fail an `=== 'editor'` test and be treated as
   * an owner, which is the wrong direction for a guard to fail in.
   */
  privateRunAudience?: PrivateRunAudience;
  /**
   * `'runner'` on a token minted for a recipe runner acting on a user's offline grant.
   * Such a token may only submit a workflow: `verifyBlockToken` refuses it unless the
   * caller opts in with `admitRunner`, and only `submitWorkflow` does.
   *
   * `'delegate'` on a token minted for an agent client acting on a user's delegated grant for
   * one app. Refused unless the caller opts in with `admitDelegate`; each admitting seam then
   * re-checks the grant per request (`checkDelegateGrantLive`).
   */
  mintOrigin?: 'runner' | 'delegate';
  /** The OAuth client a delegate token was minted for; present exactly when `mintOrigin` is `'delegate'`. */
  delegateClientId?: string;
  /**
   * The app version (commit sha) the run page's frame loaded, `null` for an app without one. Set
   * only on a page token whose mint request named it (the run page does; the dev-tunnel host and
   * an OAuth mint do not). A publish without asking requires it to be the app's current version.
   */
  runningVersionSha?: string | null;
  /**
   * The run page's load this token was minted for: the same value on every re-mint of one page
   * load, so a publish without asking can tell the outputs that page made (`allSubmittedOnMount`)
   * across token refreshes. Set only on a page token whose mint request named it.
   */
  mountId?: string;
  /** The recipe run a runner token was minted for; present exactly when `mintOrigin` is. */
  runId?: string;
  /** The run authorization a runner token spends under; present exactly when `mintOrigin` is. */
  authorizationId?: string;
  /** The single run id or standing trigger id the mint derived `runId` from; likewise. */
  runKey?: string;
  /**
   * The moderator whose impersonation of `sub` minted this token. `impExp` (epoch ms, the end of that
   * impersonation) and `impId` (that impersonation start) travel with it: all three or none.
   */
  impersonatedBy?: number;
  impExp?: number;
  impId?: string;
  /** With `impersonatedBy` only: signed at mint when server config admits the pair. */
  staffActAs?: true;
}

/**
 * The impersonation claims are all present or all absent, well-formed, end no later than the
 * impersonation, sit on no other token kind, and carry only read scopes (plus the staff act-as
 * scopes on a `staffActAs` token).
 */
function impersonationClaimsValid(claims: BlockTokenClaims): boolean {
  const { impersonatedBy, impExp, impId, staffActAs } = claims;
  if (impersonatedBy === undefined && impExp === undefined && impId === undefined) {
    return staffActAs === undefined;
  }
  if (!Number.isSafeInteger(impersonatedBy) || (impersonatedBy as number) <= 0) return false;
  if (typeof impExp !== 'number' || !Number.isFinite(impExp)) return false;
  if (typeof impId !== 'string' || impId === '') return false;
  if (staffActAs !== undefined && staffActAs !== true) return false;
  if (claims.exp * 1000 > impExp) return false;
  if (claims.sub === ANON_SUBJECT) return false;
  if (
    claims.dev !== undefined ||
    claims.mintOrigin !== undefined ||
    claims.reviewRunForReal !== undefined
  ) {
    return false;
  }
  if (claims.privateRunAudience !== undefined && claims.privateRunAudience !== 'owner') {
    return false;
  }
  return claims.scopes.every((s) => impersonatedScopeAllowed(s, claims.staffActAs === true));
}

/**
 * THE per-call Buzz ceiling a submit gate compares against.
 *
 * ── 🔴 IT IS A MONEY GATE. DO NOT INLINE `claims.buzzBudget` IN ITS PLACE. ───
 * This section used to say "NOTHING A CALLER COULD NOT DO INLINE … a no-op on
 * behaviour", and that was TRUE UNTIL THE PRIVATE-RUN SURFACE LANDED and is now
 * FALSE. The body returns **0 for `privateRunAudience === 'editor'` even when a
 * budget WAS minted** — that is the one place an accepted collaborator's
 * read-only private run is enforced on the spend path. So it no longer returns
 * `claims.buzzBudget`, and routing a gate through it is no longer behaviour-
 * neutral.
 *
 * ⚠️ WHY THE STALE WORDING WAS WORSE THAN A MISSING COMMENT, AND HOW IT SURVIVED:
 * it is the FIRST thing a reader meets, and it told them the helper was a pure
 * consolidation. A further submit gate written on that understanding open-codes
 * `claims.buzzBudget`, inherits no editor clamp, and silently gives an editor
 * spend on a taken-down app — the exact failure the "IT IS ONE PLACE BECAUSE
 * N COPIES WOULD BE N BUGS" argument below exists to prevent. It survived because
 * the belt was added inside a file that ALSO moved on `main`: the paragraph is
 * still verbatim upstream, where it is correct, so a clean `git merge` could not
 * see the contradiction. Semantic conflict, zero textual conflict.
 *
 * Still true, and still the reason the helper exists: `pricesAuthorFee` does not
 * change the number for a non-editor, and the submit gates were copies of one
 * comparison.
 *
 * ── WHY IT EXISTS AT ALL ────────────────────────────────────────────────────
 * The submit gates spell the same comparison and are NOT interchangeable. The
 * txt2img, registry-step and multi-step workflow gates add the per-generation author
 * fee into the value they compare; the custom-comfy and pass-through gates do not,
 * because neither reserves one, and training charges no fee (that split is
 * documented at `src/server/services/blocks/author-fee-charge.service.ts` and
 * ledgered in `src/server/services/__tests__/no-divergent-author-fee-base.test.ts`).
 * Any future change to the ceiling is correct for at most one of those two
 * populations, so it has to be made somewhere that knows which gate is which.
 * This is that place; `pricesAuthorFee` is how each gate declares which it is.
 *
 * 🔴 THE FLAG IS CLASSIFICATION ONLY, AND HAS NO EFFECT. It changes no value, no
 * branch reads it, and there is no ceiling decision behind it yet. A gate passing
 * the "wrong" one is therefore not a defect today, because nothing consumes it.
 * Do not read its presence as evidence that a difference exists. It is pinned
 * against the fee call sites by
 * `src/server/services/__tests__/no-direct-block-budget-claim-read.test.ts` so the
 * classification cannot drift out of step with the fee before it becomes
 * load-bearing — which it does the moment any branch reads it.
 *
 * 🔴 A RAISED CEILING WAS PROPOSED HERE AND WITHDRAWN. Minting `buzzBudget` ABOVE
 * the declared ceiling so a fee fits underneath it is sound only where the fee is
 * inside the compared value, and it was unsound in two ways at once. On a
 * fee-free gate the number that clears the gate is the number reserved and
 * billed, so a raised ceiling spends real viewer Buzz above the ceiling the app's
 * manifest declared. And on a fee-pricing gate it is equally unsound whenever the
 * fee prices to zero — which it does for at least one generation type today — so
 * the headroom is generation headroom no fee ever consumes. The manifest schema
 * describes that declared number to authors as a safety ceiling against a
 * compromised app draining the viewer's Buzz, so exceeding it is the one thing it
 * must not do.
 *
 * So a future raised ceiling has to arrive as a SEPARATE claim whose name says it
 * is granted, read only by a gate that prices the fee into its compared value —
 * never by widening what `buzzBudget` means, which would hand the money-unsafe
 * value to every gate written the obvious way.
 *
 * ⚠️ TWO SUCH CEILINGS EXIST: `blockTrainingRunCeiling` (`kind:'training'`) and
 * `blockConfirmedStepCeiling` (a confirmed pass-through step). Both are fee-free (the
 * training author fee is zero by decision; the pass-through arm charges none), so the
 * fee half of the sentence above does not apply; what replaces it is that the grant
 * is a PER-JOB confirmation of one exact price, recorded only by the viewer's own
 * signed-in session — see `blockTrainingRunCeiling` for why that, and not a wider
 * `buzzBudget`, is what lets it exceed the declared number. Both check the grant
 * through `blockQuoteGrantRefusal`, which routes through this helper first.
 *
 * Returns 0 when no budget was minted, so a caller that skipped the
 * `typeof claims.buzzBudget !== 'number'` pre-check still fails CLOSED.
 */
export function blockPerCallBudget(
  claims: Pick<
    BlockTokenClaims,
    'buzzBudget' | 'privateRunAudience' | 'impersonatedBy' | 'staffActAs'
  >,
  // Classification only, read by no branch today — see the note above. Kept in
  // the signature so each gate declares its population and the ledger can pin
  // that declaration against the fee call sites. The directive must stay on the
  // line immediately above the parameter: anything between them and it silently
  // applies to the comment instead.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  opts: { pricesAuthorFee: boolean }
): number {
  // 🔴 THE EDITOR READ-ONLY BELT — the SECOND layer behind the mint-time scope strip,
  // and the reason it is HERE rather than at the submit gates.
  //
  // An accepted listing collaborator on a private run of a delisted app is READ-ONLY by
  // operator decision. That is delivered primarily by `clampPrivateRunScopes`, which
  // strips `ai:write:budgeted` for `audience: 'editor'` so the token cannot satisfy a
  // submit's scope requirement at all. This is the belt behind that brace, and the two
  // are NOT redundant in the way they look: the clamp is a decision taken ONCE at issue
  // time, while this is re-taken on every submit, so it also covers a token minted
  // before a clamp regression and still inside its lifetime.
  //
  // 🔴 IT IS ONE PLACE BECAUSE N COPIES WOULD BE N BUGS. Every submit gate compares a
  // cost against this ceiling (the two confirmed-quote gates via `blockQuoteGrantRefusal`), and
  // `no-direct-block-budget-claim-read` forces each through this function rather than
  // reading `claims.buzzBudget` directly — which is what lets a ceiling decision be made
  // once here and apply to all of them. Open-coding an audience check at each gate would
  // regenerate the same omission at every site, and the next gate would inherit nothing.
  //
  // Returning 0 rather than throwing: every caller already treats 0 as "no budget was
  // minted" and fails CLOSED on it, so this reuses a refusal path that is proven rather
  // than introducing a new error shape into the money gates. A refusal also must not
  // be distinguishable from an unbudgeted token — an editor learning that their token
  // was deliberately zeroed, versus merely unbudgeted, is a detail the app does not
  // need.
  //
  // Keyed on the SIGNED audience claim, validated by the verifier against the closed
  // `PRIVATE_RUN_AUDIENCES` set — so this equality test runs over three known values and
  // an unrecognised audience can never slip past it as an owner.
  if (claims.privateRunAudience === 'editor') return 0;
  if (claims.impersonatedBy !== undefined && claims.staffActAs !== true) return 0;
  if (typeof claims.buzzBudget !== 'number') return 0;
  return claims.buzzBudget;
}

/**
 * Hard per-run Buzz ceiling for an App Blocks `kind:'training'` run, whatever the
 * viewer consented to. Every other cap still applies on top.
 */
export const BLOCK_TRAINING_MAX_BUZZ_PER_RUN = 5000;

/**
 * Hard per-job Buzz ceiling for a CONFIRMED pass-through step — a fixed price above
 * the token's per-call budget that the viewer confirmed in host chrome. Every other
 * cap still applies on top. The same number as `BLOCK_TRAINING_MAX_BUZZ_PER_RUN` by
 * product decision, and a SEPARATE constant on purpose so the two can diverge.
 */
export const BLOCK_CONFIRMED_STEP_MAX_BUZZ_PER_JOB = 5000;

/**
 * The quote a viewer-confirmed submit is gated against — the server-stored record
 * written by an estimate and confirmed by the viewer's own signed-in session. Shared
 * by `kind:'training'` and the confirmed pass-through step.
 */
export type BlockQuoteGrant = {
  userId: number;
  appBlockId: string;
  blockInstanceId: string;
  /** The quoted whole-Buzz price of the job. */
  total: number;
  /** The session user who confirmed this exact quote, or null until one does. */
  consentedBy: number | null;
};

/** The `kind:'training'` quote grant — the shared shape, named for its first use. */
export type BlockTrainingQuoteGrant = BlockQuoteGrant;

/** Why a quote grant cannot be charged, in the order `blockQuoteGrantRefusal` checks. */
export type BlockQuoteGrantRefusal =
  /** No per-call budget was minted, or this is an editor's read-only private run. */
  | 'no-budget'
  /** The quote belongs to another viewer, app or install. */
  | 'not-bound'
  /** Nobody — or somebody other than the token subject — confirmed it. */
  | 'not-confirmed'
  /** The stored total is not a positive whole number. */
  | 'invalid-total';

/**
 * THE one check of a viewer-confirmed quote grant, shared by every ceiling that may
 * exceed the token's per-call budget — `null` when the grant may be charged, else why
 * not.
 *
 * 🔴 ONE RULE, ONE PLACE. The training and confirmed-step ceilings ask the same four
 * questions of the same record; a second copy is where one of them would drift. It
 * routes through `blockPerCallBudget` FIRST, so an unbudgeted token and an editor's
 * read-only private run can never be granted, whatever the record says.
 *
 * Fee-free by classification (`pricesAuthorFee: false`): neither grant charges an
 * author fee, so the number that clears this gate is the number reserved and charged.
 */
export function blockQuoteGrantRefusal(
  claims: Pick<
    BlockTokenClaims,
    | 'buzzBudget'
    | 'privateRunAudience'
    | 'impersonatedBy'
    | 'staffActAs'
    | 'appBlockId'
    | 'blockInstanceId'
  >,
  quote: BlockQuoteGrant,
  subjectUserId: number
): BlockQuoteGrantRefusal | null {
  if (blockPerCallBudget(claims, { pricesAuthorFee: false }) <= 0) return 'no-budget';
  if (
    quote.userId !== subjectUserId ||
    quote.appBlockId !== claims.appBlockId ||
    quote.blockInstanceId !== claims.blockInstanceId
  ) {
    return 'not-bound';
  }
  if (quote.consentedBy !== subjectUserId) return 'not-confirmed';
  if (!Number.isInteger(quote.total) || quote.total <= 0) return 'invalid-total';
  return null;
}

/**
 * THE per-run ceiling a `kind:'training'` submit compares against, in place of the
 * token's per-call budget.
 *
 * 🔴 THIS IS THE "SEPARATE, GRANTED CEILING" `blockPerCallBudget` SAYS A RAISED
 * CEILING MUST BE — and the reason it is allowed to exceed the app's declared
 * per-call budget is the one thing that budget exists to stand in for. The manifest
 * number is a ceiling against a compromised app spending the viewer's Buzz without
 * them; here the viewer confirmed THIS price in host chrome, and that confirmation is
 * recorded only by a procedure that requires the viewer's own signed-in session —
 * which the block, holding nothing but its own token, cannot call. The grant is
 * that record, not a token claim, so `buzzBudget` keeps meaning exactly what it did.
 *
 * 0 is the shared "no budget" refusal.
 *
 * Fee-free by classification (`pricesAuthorFee: false`): the training author fee
 * is zero, so the number that clears this gate is the number reserved and charged.
 * The grant itself is checked by `blockQuoteGrantRefusal`, shared with
 * `blockConfirmedStepCeiling`.
 */
export function blockTrainingRunCeiling(
  claims: Pick<
    BlockTokenClaims,
    | 'buzzBudget'
    | 'privateRunAudience'
    | 'impersonatedBy'
    | 'staffActAs'
    | 'appBlockId'
    | 'blockInstanceId'
  >,
  quote: BlockTrainingQuoteGrant,
  subjectUserId: number
): number {
  if (blockQuoteGrantRefusal(claims, quote, subjectUserId) !== null) return 0;
  return Math.min(quote.total, BLOCK_TRAINING_MAX_BUZZ_PER_RUN);
}

/**
 * THE per-job ceiling a CONFIRMED pass-through step submit compares against, in place
 * of the token's per-call budget — `{ ceiling }`, or the one reason it is refused.
 *
 * 🔴 THE SECOND "SEPARATE, GRANTED CEILING" `blockPerCallBudget` DESCRIBES, for the
 * same reason as `blockTrainingRunCeiling`: the viewer confirmed THIS fixed price in
 * host chrome, recorded only by a procedure that requires their own signed-in session
 * (`blocks.consentQuoteGrant`), which the block, holding nothing but its token, cannot
 * call. `buzzBudget` keeps meaning exactly what it did.
 *
 * 🔴 IT REFUSES ABOVE THE PER-JOB MAXIMUM; IT DOES NOT CLAMP. The training ceiling
 * clamps to its maximum and leaves the refusal to the submit's re-quote comparison;
 * here the record is refused outright (`above-max`), so the ceiling it grants IS the
 * confirmed total and the submit's one re-quote comparison (`requote > ceiling`) is
 * also its "above the confirmed price" refusal. One check per refusal, each with its
 * own reason, so removing any one of them is visible on its own.
 *
 * Fee-free by classification (`pricesAuthorFee: false`, via `blockQuoteGrantRefusal`):
 * the pass-through arm charges no author fee.
 */
export function blockConfirmedStepCeiling(
  claims: Pick<
    BlockTokenClaims,
    | 'buzzBudget'
    | 'privateRunAudience'
    | 'impersonatedBy'
    | 'staffActAs'
    | 'appBlockId'
    | 'blockInstanceId'
  >,
  quote: BlockQuoteGrant,
  subjectUserId: number
): { ceiling: number } | { refusal: BlockQuoteGrantRefusal | 'above-max' } {
  const refusal = blockQuoteGrantRefusal(claims, quote, subjectUserId);
  if (refusal !== null) return { refusal };
  if (quote.total > BLOCK_CONFIRMED_STEP_MAX_BUZZ_PER_JOB) return { refusal: 'above-max' };
  return { ceiling: quote.total };
}

export type BlockScopedNextApiRequest = NextApiRequest & {
  blockClaims?: BlockTokenClaims;
  /**
   * True when the per-scope consent marker could not be read for this request. The route's
   * own scope was consent-exempt, so it was served, but every revokable scope was stripped
   * from `blockClaims` fail-closed. A handler that sub-checks a consent-gated scope reads this
   * to answer "retry" rather than "not granted".
   */
  blockConsentUnavailable?: boolean;
};

/**
 * W13 richer audit detail — a mutation handler wrapped by `withBlockScope`
 * (tip, shared-storage increment, …) stashes a structured `BlockActionDetail`
 * on the response so the finish-writer below can include it on the audit row
 * WITHOUT a second write path. The middleware is the SINGLE writer; the handler
 * only annotates. Reads never stash — their label is derived from `scope` at
 * render time.
 *
 * 🔴 Best-effort by construction: `stashBlockActionDetail` can NEVER throw into
 * the handler's money path (it swallows), and `readBlockActionDetail` narrows a
 * possibly-absent/garbage value defensively. A missing or malformed stash simply
 * writes a plain (detail-less) row.
 */
const BLOCK_ACTION_DETAIL_KEY = '__civitaiBlockActionDetail';

export function stashBlockActionDetail(res: NextApiResponse, detail: BlockActionDetail): void {
  try {
    if (isBlockActionDetail(detail)) {
      (res as unknown as Record<string, unknown>)[BLOCK_ACTION_DETAIL_KEY] = detail;
    }
  } catch {
    /* audit annotation is best-effort — never let it perturb the response */
  }
}

export function readBlockActionDetail(res: NextApiResponse): BlockActionDetail | undefined {
  try {
    const stashed = (res as unknown as Record<string, unknown>)[BLOCK_ACTION_DETAIL_KEY];
    return isBlockActionDetail(stashed) ? stashed : undefined;
  } catch {
    return undefined;
  }
}

export interface WithBlockScopeOpts {
  /**
   * Accept a delegate agent's token (`mintOrigin: 'delegate'`), whose grant is then re-checked on
   * this request. Only the routes an agent driving one app needs set it; ledgered in
   * `no-delegate-token-admit-outside-allowlist.test.ts`.
   */
  admitDelegate?: boolean;
  /**
   * Low-cardinality LOGICAL name for this endpoint (e.g. 'tip', 'me',
   * 'model_detail', 'collections', 'shared_storage_top'). Used as the `endpoint` label on the
   * per-app REST-RED metrics (`civitai_app_block_requests_total` /
   * `civitai_app_block_request_duration_seconds`). Never derived from `req.url`,
   * so ids in the path can never leak into the label. Strictly enumerated — see
   * AppBlockEndpoint in ~/server/metrics/app-block-runtime.metrics. (A call site
   * may pass a resolver — see below — so this is no longer purely
   * handler-derived; what holds is that the value set stays enumerated.)
   *
   * A FUNCTION may be passed when one path serves two materially different
   * workloads and merging them would make the RED series unreadable — today
   * only `blocks/tools`, whose GET is a static registry read and whose POST is
   * a catalog search. It is resolved per request and its return type is the
   * same strict union, so this cannot become a channel for `req.url`: the call
   * site still has to name every value it can produce.
   *
   * 🔴 NOT a general "label from the request" hook. Anything derived from
   * client-controlled input belongs nowhere near this label — that is the whole
   * reason it is enumerated and handler-derived.
   */
  endpoint: AppBlockEndpoint | ((req: NextApiRequest) => AppBlockEndpoint);

  /**
   * The block scope this endpoint requires. When PRESENT, the middleware
   * enforces `claims.scopes.includes(requiredScope)` (403 on miss) AND runs
   * `enforceContextBinding` FOR THIS SCOPE — the standard per-scope
   * authorization path (me.ts, submit-version, settings, etc.).
   *
   * 🔴 It is the binding for THIS scope only, not for every scope the token
   * carries (#5063). If a handler consults a SECOND scope off `claims.scopes`
   * to widen what it returns — today only `collections:read:private`, in
   * `blocks/collections/index.ts:614` and `blocks/collections/[id]/index.ts:132`
   * — that scope's own binding is NOT run by the middleware and the handler
   * owns it. Both of today's sites are safe for reasons that hold without any
   * test: the scope is CONSENT-GATED (absent from `CONSENT_EXEMPT_SCOPES`) so
   * the anon mint strips it, AND both routes require `collections:read:self`,
   * whose non-anon binding does still run. A third such site must make its own
   * argument rather than inherit theirs — see the note at the foot of
   * `block-scope.required-scope-binding.test.ts`, which also records why the
   * mechanical ledger that briefly lived there was deleted rather than patched.
   *
   * When OMITTED ("any valid block token" mode), the middleware STILL performs
   * the FULL token validation (RS256 signature + kid, iss/aud/exp, max-age,
   * the claim shape guards incl. `maxBrowsingLevel`), the per-instance
   * revocation check, the `private, no-store` cache header, and exact-origin
   * CORS — it ONLY skips the per-scope authorization check and
   * `enforceContextBinding`. Anonymous callers (no token / non-JWT bearer) are
   * still rejected (the wrapped handler's own 401 guard fires).
   *
   * This mode exists for the block CATALOG endpoints (/api/v1/blocks/models,
   * /api/v1/blocks/images): they serve PUBLIC, maturity-clamped data, so a
   * specific declarable+grantable scope adds friction (CLI manifest validator +
   * per-app OauthClient.allowedScopes bit) with no security value. They need a
   * token ONLY for its signed `maxBrowsingLevel` claim — the authoritative
   * maturity ceiling source — NOT for authorization. Token validity + the
   * clamp (the viewer's level held to the domain cap,
   * resolveCatalogViewerBrowsingLevel, fail-closed PG) is the whole authority
   * surface; the scope gate would add nothing.
   */
  requiredScope?: string;
  /**
   * With `requiredScope: 'apps:storage'`: names the document-store operation a request performs.
   * An impersonated token may run only the read operations; a route without it runs none.
   */
  docOp?: (req: NextApiRequest, claims: Pick<BlockTokenClaims, 'blockId'>) => string | undefined;

  /**
   * WHAT THIS ROUTE DOES WHEN THE APPROVED-STATUS READ **FAILS** (verdict
   * `lookup_failed` — the replica threw, so we do not know whether the app is
   * allowed to run). ABSENT = refuse with 503, i.e. FAIL CLOSED, which is the
   * default for every route that does not opt out and the right default for a
   * route added later by someone who has not read this.
   *
   * `'serve'` opts a route into serving the request instead. It is still COUNTED
   * (`reason="lookup_failed"`) and still logged — only the response changes.
   *
   * 🔴 WHY ANY ROUTE OPTS OUT, and it is an AVAILABILITY argument, not a security
   * one. This read is new: before the approved-status gate the catalog routes made
   * no DB read at all. Failing them closed therefore does not restore some previous
   * posture — it INTRODUCES a coupling from every block REST route to one replica,
   * and a replica blip becomes a fleet-wide, simultaneous 503 for every block at
   * once. On a route where refusing removes no exposure, that trade is all cost.
   *
   * 🔴 IT IS THE SAME ARGUMENT THE `not_found` BRANCH ALREADY WON, applied to the
   * other verdict that is not a takedown. Every moderator takedown leaves a row
   * whose status is not `approved`, so 100% of this gate's protective value is in
   * `not_approved` — which is NOT opt-outable here and never refuses less. A read
   * that failed is not evidence of a takedown; it is evidence of an infra problem.
   *
   * 🔴 WHERE IT MAY BE USED, AND THE TEST IS EXPOSURE, NOT CONVENIENCE. Only on a
   * route where a suspended app reaching the handler obtains nothing it could not
   * obtain anyway. The set is asserted in BOTH directions, with a written rationale
   * per entry, in `no-unguarded-block-rest-token.test.ts`
   * (`LOOKUP_FAILURE_SERVE_RATIONALE`) — a route cannot quietly join or leave it.
   * Do NOT add it to a route that spends, writes, or discloses anything scoped to
   * the viewer; `tip.ts` is the worked counter-example and must always 503 here.
   *
   * ⚠️ NOT derivable from `requiredScope`, and that was the first thing tried. The
   * no-exposure set is NOT the no-`requiredScope` set: `models/[id]` declares
   * `requiredScope: 'models:read:self'` and is nevertheless the CLEAREST no-exposure
   * case in the table (dual-auth — an anonymous caller already gets the same body),
   * while the four unscoped catalog routes are a weaker version of the same argument
   * (public but maturity-clamped per token). One is a scope declaration and the
   * other is a statement about what the body discloses; they are different questions
   * that happen to correlate, so the declaration is explicit here rather than
   * inferred from a proxy that is wrong on the most important entry.
   */
  onApprovalLookupFailure?: 'serve';

  /**
   * Opt-in: answer CORS for an OPAQUE-origin caller (`Origin: null`) by echoing
   * `Access-Control-Allow-Origin: null`.
   *
   * WHY: UNVERIFIED App Blocks are sandboxed WITHOUT `allow-same-origin` unless
   * the viewer's `appBlocksSameOriginFrames` flag is on (see
   * `src/components/AppBlocks/sandbox.ts`), so for every other viewer the iframe
   * runs at an OPAQUE origin and every `fetch` it makes sends `Origin: null`.
   * (With the flag on it sends its real origin instead, which is allowed only if
   * the app's OauthClient.allowedOrigins lists it, as publish stamps, or it is a
   * live preview session host.) `null` can never be in the OauthClient.allowedOrigins
   * allowlist, so a direct (non-bridge) fetch's CORS preflight falls through to
   * the handler and 405s — the in-block resource browser (or collections / tip /
   * shared-storage rail) then can't load. (First hit by the catalog
   * selector; the collections, tip, and shared-storage REST endpoints a
   * block direct-fetches hit the SAME wall.)
   *
   * SAFE wherever authorization rests SOLELY on the Bearer block-JWT with NO
   * ambient/cookie credential — which is every block REST endpoint, so this is
   * set on both the PUBLIC catalog endpoints (/api/v1/blocks/{models,images})
   * and the per-user scoped ones (collections/tip/shared-storage). Block
   * iframes carry no civitai cookie and `Access-Control-Allow-Credentials` is
   * omitted, so `ACAO: null` grants NO tokenless access: the real request still
   * requires a valid short-lived block JWT in `Authorization` (an attacker's own
   * null-origin sandboxed page can't mint one), and per-user responses are bound
   * to the token's SUBJECT — the preflight is CORS POLICY only; the token is the
   * gate, not CORS. That is why it stays an explicit per-endpoint opt-in and not
   * blanket middleware behavior. Do NOT set it on any endpoint that would
   * authorize via an AMBIENT credential (a civitai session cookie) — there
   * `ACAO: null` could let a sandboxed page read a per-user response WITHOUT
   * presenting a token. (No block endpoint reads cookies today; the catalog
   * endpoints additionally return only PUBLIC maturity-clamped data.)
   */
  allowOpaqueOrigin?: boolean;

  /**
   * Methods beyond GET and POST that this route serves, added to the CORS preflight's
   * `Access-Control-Allow-Methods`. Without it a browser refuses a cross-origin PUT,
   * DELETE or PATCH before it is sent. Only the document store (`blocks/storage`) declares any.
   */
  extraCorsMethods?: readonly ('PUT' | 'DELETE' | 'PATCH')[];

  /**
   * Opt-in: write THIS route's refusals in its own envelope instead of the wrapper's
   * `{ error, code? }`. Receives every refusal the wrapper itself emits (after it has decided
   * to refuse — the decision, the status and the order are unchanged) and returns the body.
   * Absent, the body is byte-identical to before. Only the document store declares one. It also
   * receives the request, so the route can label the refusal (the document store counts it).
   */
  formatRefusal?: (refusal: BlockScopeRefusal, req: NextApiRequest) => unknown;
}

/**
 * Every refusal `withBlockScope` emits, by a stable `kind`. `code` is the wire code the
 * default body carries (absent on the two refusals that have never had one).
 */
export type BlockScopeRefusalKind =
  | 'invalid_token'
  | 'instance_revoked'
  | 'permission_state_unavailable'
  | 'consent_revoked'
  | 'app_not_approved'
  | 'approval_unavailable'
  | 'insufficient_scope'
  | 'context_binding'
  | 'delegate_refused';

/** Document-store writes a staff act-as token may also run. */
export const STAFF_ACT_AS_DOC_WRITE_OPS: ReadonlySet<string> = new Set([
  'create',
  'put',
  'putMine',
  'delete',
  'deleteMine',
]);

export function refuseImpersonatedDocOp(
  claims: Pick<BlockTokenClaims, 'impersonatedBy' | 'staffActAs'>,
  op: string | undefined
): BlockScopeRefusal | null {
  if (claims.impersonatedBy === undefined) return null;
  if (op !== undefined && IMPERSONATION_DOC_READ_OPS.has(op)) return null;
  if (claims.staffActAs === true && op !== undefined && STAFF_ACT_AS_DOC_WRITE_OPS.has(op)) {
    return null;
  }
  return {
    kind: 'context_binding',
    status: 403,
    error: 'impersonation_refused',
    code: 'impersonation_refused',
  };
}

/**
 * Admitted on its signed claim, then re-checked at use: pair still allowlisted and brake still on.
 */
async function refuseRevokedStaffActAsDocWrite(
  claims: Pick<BlockTokenClaims, 'impersonatedBy' | 'staffActAs' | 'sub'>,
  op: string | undefined
): Promise<BlockScopeRefusal | null> {
  if (op === undefined || !STAFF_ACT_AS_DOC_WRITE_OPS.has(op)) return null;
  return refuseRevokedStaffActAsWrite(claims);
}

/** A staff act-as write re-checks the pair and the brake at use; unreadable refuses. */
async function refuseRevokedStaffActAsWrite(
  claims: Pick<BlockTokenClaims, 'impersonatedBy' | 'staffActAs' | 'sub'>
): Promise<BlockScopeRefusal | null> {
  if (claims.impersonatedBy === undefined || claims.staffActAs !== true) return null;
  const { isStaffActAsStillAllowed } = await import(
    '~/server/services/blocks/staff-act-as.service'
  );
  const userId = parseSubjectUserId(claims.sub);
  if (userId !== null && (await isStaffActAsStillAllowed(claims.impersonatedBy, userId)) === true)
    return null;
  return {
    kind: 'context_binding',
    status: 403,
    error: 'impersonation_refused',
    code: 'impersonation_refused',
  };
}

export type BlockScopeRefusal = {
  kind: BlockScopeRefusalKind;
  status: number;
  error: string;
  code?: string;
};

/** Send a wrapper refusal: the route's own envelope when it declared one, else the default. */
function sendRefusal(
  req: NextApiRequest,
  res: NextApiResponse,
  opts: WithBlockScopeOpts,
  refusal: BlockScopeRefusal
) {
  const body = opts.formatRefusal
    ? opts.formatRefusal(refusal, req)
    : refusal.code === undefined
    ? { error: refusal.error }
    : { error: refusal.error, code: refusal.code };
  res.status(refusal.status).json(body);
}

/** The preflight's allowed methods for a route. */
function corsAllowMethods(opts: WithBlockScopeOpts): string {
  return ['GET', 'POST', ...(opts.extraCorsMethods ?? []), 'OPTIONS'].join(', ');
}

// L7 (audit-10): issuer/audience imported from block-token.service so a
// typo in one file can't desynchronize sign-vs-verify.

/**
 * Normalize an origin for matching: lowercase scheme + host, drop any path
 * component, drop trailing slashes. Avoids surprises from
 * `https://Example.com/` in env vs. browser `https://example.com`.
 */
function normalizeOrigin(raw: string): string | null {
  try {
    const u = new URL(raw);
    return `${u.protocol}//${u.host}`.toLowerCase();
  } catch {
    return null;
  }
}

// W11 quick win (2026-05-30): the allowlist is the UNION of
//   (a) BLOCK_ALLOWED_ORIGINS env CSV (transition-shim — apps that pre-date
//       OauthClient.allowedOrigins population can still be listed here).
//   (b) every approved OauthClient row's allowedOrigins[] column — written
//       by the W1 publish-request approve handler when a new app is born.
//
// In-memory cache with a 60s TTL handles the bulk of traffic without a
// per-request DB hit; the refresh-on-miss path takes the hit at most once
// per minute per pod. No Redis layer because (a) the set is small (one
// entry per app), (b) the cost of going stale for 60s is bounded (a fresh
// app waits a minute before its iframe can postMessage, and the env-CSV
// can be used to skip the wait when needed).
type OriginCacheEntry = { origins: Set<string>; expiresAt: number };
const ORIGIN_CACHE_TTL_MS = 60_000;
let _allowedOriginsCache: OriginCacheEntry | null = null;
let _allowedOriginsInflight: Promise<Set<string>> | null = null;

function envOrigins(): string[] {
  const raw = env.BLOCK_ALLOWED_ORIGINS ?? '';
  const out: string[] = [];
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const norm = normalizeOrigin(trimmed);
    if (norm) out.push(norm);
  }
  return out;
}

async function loadAllowedOrigins(): Promise<Set<string>> {
  const next = new Set<string>(envOrigins());
  try {
    // Dynamic import so this module's load-time side effects don't drag
    // the full Prisma client in. Middleware code paths that never reach
    // a CORS preflight check (test harnesses, tooling) shouldn't need
    // a configured DB to import this file.
    const { dbRead } = await import('~/server/db/client');
    const rows = (await dbRead.oauthClient.findMany({
      // The isEmpty=false filter skips test clients that exist with no
      // allowedOrigins populated yet. Postgres-specific but Prisma
      // exposes it via the standard array filter shape.
      where: { allowedOrigins: { isEmpty: false } },
      select: { allowedOrigins: true },
    })) as Array<{ allowedOrigins: string[] }>;
    for (const row of rows) {
      for (const o of row.allowedOrigins ?? []) {
        const norm = normalizeOrigin(o);
        if (norm) next.add(norm);
      }
    }
  } catch (err) {
    // DB unreachable shouldn't lock all blocks out — fall back to the env
    // CSV alone. Log once per stale cache window so ops can see it.
    // eslint-disable-next-line no-console
    console.warn(
      `[block-scope] OauthClient origin lookup failed; falling back to env-only set: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }
  return next;
}

async function getAllowedOriginsAsync(): Promise<Set<string>> {
  const now = Date.now();
  const cached = _allowedOriginsCache;
  if (cached && cached.expiresAt > now) return cached.origins;
  // Single-flight: if a refresh is already in progress, await it rather
  // than launching N parallel DB queries on a cold start under load.
  if (_allowedOriginsInflight) return _allowedOriginsInflight;
  _allowedOriginsInflight = loadAllowedOrigins()
    .then((set) => {
      _allowedOriginsCache = { origins: set, expiresAt: Date.now() + ORIGIN_CACHE_TTL_MS };
      return set;
    })
    .finally(() => {
      _allowedOriginsInflight = null;
    });
  return _allowedOriginsInflight;
}

/**
 * Test-only: clear the in-memory cache so a unit test can swap the
 * underlying OauthClient mock without waiting 60s. Not exported via the
 * public surface (block-scope.middleware module export); reach via
 * `(_internalsForTests as any).resetOriginCache()` if you need it.
 */
export const _internalsForTests = {
  resetOriginCache(): void {
    _allowedOriginsCache = null;
    _allowedOriginsInflight = null;
  },
};

// Preview origins. An app running in a dev tunnel (`dev-<hex>.<APPS_DOMAIN>`) or an App Assistant
// direct preview (a session host under APP_ASSISTANT_PREVIEW_DOMAIN) has its own origin, minted
// per session, which is never in the allowlist above. Such an origin is allowed while the session
// it names is live, by an exact lookup of the platform's own session record
// (`isActiveSessionHost`), never by a domain suffix. As for every other allowed origin, CORS only
// lets the frame READ the answer: the request still needs a bearer token the middleware verifies,
// and no credentials header is sent.

async function sessionOriginAllowed(norm: string): Promise<boolean> {
  let host: string;
  try {
    const u = new URL(norm);
    // A session is only ever served over https on its bare host (no port).
    if (u.protocol !== 'https:' || u.port) return false;
    host = u.hostname;
  } catch {
    return false;
  }
  // `isActiveSessionHost` checks the host's shape before any read, so an arbitrary origin (these
  // routes also serve browser integrations) costs no Redis call.
  try {
    const { isActiveSessionHost } = await import('~/server/services/blocks/dev-tunnel.service');
    return await isActiveSessionHost(host);
  } catch {
    return false;
  }
}

async function originAllowed(origin: string | undefined): Promise<boolean> {
  if (!origin) return false;
  const norm = normalizeOrigin(origin);
  if (!norm) return false;
  const set = await getAllowedOriginsAsync();
  if (set.has(norm)) return true;
  return sessionOriginAllowed(norm);
}

/**
 * An origin as a log line may carry it: a direct-preview session host is that session's
 * credential, so it is logged only as `previewHostHash`; any other origin as it is.
 */
function loggableOrigin(origin: string): string {
  const norm = normalizeOrigin(origin);
  if (!norm) return origin;
  const host = new URL(norm).hostname;
  return sessionHostKind(host, sessionHostDomains()) === 'direct'
    ? `<preview session ${previewHostHash(host)}>`
    : origin;
}

// Bounded LRU of origins we've already warned about, so a flood of unique
// unrecognized origins can't grow the set without bound.
const WARNED_ORIGINS_MAX = 128;
const warnedOrigins = new Set<string>();
function rememberWarnedOrigin(origin: string) {
  if (warnedOrigins.has(origin)) return false;
  if (warnedOrigins.size >= WARNED_ORIGINS_MAX) {
    const oldest = warnedOrigins.values().next().value;
    if (oldest) warnedOrigins.delete(oldest);
  }
  warnedOrigins.add(origin);
  return true;
}

// `Retry-After` is not a CORS-safelisted response header; a cross-origin block can't read a
// 429's wait unless it is exposed. `Deprecation` and `Link` likewise, so a block route that
// deprecates itself (RFC 9745) can be read by an SDK.
const BLOCK_CORS_EXPOSE_HEADERS = 'Retry-After, Deprecation, Link';

/**
 * Sets block-CORS headers when the origin is in the allowlist (union of
 * `BLOCK_ALLOWED_ORIGINS` env CSV + every approved OauthClient's
 * `allowedOrigins[]` — W11 dynamic-lookup landed 2026-05-30), or when it is the
 * host of a live dev-tunnel / direct-preview session (`sessionOriginAllowed`).
 *
 * Returns `'handled'` ONLY when we've fully handled the request (block-origin preflight).
 * In every other case — including OPTIONS from origins we don't recognize —
 * returns `'fallthrough'` so the caller falls through to the wrapped handler's own
 * CORS path. This preserves the pre-PR behavior of routes like
 * /api/v1/models/[id] (which set ACAO: * in PublicEndpoint) for browser
 * integrations doing CORS preflight from origins outside our allowlist.
 */
async function setBlockCors(
  req: NextApiRequest,
  res: NextApiResponse,
  opts: WithBlockScopeOpts
): Promise<'handled' | 'fallthrough'> {
  const origin = req.headers.origin;
  const isAllowed = await originAllowed(origin);

  if (isAllowed && origin) {
    // Echo the literal origin header back (browsers compare the value, not
    // our normalized form). The match has already validated it's in our list.
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    // Allow-Credentials is intentionally omitted: block iframes don't carry
    // civitai session cookies (cross-origin), and emitting "false" is a no-op
    // per the CORS spec. Setting "true" would require Allow-Origin to never
    // be "*", and we want that flexibility on the wrapped handler's path.
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.setHeader('Access-Control-Allow-Methods', corsAllowMethods(opts));
    res.setHeader('Access-Control-Expose-Headers', BLOCK_CORS_EXPOSE_HEADERS);
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return 'handled';
    }
    return 'fallthrough';
  }

  // Opaque-origin (`Origin: null`) opt-in — opted-in block endpoints only (see
  // WithBlockScopeOpts.allowOpaqueOrigin). Unverified blocks run sandboxed
  // without `allow-same-origin` (unless the viewer's `appBlocksSameOriginFrames`
  // flag is on) → opaque origin → `Origin: null`, which can
  // never be in the allowlist above. We echo `ACAO: null` ONLY when the
  // endpoint opted in. Allow-Credentials stays omitted (no cookies ride a
  // null-origin request anyway), and the real GET still requires a valid block
  // JWT — the preflight is policy only, the token is the gate.
  if (opts.allowOpaqueOrigin && origin === 'null') {
    res.setHeader('Access-Control-Allow-Origin', 'null');
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.setHeader('Access-Control-Allow-Methods', corsAllowMethods(opts));
    res.setHeader('Access-Control-Expose-Headers', BLOCK_CORS_EXPOSE_HEADERS);
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return 'handled';
    }
    return 'fallthrough';
  }

  if (origin && req.headers.authorization?.toLowerCase().startsWith('bearer ')) {
    // A block-bearing call from an origin we don't recognize is almost
    // always a missing OauthClient.allowedOrigins entry for the app (or a
    // 60s-stale cache window right after approve, see ORIGIN_CACHE_TTL_MS).
    // Browsers won't surface the failed preflight; log once per unique
    // origin so ops can see it.
    if (rememberWarnedOrigin(origin)) {
      // eslint-disable-next-line no-console
      console.warn(
        `[block-scope] rejected CORS preflight from origin "${loggableOrigin(
          origin
        )}" — not in OauthClient.allowedOrigins and not a live preview session (cache may be stale up to 60s)`
      );
    }
  }

  return 'fallthrough';
}

function isBlockJwt(token: string): boolean {
  // Strict check: 3 non-empty base64url segments, and the decoded header
  // carries alg=RS256 + typ=JWT. Stops the middleware from trying to verify
  // an opaque API key that happens to contain two dots.
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some((p) => p.length === 0)) return false;
  try {
    // base64url decode without depending on Buffer typings
    const headerJson = Buffer.from(parts[0], 'base64url').toString('utf8');
    const header = JSON.parse(headerJson) as { alg?: string; typ?: string };
    // L-VERIFY: require typ=JWT exactly. The signer (BlockTokenService.sign)
    // has set `typ:'JWT'` since the first App Blocks commit, so accepting
    // `typ:undefined` was an unnecessary fail-open that let a header omit the
    // type discriminator. A token without it is not one we mint.
    return header.alg === 'RS256' && header.typ === 'JWT';
  } catch {
    return false;
  }
}

// Per-token-type belt-and-suspenders age caps (replaces the old global
// `maxTokenAge: '15m'` on jwtVerify). `exp` (the real lifetime, enforced by
// jwtVerify) is the primary control; THIS is the redundant defence that catches
// a signer bug emitting a too-long `exp` — applied PER TYPE so a 4h dev token is
// allowed while every other token type stays capped at 15min. The 30s slack
// matches the prior `clockTolerance: '30s'`.
const MAX_TOKEN_AGE_DEFAULT_SECONDS = 15 * 60; // 15min — production/all non-dev tokens
// 4h — dev:live tokens (dev:true claim). Imported from the SIGNER
// (block-token.service.ts DEV_TOKEN_LIFETIME_SECONDS) so the verify cap can
// never silently desync from the lifetime the signer actually stamps.
const MAX_TOKEN_AGE_DEV_SECONDS = DEV_TOKEN_LIFETIME_SECONDS;
const MAX_TOKEN_AGE_RUNNER_SECONDS = RUNNER_TOKEN_LIFETIME_SECONDS;
const MAX_TOKEN_AGE_DELEGATE_SECONDS = DELEGATE_TOKEN_LIFETIME_SECONDS;
const MAX_TOKEN_AGE_CLOCK_TOLERANCE_SECONDS = 30;

export interface VerifyBlockTokenOptions {
  /** Accept a `mintOrigin: 'runner'` token. Only `submitWorkflow` passes it. */
  admitRunner?: boolean;
  /** Accept a `mintOrigin: 'delegate'` token. Only the seams an agent's app driver needs pass it. */
  admitDelegate?: boolean;
}

export async function verifyBlockToken(
  token: string,
  options: VerifyBlockTokenOptions = {}
): Promise<BlockTokenClaims | null> {
  // L-VERIFY: require a kid and verify against exactly that one key. The
  // signer (BlockTokenService.sign) has stamped a `kid` (sha256 of the key
  // modulus) on every block token since the first App Blocks commit
  // (5bf6f05b6) — there was never a kid-less issuance era on this branch, and
  // tokens live only 15m + are re-minted each render — so a missing/unknown
  // kid is not a token we issued. The prior "no kid → try every configured
  // key" fall-open let an attacker probe all keys with one forged header;
  // pinning to the kid'd key removes that and is still rotation-safe (a new
  // key is loaded into the by-kid map before tokens signed with it appear,
  // and the old key stays in the map until its tokens expire).
  let keys: Iterable<unknown>;
  try {
    const header = decodeProtectedHeader(token);
    const kid = typeof header.kid === 'string' ? header.kid : null;
    if (!kid) return null;
    const byKid = getBlockTokenVerificationKeysByKid();
    const selected = byKid.get(kid);
    // Unknown kid → fail closed rather than fanning out to every key.
    if (!selected) return null;
    keys = [selected];
  } catch {
    return null;
  }
  const keyArr = Array.from(keys as Iterable<Parameters<typeof jwtVerify>[1]>);
  if (keyArr.length === 0) return null;

  for (const key of keyArr) {
    try {
      const { payload } = await jwtVerify(token, key, {
        issuer: BLOCK_TOKEN_ISSUER,
        audience: BLOCK_TOKEN_AUDIENCE,
        algorithms: ['RS256'],
        // M-3: 30s skew tolerance. jose defaults to 0, which produces
        // sporadic 401s right at issuance time when verifier and signer
        // clocks drift even slightly (~1s is common in containerized envs).
        clockTolerance: '30s',
        // B6 (per-type, replaces the old global maxTokenAge: '15m'): the
        // belt-and-suspenders age cap is enforced BELOW, after the claims are
        // verified, so it can differ by token type (4h for dev:live tokens,
        // 15min for everything else). jwtVerify STILL enforces `exp` here — the
        // real lifetime — so removing maxTokenAge does NOT remove lifetime
        // enforcement; it only lifts the single global age ceiling that would
        // otherwise reject a legitimate 4h dev token. See MAX_TOKEN_AGE_* below.
      });
      const claims = payload as unknown as BlockTokenClaims;
      // B6: strict scalar-type assertions on every claim we trust. jose's
      // jwtVerify already checks iss/aud/alg/exp, but if a signer ever
      // emits a non-string jti / scalar exp as array, downstream code
      // (revocation, audit indexing) would silently mis-handle it.
      if (
        typeof claims.sub !== 'string' ||
        typeof claims.blockId !== 'string' ||
        typeof claims.appId !== 'string' ||
        typeof claims.appBlockId !== 'string' ||
        typeof claims.blockInstanceId !== 'string' ||
        !Array.isArray(claims.scopes) ||
        typeof claims.iat !== 'number' ||
        typeof claims.exp !== 'number' ||
        typeof claims.jti !== 'string' ||
        // aud is the canonical multi-value claim — jose normalizes it. We
        // reject array forms outright; the issuer always emits a single string.
        typeof claims.aud !== 'string'
      ) {
        return null;
      }
      // Audit-9 #1: validate sub shape here so a forged token with
      // sub: "user:abc" is rejected at verify-time. Otherwise the seam is
      // a future handler that does claims.sub.startsWith('user:') and
      // parseInts without going through parseSubjectUserId.
      if (!isValidSubject(claims.sub)) return null;
      // Maturity claim shape guard. The claim is optional (absent on legacy
      // tokens), but if present it MUST be a non-negative integer — a token
      // carrying a non-numeric / NaN / Infinity / negative maxBrowsingLevel is rejected
      // outright so the generation clamp never coerces a junk ceiling into an
      // unintended (wider) maturity. (Consumers ALSO fail closed on absence;
      // this is the upstream belt that keeps a malformed claim from ever
      // reaching them.) Same for the advisory `domain` string.
      if (claims.maxBrowsingLevel !== undefined && !isBrowsingLevelClaim(claims.maxBrowsingLevel)) {
        return null;
      }
      if (
        claims.viewerBrowsingLevel !== undefined &&
        !isBrowsingLevelClaim(claims.viewerBrowsingLevel)
      ) {
        return null;
      }
      if (claims.domain !== undefined && typeof claims.domain !== 'string') {
        return null;
      }
      if (
        claims.runningVersionSha !== undefined &&
        claims.runningVersionSha !== null &&
        typeof claims.runningVersionSha !== 'string'
      ) {
        return null;
      }
      if (claims.mountId !== undefined && !isBlockMountId(claims.mountId)) {
        return null;
      }
      // DEV-marker shape guard. The claim is optional (absent on every
      // non-dev token), but if PRESENT it MUST be a boolean — a forged/garbage
      // `dev` (string, number, object) is rejected outright so the max-age cap
      // below can trust it. A signature-valid `dev:true` is only producible by
      // our own signer (jwtVerify already checked the RS256 signature against
      // our keys above), so the flag is trustworthy at this point.
      if (claims.dev !== undefined && typeof claims.dev !== 'boolean') {
        return null;
      }
      // RUN-FOR-REAL marker shape guard. Optional (absent on every non-review
      // token); if PRESENT it MUST be a boolean — a forged/garbage value is
      // rejected outright so the runtime aggregate-cap selector can trust it. A
      // signature-valid `reviewRunForReal:true` is only producible by our own
      // signer (the RS256 signature was already verified above).
      if (claims.reviewRunForReal !== undefined && typeof claims.reviewRunForReal !== 'boolean') {
        return null;
      }
      // PRIVATE-RUN marker shape guard. Optional (absent on every ordinary token);
      // if PRESENT it MUST be a boolean — a forged/garbage value is rejected
      // outright so the two money arms can trust it. A signature-valid
      // `privateRun:true` is only producible by our own signer (the RS256
      // signature was already verified above).
      if (claims.privateRun !== undefined && typeof claims.privateRun !== 'boolean') {
        return null;
      }
      // 🔴 THE `privateRun` + `dev` PAIR IS REFUSED HERE TOO, NOT ONLY AT THE SIGNER.
      // The signer throws on the combination, but that is a PRODUCE-time guard for a
      // CONSUME-time hazard: `reserveBlockBuzzSpendForClaims` takes an early return on
      // `claims.dev === true` and skips the platform reservation, and a `dev` token
      // lives 4h — so a token minted before a signer regression, or by any future
      // second signer, would spend that whole window uncapped per app with nothing
      // between mint and spend to stop it.
      //
      // This is the same treatment the age cap below already gets, for the same stated
      // reason: it re-checks a property the signer is supposed to guarantee "so a
      // signer bug emitting a too-long `exp` is still caught". Refusing the token
      // outright (rather than dropping one claim) keeps the failure fail-CLOSED and
      // indistinguishable from any other invalid token, so it leaks no oracle.
      if (claims.privateRun === true && claims.dev === true) {
        return null;
      }
      // PRIVATE-RUN AUDIENCE shape guard, in TWO parts — and the CLOSED-SET test is
      // the one that matters. (This said "three parts" and listed two; the count was
      // wrong, not the guard.)
      //
      // 🔴 `typeof === 'string'` WOULD NOT BE ENOUGH, AND THE FAILURE DIRECTION IS WHY.
      // Two consumers branch on this value: the approval verdict requires a RECOGNISED
      // audience to grant its status exemption, and the runtime belt refuses spend when
      // the audience `=== 'editor'`. An unrecognised string ("Editor", "admin", "") is
      // not `'editor'`, so it would sail past the read-only belt and be treated with
      // owner/moderator power. Validating against the closed set at the verifier means
      // every downstream `=== 'editor'` test is a test over three known values.
      if (claims.privateRunAudience !== undefined) {
        // (a) Never present without the marker. The signer refuses to produce this
        //     shape; re-checked here because the signer is a produce-time guard for a
        //     consume-time hazard, exactly as the `dev` pair above is.
        if (claims.privateRun !== true) return null;
        // (b) Must be a member of the closed set.
        if (!isPrivateRunAudience(claims.privateRunAudience)) return null;
      }
      if (!impersonationClaimsValid(claims)) return null;
      if (
        claims.mintOrigin === undefined &&
        (claims.runId !== undefined ||
          claims.authorizationId !== undefined ||
          claims.runKey !== undefined)
      ) {
        return null;
      }
      if (claims.mintOrigin !== 'delegate' && claims.delegateClientId !== undefined) return null;
      if (claims.mintOrigin === 'delegate') {
        if (options.admitDelegate !== true) return null;
        if (claims.sub === ANON_SUBJECT) return null;
        if (typeof claims.delegateClientId !== 'string' || claims.delegateClientId === '')
          return null;
        if (
          claims.runId !== undefined ||
          claims.authorizationId !== undefined ||
          claims.runKey !== undefined ||
          claims.dev !== undefined ||
          claims.reviewRunForReal !== undefined ||
          claims.privateRun !== undefined
        ) {
          return null;
        }
      } else if (claims.mintOrigin !== undefined) {
        // Runner tokens carry none of the dev/review/private-run/anonymous markers.
        if (claims.mintOrigin !== 'runner') return null;
        if (options.admitRunner !== true) return null;
        if (claims.sub === ANON_SUBJECT) return null;
        if (typeof claims.runId !== 'string' || claims.runId === '') return null;
        if (typeof claims.authorizationId !== 'string' || claims.authorizationId === '')
          return null;
        if (typeof claims.runKey !== 'string' || claims.runKey === '') return null;
        if (
          claims.dev !== undefined ||
          claims.reviewRunForReal !== undefined ||
          claims.privateRun !== undefined
        ) {
          return null;
        }
      }
      // Per-token-type max-age belt (replaces the global maxTokenAge). `exp`
      // already enforced the real lifetime in jwtVerify; this re-checks the age
      // against the type-specific cap so a signer bug emitting a too-long `exp`
      // is still caught. FAIL-SAFE TO THE SHORTER CAP: only an explicit
      // `dev === true` (validated boolean above) gets the 4h cap and only
      // `mintOrigin === 'runner'` the runner cap; absent / false / anything-else
      // → the 15min cap.
      const nowSeconds = Math.floor(Date.now() / 1000);
      const ageSeconds = nowSeconds - claims.iat;
      const ageCapSeconds =
        claims.dev === true
          ? MAX_TOKEN_AGE_DEV_SECONDS
          : claims.mintOrigin === 'runner'
          ? MAX_TOKEN_AGE_RUNNER_SECONDS
          : claims.mintOrigin === 'delegate'
          ? MAX_TOKEN_AGE_DELEGATE_SECONDS
          : MAX_TOKEN_AGE_DEFAULT_SECONDS;
      if (ageSeconds > ageCapSeconds + MAX_TOKEN_AGE_CLOCK_TOLERANCE_SECONDS) {
        return null;
      }
      if (
        claims.impersonatedBy !== undefined &&
        (await isImpersonationCut({
          moderatorId: claims.impersonatedBy,
          userId: parseSubjectUserId(claims.sub) as number,
          iat: claims.iat,
        }))
      ) {
        return null;
      }
      return claims;
    } catch {
      // try the next key
    }
  }
  return null;
}

// ⚠️ `USER_SUB_RE` and `isValidSubject` MOVED to `~/server/services/block-token-subject`
// — a zero-import leaf shared with the MINT (`block-token.service`), the revocation
// writer and the approval guard, so the format has one spelling instead of one per
// consumer. Re-exported here because this module is where every existing caller imports
// it from. The regex's own rationale travels with it: capping the digit length keeps
// `user:<unbounded digits>` from sliding past Number.MAX_SAFE_INTEGER and producing a
// silent mis-match against ctx.modelId.
export { isValidSubject };

/**
 * Extracts the userId from a verified `sub` claim. Use AFTER isValidSubject.
 * Returns null for `anon`; returns the integer userId for `user:<n>`.
 * Throws ForbiddenError for malformed input — callers that already validated
 * via isValidSubject won't see throws in practice.
 */
export function parseSubjectUserId(sub: string): number | null {
  if (sub === ANON_SUBJECT) return null;
  if (!USER_SUB_RE.test(sub)) {
    throw forbidden('malformed sub claim');
  }
  return Number.parseInt(sub.slice('user:'.length), 10);
}

class ForbiddenError extends Error {
  readonly status = 403 as const;
}
function forbidden(message: string) {
  return new ForbiddenError(message);
}

/**
 * Reads a query string parameter, rejecting array forms outright. For
 * context-binding we never want to accept `?id=12345&id=99999` — the
 * binding check could pass on the first value while the wrapped handler
 * processes a different one. Throws ForbiddenError on array form.
 */
function readBoundQueryString(req: NextApiRequest, name: string): string | undefined {
  const v = req.query[name];
  if (Array.isArray(v)) throw forbidden(`multiple values for query param ${name} not allowed`);
  return v;
}

/**
 * Enforces context binding for THE SCOPE THE ROUTE REQUIRES. Each scope can
 * require additional request-shape checks beyond having-the-scope:
 *   - models:read:self   → query.id ≡ claims.ctx.modelId (integer match)
 *   - buzz:read:self     → claims.sub != 'anon'
 *   - social:tip:self    → claims.sub != 'anon'
 *   - user:read:self     → claims.sub != 'anon'
 *   - ai:write:budgeted  → claims.buzzBudget > 0
 *   - posts:write:self   → claims.sub != 'anon'
 *   - social:react:self  → claims.sub != 'anon'
 *
 * 🔴 THE BINDING SWITCH IS SCOPED TO `requiredScope`, NOT TO EVERY SCOPE ON THE
 * TOKEN (#5063), and that is deliberate. A binding answers "is THIS request
 * shaped correctly for the capability it is exercising" — it is a statement
 * about a route, not about a token. Running every scope's binding on every
 * request made two cases on this very switch contradict each other: the
 * `apps:storage:shared:read` case below says anon reads ARE allowed, while the
 * `apps:storage:shared:write` case one below it 403s the same anon token on
 * that same read. Likewise `models:read:self`'s query binding cannot be
 * satisfied by a buzz request that has no model in it, so a manifest declaring
 * it 403'd every non-models block REST route.
 *
 * WHAT DID NOT NARROW, and must not:
 *   - The unknown-scope deny-by-default below still sweeps the WHOLE token. An
 *     unknown scope is never legitimate on any route, so that gate is not
 *     route-specific.
 *   - The caller (`withBlockScope`) still enforces
 *     `claims.scopes.includes(requiredScope)` BEFORE calling this — which is
 *     also what guarantees `requiredScope` reaches the switch already proven
 *     known, so the `default:` arm below only ever sees an under-wired scope.
 *   - The "every known scope has a binding case" property that the `default:`
 *     arm used to police incidentally (by 403ing every request a token carrying
 *     an unwired scope made) is now pinned STATICALLY, and therefore earlier and
 *     louder, by `block-scope.required-scope-binding.test.ts`.
 *   - Each route's own authorization is untouched: `resolveSharedContext`'s
 *     min-trust gate + per-op `READ_OPS` check, the collections
 *     visibility/ownership checks, the tip gates, etc.
 *
 * Throws ForbiddenError on mismatch.
 */
export function enforceContextBinding(
  claims: BlockTokenClaims,
  req: NextApiRequest,
  requiredScope: string
): void {
  if (
    claims.impersonatedBy !== undefined &&
    !impersonatedScopeAllowed(requiredScope, claims.staffActAs === true)
  ) {
    throw forbidden('impersonation_refused');
  }

  // Deny-by-default, TOKEN-WIDE: tokens carrying scopes we don't know about are
  // rejected here. The manifest validator is the registration-time gate;
  // this is the runtime gate. Together they bound the trust surface even
  // if a future scope ships without all its plumbing.
  for (const scope of claims.scopes) {
    if (!isKnownBlockScope(scope)) {
      throw forbidden(`unknown scope: ${scope}`);
    }
  }

  // The bare block + the `scope` alias are deliberate: they hold the switch at
  // its original indentation and keep every `${scope}` in the error messages
  // spelled the same, so the diff shows ONE semantic change — what the switch is
  // fed — rather than a reindent-and-rename of the 140 lines around it.
  {
    // `requiredScope` is guaranteed to be one of `claims.scopes` by the caller's
    // presence check, and every member of `claims.scopes` was just proven known
    // — so reaching `default:` means an under-wired scope, never an unknown one.
    const scope = requiredScope;
    switch (scope) {
      case 'models:read:self': {
        const modelIdStr = readBoundQueryString(req, 'id') ?? readBoundQueryString(req, 'modelId');
        // M10: decimal-only parse. Number('0x3039') === 12345 — an attacker
        // could otherwise pass the binding with ?id=0x3039 against
        // ctx.modelId=12345. Also reject any non-digit form.
        const modelId =
          modelIdStr != null && /^[0-9]+$/.test(modelIdStr) ? Number.parseInt(modelIdStr, 10) : NaN;
        const ctxModelId = Number(claims.ctx?.modelId ?? NaN);
        // isInteger over isFinite: '1.5' would parse to 1.5 (finite) and then
        // fail the equality against an integer ctxModelId, so it would 403
        // either way — but rejecting non-integer up front is clearer.
        if (!Number.isInteger(modelId) || !Number.isInteger(ctxModelId) || modelId !== ctxModelId) {
          throw forbidden('models:read:self bound to different modelId');
        }
        break;
      }
      case 'buzz:read:self':
      case 'social:tip:self':
      case 'goods:read:self':
      case 'goods:purchase:self':
      case 'apps:store:items:write':
      case 'user:read:self': {
        // Every :self scope requires an authenticated subject — there's no
        // anonymous "self" to read/tip. user:read:self joined this set
        // when /api/v1/blocks/me switched off buzz:read:self (audit I3), and
        // the goods pair joined it because an anonymous viewer has no balance
        // to charge and no entitlements to hold. Store items are published under
        // the viewer's name, so there is no anonymous author either.
        if (claims.sub === ANON_SUBJECT) {
          throw forbidden(`${scope} requires authenticated subject`);
        }
        break;
      }
      case 'ai:write:budgeted': {
        if (typeof claims.buzzBudget !== 'number' || claims.buzzBudget <= 0) {
          throw forbidden('ai:write:budgeted requires positive buzzBudget claim');
        }
        break;
      }
      case 'apps:storage:read':
      case 'apps:storage:write': {
        // The W4 KV store is per-(app, instance, user). There is no anonymous
        // "self" storage, so a token carrying a storage scope must have an
        // authenticated subject. The (instance,user) tuple binding itself is
        // enforced in `resolveStorageContext` (apps.router.ts) where the
        // actual KV read/write happens; this case exists so adding these
        // scopes to BLOCK_SCOPE_TO_OAUTH_BIT does NOT silently reintroduce the
        // fail-open the comment below warns about (audit fix 3 / L-M6).
        if (claims.sub === ANON_SUBJECT) {
          throw forbidden(`${scope} requires authenticated subject`);
        }
        break;
      }
      case 'apps:storage': {
        // DOCUMENT STORE, base scope. An anonymous viewer may READ shared collections
        // (they are public within the app), so the binding cannot demand a subject. Every
        // other operation under this scope — private collections, marks, counters — is
        // refused for an anonymous viewer by the storage route itself, per op, which is
        // where the operation is known. No request-shape binding; presence is the check.
        break;
      }
      case 'apps:storage:import': {
        // An import acts AS the viewer in another app, under a grant that viewer gave, so an
        // anonymous subject can never hold it. The storage route checks the grant per source.
        if (claims.sub === ANON_SUBJECT) {
          throw forbidden(`${scope} requires authenticated subject`);
        }
        break;
      }
      case 'apps:storage:publish': {
        // Authoring a document in a shared collection is ALWAYS attributed to a user, so
        // an anonymous subject can never hold it (mirrors apps:storage:shared:write).
        if (claims.sub === ANON_SUBJECT) {
          throw forbidden(`${scope} requires authenticated subject`);
        }
        break;
      }
      case 'apps:storage:shared:read': {
        // SHARED (app-global) READS are allowed for anon — the shared list +
        // counts are public within the app (the real per-op authorization + the
        // min-trust gate live in `resolveSharedContext`, apps-shared.router). No
        // extra request-shape binding here; presence of the scope is the check.
        break;
      }
      case 'apps:storage:shared:write': {
        // SHARED WRITES (append / vote / withdraw / report) are NEVER anonymous —
        // they are attributed to the subject and pass the min-trust gate. Reject an
        // anon subject here so wiring this scope can't silently fail open (mirrors
        // the apps:storage:write case). The trust gate itself is enforced in
        // `resolveSharedContext`.
        if (claims.sub === ANON_SUBJECT) {
          throw forbidden(`${scope} requires authenticated subject`);
        }
        break;
      }
      case 'collections:read:self':
      case 'collections:read:private':
      case 'collections:write:self': {
        // All three collections scopes are :self — there is no anonymous "self"
        // whose own/private collections to read or whose account to
        // follow-on-behalf-of. Require an authenticated subject here (mirrors the
        // social:tip:self / apps:storage:* :self cases). The per-op authority lives
        // in the block collections endpoints: reads enforce collection
        // visibility/ownership (a private collection is 404 without ownership AND
        // the read:private scope) + the maturity clamp; the follow write is
        // self-bound to this subject. No request-shape binding is added here —
        // presence of the scope + a non-anon subject is the middleware check.
        if (claims.sub === ANON_SUBJECT) {
          throw forbidden(`${scope} requires authenticated subject`);
        }
        break;
      }
      case 'posts:write:self': {
        // A Post belongs to a USER — there is no anonymous profile to post to, so
        // an anon subject can never satisfy this scope. Presence of the scope +
        // a non-anon subject is the middleware check; the real authority is
        // `blocks.createPostFromApp` (approval + revocation + a signed-in session
        // that is the token subject + write-trust + per-source
        // ownership/provenance). The consent confirm lives in host chrome and is
        // not something this server can observe.
        //
        // 🔴 THIS CASE IS NOT OPTIONAL. The `default:` arm below throws, so a
        // known scope with no case here 403s EVERY request to the route that
        // declares it as `requiredScope` — the route is simply dead. It must
        // land in the same commit as the BLOCK_SCOPE_TO_OAUTH_BIT entry, and
        // `block-scope.required-scope-binding.test.ts` fails statically if it
        // does not. (Before #5063 the damage was WIDER, not narrower: the switch
        // ran for every scope on the token, so an unwired scope 403'd a models
        // read and a catalog read too. That blast radius is gone; the
        // requirement to wire the case is not.)
        if (claims.sub === ANON_SUBJECT) {
          throw forbidden(`${scope} requires authenticated subject`);
        }
        break;
      }
      case 'social:react:self': {
        // A reaction belongs to a USER — there is no anonymous reactor. No REST route declares
        // this scope today (the write is the session-authed `blocks.setReactionFromApp`), so
        // this case exists for the `default:` arm's sake: a route that ever does must find a
        // binding here rather than 403 every request.
        if (claims.sub === ANON_SUBJECT) {
          throw forbidden(`${scope} requires authenticated subject`);
        }
        break;
      }
      default:
        // Fail closed (L-M6). Reaching here means the ROUTE'S `requiredScope`
        // passed the `isKnownBlockScope` gate above (it's in
        // BLOCK_SCOPE_TO_OAUTH_BIT) but has no explicit binding case in this
        // switch — i.e. someone added a scope to the constant, declared it on a
        // route, and never wired its runtime binding. Rather than accept it with
        // no contextual binding (the prior implicit fall-through), reject it.
        // Every scope currently in BLOCK_SCOPE_TO_OAUTH_BIT has a case above —
        // asserted statically in `block-scope.required-scope-binding.test.ts`,
        // which is the gate that now catches an under-wired scope at CI time
        // instead of leaving it to 403 in production.
        throw forbidden(`scope has no runtime binding: ${scope}`);
    }
  }
}

// Same instance id the page host mints under, so storage, rate-limit buckets and the
// publisher-ban revocation sweep (`page_` prefix) line up whichever credential the block holds.
const HUB_INSTANCE_PREFIX = 'page_';
/**
 * Block claims for a hub-issued OAuth access token whose OauthClient owns an AppBlock.
 * Null for anything else — a personal API key is never elevated. Scopes are what the
 * JWT mint would sign for this viewer: manifest ∩ approved ∩ (granted ∪ consent-exempt).
 * With several blocks on one client the oldest approved one is chosen.
 */
/**
 * A hub token from an author's own dev tunnel: either the borrowed dev client of a
 * never-submitted app, or the real client of an owned app that is not approved.
 * The consent the mint wrote is what bounds the scopes.
 */
async function resolveDevTunnelHubClaims(args: {
  userId: number;
  clientId: string;
  apiKeyId: number;
  credential: BearerCredential & { apiKeyId: number };
}): Promise<BlockTokenClaims | null> {
  const { userId, clientId, apiKeyId, credential } = args;
  const [{ parseDevTunnelClientId, scopesCoveredByConsent }, { getActiveDevTunnel }, { dbRead }] =
    await Promise.all([
      import('~/server/services/blocks/dev-tunnel-oauth.service'),
      import('~/server/services/blocks/dev-tunnel.service'),
      import('~/server/db/client'),
    ]);

  const dev = parseDevTunnelClientId(clientId);
  if (dev && dev.userId !== userId) return null;
  const owned = dev
    ? null
    : await dbRead.appBlock.findFirst({
        where: { appId: clientId, app: { userId } },
        select: { id: true, blockId: true, manifest: true, approvedScopes: true },
      });
  if (!dev && !owned) return null;

  const blockId = dev ? dev.slug : owned!.blockId;
  const appBlockId = dev ? `${EPHEMERAL_APP_ID_PREFIX}${dev.slug}` : owned!.id;
  const tunnel = await getActiveDevTunnel(userId, blockId);
  if (!tunnel) return null;
  const consent = await dbRead.oauthConsent.findUnique({
    where: { userId_clientId: { userId, clientId } },
    select: { scope: true },
  });
  if (!consent) return null;

  const {
    clampTunnelDeclaredScopes,
    parseBuzzBudgetPerGen,
    parseManifestBuzzBudget,
    resolveDevBuzzBudget,
    FORCED_SFW_CEILING,
    forcedSfwViewerLevel,
  } = await import('~/server/services/blocks/dev-scoped-mint.service');
  const source = dev
    ? tunnel.grantedScopes ?? []
    : clampTunnelDeclaredScopes(owned!.approvedScopes ?? []);
  const { narrowBlockScopesToCredential } = await import('~/server/auth/bearer-scope-tighten');
  const scopes = await narrowBlockScopesToCredential(
    'dev-tunnel-hub-token',
    credential,
    scopesCoveredByConsent(source, consent.scope)
  );
  // The budget from the same source as the scopes: the owned app's manifest, else what the
  // dev-tunnel session declared (the local manifest's `page.buzzBudgetPerGen`).
  const manifestBudget = owned
    ? parseManifestBuzzBudget((owned.manifest as { page?: unknown } | null)?.page)
    : parseBuzzBudgetPerGen(tunnel.declaredBuzzBudget);
  const buzzBudget = resolveDevBuzzBudget(scopes, undefined, manifestBudget);

  const iat = Math.floor(Date.now() / 1000);
  return {
    iss: BLOCK_TOKEN_ISSUER,
    aud: BLOCK_TOKEN_AUDIENCE,
    sub: subjectForUserId(userId),
    iat,
    exp: iat + MAX_TOKEN_AGE_DEFAULT_SECONDS,
    jti: `${HUB_TOKEN_JTI_PREFIX}${apiKeyId}`,
    blockId,
    appId: clientId,
    appBlockId,
    blockInstanceId: `${HUB_INSTANCE_PREFIX}${appBlockId}`,
    ctx: { entityType: 'none' },
    scopes,
    dev: true,
    ...(buzzBudget !== undefined ? { buzzBudget } : {}),
    maxBrowsingLevel: FORCED_SFW_CEILING,
    viewerBrowsingLevel: await forcedSfwViewerLevel(userId),
  };
}

const EPHEMERAL_APP_ID_PREFIX = 'ephemeral-';

/** A hub OAuth token of a suspended app block's own client. */
const HUB_TOKEN_REFUSED = 'refused' as const;

async function resolveHubTokenClaims(
  bearer: string,
  req: NextApiRequest
): Promise<BlockTokenClaims | typeof HUB_TOKEN_REFUSED | null> {
  const { authenticateRequestBearer } = await import('~/server/auth/api-key-auth-throttle');
  const session = await authenticateRequestBearer(req, bearer);
  const { recordPersonalApiKeyAuthentication } = await import(
    '~/server/auth/api-key-client-signals'
  );
  recordPersonalApiKeyAuthentication(req, session, { token: bearer, transport: 'header' });
  if (!session || session.subject.type !== 'oauth') return null;
  const userId = session.user?.id;
  if (typeof userId !== 'number') return null;
  const clientId = session.subject.id;

  const { dbRead } = await import('~/server/db/client');
  const block = (await dbRead.appBlock.findFirst({
    where: { appId: clientId, status: 'approved' },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { id: true, blockId: true, manifest: true, approvedScopes: true },
  })) as {
    id: string;
    blockId: string;
    manifest: unknown;
    approvedScopes: string[];
  } | null;
  if (!block) {
    const devClaims = await resolveDevTunnelHubClaims({
      userId,
      clientId,
      apiKeyId: session.apiKeyId,
      credential: session,
    });
    if (devClaims) return devClaims;
    // A suspended app's token is refused here rather than handed on as an ordinary OAuth session.
    const suspended = await dbRead.appBlock.findFirst({
      where: { appId: clientId, status: 'suspended' },
      select: { id: true },
    });
    return suspended ? HUB_TOKEN_REFUSED : null;
  }

  const { getGrantedScopes, partitionByConsent } = await import(
    '~/server/services/blocks/scope-grant.service'
  );
  const granted = await getGrantedScopes({ userId, appBlockId: block.id });
  const manifest = (block.manifest ?? {}) as {
    scopes?: unknown;
    page?: { buzzBudgetPerGen?: unknown };
  };
  // `apps:storage:import` is carried exactly when the viewer's scope ledger grants it, like every
  // consent-gated scope. That is not the import's grant: the storage route still reads the
  // per-source grant on every import call and refuses without one (`resolveImportAccess`). The
  // per-source grant ledger is never read or pruned here; there is no prompt to withhold it for.
  const declared = effectiveBlockScopes(manifest, block.approvedScopes).filter(isKnownBlockScope);
  // The token's own bits were fixed when it was minted from the viewer's consent; a grant made
  // since reaches it when the host re-mints (`onConsentGranted`).
  const { narrowBlockScopesToCredential } = await import('~/server/auth/bearer-scope-tighten');
  const scopes = await narrowBlockScopesToCredential(
    'hub-token',
    session,
    partitionByConsent(declared, granted).signable
  );

  const { getRequestDomainColor, isHostForColor } = await import('~/server/utils/server-domain');
  const { viewerEffectiveBrowsingLevel } = await import(
    '~/server/services/blocks/viewer-browsing-level'
  );
  const host = req.headers.host ?? '';
  const domainColor = getRequestDomainColor(req);
  const redCapableHost = host !== '' && isHostForColor(host, 'red');
  const maxBrowsingLevel = redCapableHost
    ? allBrowsingLevelsFlag
    : domainBrowsingCeiling(domainColor);
  // Same red test as the ceiling: `getRequestDomainColor` reads civitai.red as blue.
  const tokenDomain = redCapableHost ? 'red' : domainColor;

  const iat = Math.floor(Date.now() / 1000);
  return {
    iss: BLOCK_TOKEN_ISSUER,
    aud: BLOCK_TOKEN_AUDIENCE,
    sub: subjectForUserId(userId),
    iat,
    exp: iat + MAX_TOKEN_AGE_DEFAULT_SECONDS,
    jti: `${HUB_TOKEN_JTI_PREFIX}${session.apiKeyId}`,
    blockId: block.blockId,
    appId: clientId,
    appBlockId: block.id,
    blockInstanceId: `${HUB_INSTANCE_PREFIX}${block.id}`,
    ctx: { entityType: 'none' },
    scopes,
    ...(scopes.includes('ai:write:budgeted')
      ? { buzzBudget: resolvePerCallBuzzBudget(manifest.page?.buzzBudgetPerGen) }
      : {}),
    ...(typeof tokenDomain === 'string' ? { domain: tokenDomain } : {}),
    maxBrowsingLevel,
    viewerBrowsingLevel: viewerEffectiveBrowsingLevel({
      req,
      sessionUser: session.user,
      maxBrowsingLevel,
    }),
  };
}

export function withBlockScope(handler: NextApiHandler, opts: WithBlockScopeOpts): NextApiHandler {
  return async (req, res) => {
    const cors = await setBlockCors(req, res, opts);
    if (cors === 'handled') return;

    const authHeader = req.headers.authorization ?? '';
    const bearer = authHeader.toLowerCase().startsWith('bearer ')
      ? authHeader.slice('bearer '.length).trim()
      : '';

    // No block bearer present (or it's an opaque API key, not a 3-part JWS,
    // that does not resolve to a block's hub token below)
    // — hand off to the wrapped handler so it can run its own auth/CORS path.
    // This is what keeps pre-PR behavior (PublicEndpoint's ACAO:*,
    // AuthedEndpoint's allow-credentials path) intact for legacy callers.
    if (!bearer) {
      return handler(req, res);
    }
    const isJwt = isBlockJwt(bearer);

    // Decision 4: gate block-JWT verification on the dedicated GLOBAL runtime
    // flag (`app-blocks-runtime-enabled`) rather than the global eval of the
    // mod-segmented user flag (which could never resolve true without a user
    // context, leaving verification permanently dark even after deploys were
    // lit). Decoupled from the build pipeline flag so pausing builds doesn't
    // kill live runtime verification. Safe to be global because VERIFICATION
    // confers no authority — it only re-validates a token the independently-
    // gated mint endpoint already issued (mint, per-user-gated on
    // `app-blocks-enabled`, is the real authorization boundary). The token is
    // kid-pinned/RS256/iss-aud/max-age-checked + server-private-signed, so it
    // can't be forged or scope-inflated; there is no unauthorized path to ANY
    // verifiable token. So gating verification globally does not widen
    // visibility. (Do NOT rely on "mod-only minting" — mint has an anon-
    // conversion branch; the property is "verify grants nothing mint didn't.")
    //
    // Fail-safe / fall-through: when the runtime flag is off (or absent / Flipt
    // down → isFlipt false), the wrapper falls through to the legacy auth path
    // even if a block JWT is present. The caller sees the SAME response as if it
    // hadn't sent a block token (no 401, no block scope granted) — no info leak,
    // and identical to the prior dark behaviour on the user flag.
    if (!(await isAppBlocksRuntimeEnabled())) {
      return handler(req, res);
    }

    // `let`, not `const`: the consent-revocation block below REPLACES this with a narrowed
    // copy when the viewer has withdrawn a scope the token still carries. Everything after
    // that point — the approval verdict, the required-scope check, context binding, the
    // handler and the invocation audit row — must see the narrowed set, which is the whole
    // reason the strip happens here rather than at each gate.
    const resolved = isJwt
      ? await verifyBlockToken(bearer, { admitDelegate: opts.admitDelegate === true })
      : env.APP_BLOCK_OAUTH_TOKENS_ENABLED
      ? await resolveHubTokenClaims(bearer, req)
      : null;
    let claims = resolved === HUB_TOKEN_REFUSED ? null : resolved;
    if (!claims) {
      if (!isJwt && resolved !== HUB_TOKEN_REFUSED) return handler(req, res);
      sendRefusal(req, res, opts, {
        kind: 'invalid_token',
        status: 401,
        error: 'invalid block token',
      });
      return;
    }
    if (claims.mintOrigin === 'delegate') {
      const { checkDelegateGrantLive } = await import(
        '~/server/services/blocks/delegate-grant.service'
      );
      const refusal = await checkDelegateGrantLive(claims);
      if (refusal) {
        sendRefusal(req, res, opts, {
          kind: 'delegate_refused',
          status: 403,
          error: 'delegated access is not active',
          code: `delegate_${refusal}`,
        });
        return;
      }
    }

    // Runtime observability (additive + dark — no behavior change): per-app REST
    // RED. Recorded on response finish so it captures the wrapped handler's real
    // status + latency AND the middleware's OWN 403 rejections below (revocation
    // / missing-scope / context-binding). The invalid-token 401 above is
    // intentionally NOT attributed — there are no claims, so no `app_block_id` to
    // key on. `endpoint`/`result` are strictly enumerated. Fire-and-forget: a
    // metrics failure must never poison the user-facing response.
    //
    // `app_block_id` cardinality: a normal (approved/pre-approval) token carries
    // a real FK appBlockId bounded to the approved-app set. A DEV token
    // (`claims.dev === true`, the same discriminator the max-age cap + audit path
    // use) carries EITHER a CALLER-CONSTRUCTED, synthetic, non-resolving appBlockId
    // (see dev-scoped-mint.service) OR — since #3285 — a real `apb_` id for an owner
    // dev-tunnelling their OWN suspended/pending/deprecated app; the synthetic case
    // makes this an unbounded label vector even though minting is mod/dev-cohort
    // gated. Bucket ALL dev tokens (real-id or synthetic) to the single stable
    // label 'dev' so that vector is closed while real per-app attribution is
    // preserved for non-dev tokens.
    const appBlockIdLabel = blockClaimsAppLabel(claims);

    // ONE resolver for `opts.endpoint`, used by BOTH readers of it below (the RED
    // metric labels and the `not_found` log line). It was open-coded at the metric
    // site only, and the log line interpolated the union RAW — which stringifies the
    // FUNCTION on the one call site that passes a resolver (`blocks/tools.ts`), so
    // that log read `endpoint=(req) => (req.method === 'POST' ? …)` instead of naming
    // the endpoint. Consolidated rather than fixed twice: a second copy is how the
    // two readers came to disagree in the first place.
    //
    // Called per read, never memoised, because the resolver is a function OF THE
    // REQUEST and both readers must see the request actually being described.
    const resolveEndpointLabel = (): AppBlockEndpoint =>
      typeof opts.endpoint === 'function' ? opts.endpoint(req) : opts.endpoint;
    const metricStart = process.hrtime.bigint();
    let metricRecorded = false;
    const recordBlockMetric = () => {
      if (metricRecorded) return;
      metricRecorded = true;
      try {
        const { requestsTotal, requestDurationSeconds } = ensureRegisterAppBlockRuntimeMetrics();
        // Resolved HERE, inside the recorder, so a per-request resolver sees the
        // request that is actually being recorded. Both `finish` and `close`
        // run through the recorded-once guard above, so it resolves at most
        // once per request either way.
        const labels = { app_block_id: appBlockIdLabel, endpoint: resolveEndpointLabel() };
        const elapsedSeconds = Number(process.hrtime.bigint() - metricStart) / 1e9;
        requestDurationSeconds.observe(labels, elapsedSeconds);
        // `blockRequestResult`, not the bare status: a document-store read miss the handler
        // marked is `not_found`, not `client_error` (see `AppBlockRequestResult`).
        requestsTotal.inc({ ...labels, result: blockRequestResult(res) });
      } catch {
        // never let observability break the request
      }
    };
    // 'close' covers a client-aborted connection that never emits 'finish'; the
    // recorded-once guard makes the pair idempotent.
    res.on('finish', recordBlockMetric);
    res.on('close', recordBlockMetric);

    // H-2: per-instance revocation check. Uninstall, toggleEnabled(false) and a
    // publisher ban each write a marker that lives for one full token lifetime.
    // Tokens for revoked instances are rejected here before the wrapped handler
    // runs. Fail-open on Redis incidents.
    //
    // 🔴 THE BAN LEG IS NEW, AND OTHER FILES CITE THIS COMMENT AS THE AUTHORITY ON
    // IT — keep the enumeration here honest or they all go stale together.
    // History, because this line has been wrong in both directions: it once read
    // "and (Phase 2) publisher-ban all write a marker" while NO ban writer existed,
    // and was then corrected to say a ban writes none of the three. As of
    // clawgate #618 the writer exists, so the correction is itself now stale.
    // By enumeration, there are now TWO WRITERS over TWO KEYSPACES, and `isRevoked`
    // refuses if either holds a marker. The INSTALL writer `revokeInstance` has two
    // production call sites — `uninstallFromModel` and `toggleEnabled(false)`, both
    // `block-registry.service.ts`. The BAN writer `revokeInstanceForBan` has one,
    // `revokeBlockInstancesForPublisher` (`blocks/publisher-ban-revocation.service.ts`),
    // which `toggleBan` (`user.service.ts`) calls in its ban fan-out.
    //
    // 🔴 THE SPLIT IS THE CONTROL. With one shared key, `toggleEnabled(false)` — an
    // ordinary model owner, reachable over tRPC — overwrote a ban marker and
    // `toggleEnabled(true)` then cleared it, putting a banned publisher's live token back
    // into service. Separate keyspaces make that unrepresentable. Both ledgers are pinned
    // by `blocks/__tests__/publisher-ban-revocation.namespaces.test.ts`.
    //
    // 🔴 WHAT THE BAN LEG COVERS IS NARROWER THAN "a banned user's tokens stop
    // working". It marks every live instance of every block the banned user
    // CANONICALLY owns — `resolveCanonicalListingOwner`, which is `AppListing.userId`
    // for an offsite listing and NOT `app.userId`; deliberately not apps they merely
    // hold a collaborator seat on, which would take down another account's product. It
    // is asynchronous with respect to a request already in flight: a token minted
    // before the ban is refused on its NEXT call here, not mid-call. And it is
    // TIME-BOXED — the markers expire after one token lifetime; durability beyond that
    // is clawgate #620, layered on top of this rather than replacing it.
    //
    // 🔴 THE `page_` PREFIX IS FIVE MINT SHAPES, AND ONE OF THEM IS UNCOVERED:
    // `page_local_<slug>`, the dev mint's no-server-row path — nothing ties that slug to
    // a user, so there is nothing to enumerate at ban time and its 4h token runs to
    // natural `exp`. This line previously said "ONE SHAPE" while the writer said "THREE",
    // and both undercounted; the authoritative enumeration, with which shapes are
    // covered and why, lives on `revokeBlockInstancesForPublisher`. Do not restate a
    // count here — read it there.
    //
    // `block-approval.service.ts` still never consults owner ban state — the
    // approved-status gate below is a separate signal, and a ban does not flip
    // `app_blocks.status`.
    //
    // Do not re-add a fourth cause to this list without adding its writer.
    // `claims.sub` verbatim: the subject-scoped ban keyspace exists because
    // `page_ephemeral-<slug>` is NOT globally unique across users, so a global marker
    // there would refuse an innocent author's own tunnel. See `bannedSubjectKey`.
    // 🔴 BOTH REVOCATION READS ARE ISSUED IN ONE TICK. The consent lookup is STARTED here,
    // before the instance check is awaited, and awaited below — so they pipeline instead of
    // serialising. ⚠️ NOT "the two GETs": `isRevoked` issues TWO through the `mGet` wrapper's
    // `Promise.all(keys.map(get))` (three for a `page_ephemeral-*` subject), so this tick
    // carries THREE or FOUR. Undercounting them is a documented repeat offence in this
    // subsystem — see `block-bridge-auth.service.ts`, which says its own count "HAS NOW BEEN
    // WRONG THREE TIMES". They remain two calls with two `catch`es because
    // their postures are opposite (this one fails OPEN, that one fails CLOSED), which is
    // what makes a shared `mGet` impossible: the wrapper's `Promise.all(keys.map(get))`
    // rejects with the first error and the throw cannot be attributed to a key. Per-
    // PRIMITIVE concurrency has no such problem, because each already owns its posture.
    //
    // 🔴 SAFE TO LEAVE UNAWAITED ON THE REFUSAL PATH BELOW: `ConsentRevocation.lookup`
    // catches everything and resolves to a verdict, so an early `return` cannot strand a
    // rejecting promise. If it is ever changed to throw, this becomes an unhandled
    // rejection — which is why it catches.
    // 🔴 THE ANY-TOKEN CATALOG ROUTES ARE SKIPPED, AND THIS SKIP WAS DELETED BY MISTAKE. The
    // first cut had it; removing the route condition wholesale — the right move for the SCOPE
    // test, which was the actual defect — took this with it. ⚠️ DERIVE THE COUNT, DO NOT QUOTE
    // ONE: this comment said "five" while the guard already derived SIX, and the commit that
    // added the guard said "seven" — which double-counted `blocks/me.ts`, a route that declares
    // `requiredScope: 'user:read:self'` and is therefore not in this population at all. At the
    // time of writing the derivation yields
    // `blocks/{gated-images,generation-resources,generation-samplers,images,models,resource-intent,tools,user-checkpoint/set}.ts`;
    // `no-unguarded-block-rest-token.test.ts` re-derives it and the number here is prose. They declare no
    // `requiredScope` and, enumerated, reference `claims.scopes` NOWHERE: they authorize on
    // token validity alone and derive their only authority from `claims.maxBrowsingLevel`. So a
    // marker read there can neither refuse nor usefully strip — it is pure cost on the routes
    // that burst hardest (they have their own 120-req/10s bucket for exactly that reason), and
    // it drags them into the fail-closed coupling they were deliberately outside.
    //
    // ⚠️ THIS IS A ROUTE CONDITION, WHICH IS THE SHAPE THAT CAUSED THE ORIGINAL HOLE — so it is
    // narrow and ledgered, not a judgement about scopes. It keys on "this route exercises NO
    // scope", not on WHICH scope; a route that names a `requiredScope` is always consulted, and
    // `no-unguarded-block-rest-token.test.ts` asserts every route in that derived population
    // still reads no scopes.
    const consentUserId = parseSubjectUserId(claims.sub);
    const consentLookup =
      opts.requiredScope !== undefined &&
      shouldConsultMarker({
        userId: consentUserId,
        scopes: claims.scopes,
      })
        ? ConsentRevocation.lookup({
            // Non-null by `shouldConsultMarker`, which returns false for a null userId.
            userId: consentUserId as number,
            appBlockId: claims.appBlockId,
          })
        : null;

    if (await BlockRevocation.isRevoked(claims.blockInstanceId, claims.sub)) {
      // 🔴 THE ONLY SIGNAL THIS REFUSAL EMITS. `recordScopeInvocation` registers its
      // `res.on('finish')` handler further down, AFTER this early return, so a revocation
      // 403 has never been able to write a `block_scope_invocations` row — the audit
      // surface a reader would assume covers it. Without this counter, "revocation fired"
      // and "revocation is broken and silently serving" are the same observation.
      recordBlockRevocationRefusal('rest', claims.blockInstanceId);
      // `code` is the MACHINE-READABLE half, added alongside the human `error` string
      // rather than replacing it — every shipped app reads `error`, so changing it would
      // be a breaking change for zero gain. `code` lets an app distinguish "this install
      // went away / the publisher was banned" from the consent refusal below and from an
      // ordinary `insufficient_scope`, which are three different things for it to do.
      sendRefusal(req, res, opts, {
        kind: 'instance_revoked',
        status: 403,
        error: 'block instance revoked',
        code: 'instance_revoked',
      });
      return;
    }

    // ── PER-SCOPE CONSENT REVOCATION. The viewer withdrew a permission for this app, and
    // the token in the caller's hand was minted before they did.
    //
    // 🔴 WHY A SECOND MECHANISM AT ALL. The grant table is read at MINT; this path then
    // trusts `claims.scopes` verbatim (only `resolveHubTokenClaims` re-derives from the
    // grant). So a Postgres revoke is invisible to an already-signed token for up to its
    // remaining life — 900s default, 300s settings-scoped, 4h dev. `BlockRevocation`
    // above cannot cover it: it is keyed per-`blockInstanceId` and knows nothing about
    // `app_user_scope_grants`.
    //
    // 🔴 IT **STRIPS**, AND THE FIRST VERSION ONLY REFUSED — WHICH ENFORCED NOTHING FOR THE
    // TWO MOST SENSITIVE SCOPES. That version asked "is `opts.requiredScope` revoked?".
    // Review enumerated the declared scopes across `src/pages/api`: of the six
    // consent-gated ones, only `ai:write:budgeted`, `social:tip:self`, `user:read:self` and
    // `buzz:read:self` are ever a route's `requiredScope`. `posts:write:self` is authorized
    // on the tRPC BRIDGE, which never reaches this function; `collections:read:private` is
    // an IN-HANDLER sub-check under a route declaring the consent-EXEMPT
    // `collections:read:self`. Both were unenforced, while this comment claimed "the
    // refusal is as narrow as the revoke was" — it was NARROWER.
    //
    // So the revoked scopes are removed from `claims` here, once, and every downstream
    // consumer — the `requiredScope` check below, `enforceContextBinding`, and every
    // in-handler `claims.scopes.includes(...)` — honours the revoke with no per-gate list to
    // keep current. `authorizeBlockBridgeToken` does the same for the bridge.
    //
    // 🔴 WHY IT FAILS **CLOSED** WHILE THE CHECK ABOVE FAILS **OPEN**. `isRevoked`
    // swallows a Redis error so that a cache incident can never block an uninstall or a
    // ban — operations with no user waiting on the refusal, whose exposure is already
    // bounded by the token lifetime. This marker exists only because a USER asked for one
    // permission to stop being granted, and was told it was done; "the cache was down so
    // we kept granting it" is that promise not being kept rather than a degradation of
    // it. The asymmetry is documented at the primitive too
    // (`blocks/consent-revocation.service.ts`, `block-revocation.service.ts`).
    //
    // 🔴 THE TWO READS ARE ISSUED IN ONE TICK, NOT SERIALISED — see the `consentLookup`
    // declaration above the instance check for the mechanism and for why a shared `mGet`
    // cannot replace it.
    //
    // 🔴 THE PRICE: during a Redis outage every revokable scope is stripped and a route whose
    // `requiredScope` is revokable refuses. Narrowed by `shouldConsultMarker` (anon tokens, and
    // apps whose entire granted set is exempt) plus the any-token skip above.
    //
    // ⚠️ DO NOT RESTATE "20 of the 29 scope-bound routes" HERE — that figure is the FIRST
    // version's saving, from testing the ROUTE's declared scope. `shouldConsultMarker` never
    // reads a route: the mint signs the app's whole effective set, so an app declaring ANY gated
    // scope is looked up on its exempt-scope routes too. Enumerated over the first-party
    // manifests, 12 of 15 carry a gated scope, so the real coupling is WIDER than that figure
    // suggests. See `shouldConsultMarker`'s own docblock for the honest population.
    if (consentLookup !== null) {
      const verdict = await consentLookup;

      // 🔴 AN UNREADABLE MARKER IS A **RETRYABLE** REFUSAL, NOT `consent_revoked` — AND THIS SEAM
      // WAS LEFT WITHOUT THIS BRANCH WHILE THE BRIDGE GOT ONE.
      //
      // Synthesising "every revokable scope is revoked" is the right FAIL-CLOSED answer, but
      // reporting it as `consent_revoked` tells the app something false and actively harmful: the
      // code's documented contract, twenty lines down, is that `consent_revoked` means the user
      // took this away and the app "should stop asking". `workflows/poll.ts` declares
      // `requiredScope: 'ai:write:budgeted'`, so a Redis blip made an already-PAID generation
      // answer "the viewer revoked this" — the exact harm
      // `block-catalog-rate-limit.ts` says never to inflict, and the harm the bridge's own
      // 503 was added to remove. Fixing one seam and not the other is the shape this change
      // keeps repeating.
      //
      // ⚠️ THE 503 BUYS AN HONEST MESSAGE, NOT AUTOMATIC RECOVERY. `client-safe-error.ts` passes
      // a 503's message through (every other 5xx is replaced), and `utils/trpc.ts` retries
      // QUERIES only. Over the BRIDGE the hosts now answer a poll that throws SERVICE_UNAVAILABLE
      // with a non-terminal snapshot (`pollFailureSnapshot`), so the block keeps polling; this is
      // the REST seam, where no host sits in between and what the caller does with a 503 is up to
      // it. So here this changes what the caller is TOLD, not whether it resumes. Do not read this
      // branch as delivering retry.
      // 🔴 AND IT REFUSES ONLY WHEN THE ROUTE'S OWN SCOPE IS REVOKABLE. Placing this branch
      // ahead of the `requiredScope` test made it refuse EVERY consulted request, including the
      // 21 routes whose `requiredScope` is a `CONSENT_EXEMPT_SCOPES` member (5 `app-storage/*`,
      // 13 `shared-storage/*`, 3 `collections/*`) — traffic no revoke could ever have touched,
      // because `revokeScopes` refuses an exempt scope with a specific error. That is precisely
      // the self-inflicted outage `revokedScopesForToken`'s own docblock argues against, and
      // `shouldConsultMarker` reaches those routes constantly: the mint signs the app's whole
      // effective set, so any app declaring one gated scope is consulted on its exempt routes too.
      //
      // ⚠️ THE TRIGGER IS NOT ONLY "REDIS IS DOWN". `lookup` returns `unavailable` for a marker
      // value it cannot parse, so one malformed key for one (user, app) would have killed that
      // viewer's storage and collections traffic until the TTL expired.
      //
      // Falling through is not a relaxation: `revokedScopesForToken` synthesises "every revokable
      // scope this token carries is revoked" on an `unavailable` verdict, so the gated scopes are
      // still stripped fail-CLOSED and an in-handler sub-check still cannot pass. The only thing
      // that changes is that the exempt scope the route actually declared is served.
      // Round-4 review; measured both ways on the same probe.
      // ⚠️ THE `requiredScope` TEST IS `!== undefined`, NOT A `||` FALLBACK — AND THE DIFFERENCE
      // IS INVISIBLE TODAY BY CONSTRUCTION. It was written as
      // `(opts.requiredScope === undefined || !isConsentExemptScope(...))`, which is DEAD: the
      // lookup is only started when `requiredScope !== undefined` (see its gate above), so the
      // disjunct can never be true — round-5 review confirmed it by mutation, not by reading
      // (replacing it with the bare exempt test SURVIVED all 264 tests, which is what proves
      // unreachable rather than merely untested).
      //
      // 🔴 IT IS FIXED ANYWAY, BECAUSE THE DEAD BRANCH ENCODED THE WRONG DEFAULT. If the lookup
      // gate is ever widened to any-token routes, `requiredScope === undefined` would make this
      // condition TRUE and 503 exactly the six catalog routes the skip above exists to keep out
      // of this coupling — the fail-closed answer for a population that reads no scopes at all.
      // `!== undefined` makes a widened gate SERVE them, which is the posture that skip argues
      // for. Defensive code should fail in the direction its own file already chose.
      if (
        verdict.kind === 'unavailable' &&
        opts.requiredScope !== undefined &&
        !isConsentExemptScope(opts.requiredScope)
      ) {
        recordBlockConsentMarkerUnavailable('rest');
        sendRefusal(req, res, opts, {
          kind: 'permission_state_unavailable',
          status: 503,
          error: 'permission state is temporarily unavailable — retry shortly',
          code: 'permission_state_unavailable',
        });
        return;
      }

      if (verdict.kind === 'unavailable') {
        (req as BlockScopedNextApiRequest).blockConsentUnavailable = true;
      }
      const revoked = revokedScopesForToken(verdict, claims.scopes);
      if (opts.requiredScope !== undefined && revoked.has(opts.requiredScope)) {
        // The SHARED emitter, so this seam and the bridge cannot report different things under
        // one counter name. One increment per scope this token lost — here that is the route's
        // own scope plus any other the marker names.
        recordConsentStrip('rest', claims.scopes, revoked);
        // A DISTINCT `code` from the missing-scope 403 further down, which is the whole
        // point of adding codes: "you never had this" and "the user took this away" call
        // for different app behaviour — the second one should stop asking and let the host
        // re-prompt, the first is a manifest/approval problem.
        sendRefusal(req, res, opts, {
          kind: 'consent_revoked',
          status: 403,
          error: `consent revoked for scope: ${opts.requiredScope}`,
          code: 'consent_revoked',
        });
        return;
      }
      // Not refused, but the token may still carry OTHER revoked scopes — an in-handler
      // sub-check is exactly where `collections:read:private` is read. Strip them.
      //
      // 🔴 EMITTED HERE TOO, AND THIS BRANCH USED TO EMIT NOTHING. That made the counter blind
      // to the very case the strip was built for — a `collections:read:private` withdrawal that
      // refuses no route — while its help text claimed a flat zero meant no viewer had revoked a
      // scope an in-flight token still carried.
      recordConsentStrip('rest', claims.scopes, revoked);
      // The `buzzBudget` clear that used to sit here MOVED INTO `applyRevocations`, because this
      // seam had it and the bridge did not — so `blocks.getMyViewer`, the surface the comment here
      // cited as harmed, kept publishing a ceiling for a stripped scope. One place, both seams.
      claims = applyRevocations(claims, revoked);
    }

    // APPROVED-STATUS GATE. The whole argument, the `dev` exemption, how it reconciles
    // with the two shared-storage resolvers' different rules, and the two postures live
    // on `resolveRestApprovalVerdict` in
    // `~/server/services/blocks/block-approval.service` — one docblock, not two.
    //
    // 🔴 WHICH VERDICTS REFUSE IS NOT UNIFORM ACROSS THE FOUR, AND FOR ONE OF THEM IT IS
    // NOT UNIFORM ACROSS ROUTES EITHER.
    //
    //   `not_approved`  — ALWAYS 403, on every route. This branch carries the whole of the
    //                     gate's value: every moderator takedown leaves a row whose status
    //                     is not `approved`. Nothing opts out of it.
    //   `lookup_failed` — 503 BY DEFAULT (fail closed: a read we could not complete tells
    //                     us nothing), but SERVED on routes that declare
    //                     `onApprovalLookupFailure: 'serve'`. See that option's docblock
    //                     for the argument; the short form is that this read is NEW, so
    //                     failing it closed introduces a fleet-wide availability coupling
    //                     rather than restoring a previous posture, and on a route where
    //                     refusing removes no exposure that trade is all cost.
    //   `not_found`     — ALWAYS SERVED. A signature-valid, non-dev token that resolves to
    //                     NO row is a HEALTHY app — a row deleted or re-keyed mid-session,
    //                     blockId drift, an id-minting bug — so refusing it would 404 a
    //                     live public endpoint in exchange for closing no takedown path.
    //   `tunnel_lookup_failed`
    //                   — ALWAYS 403, on every route, and 🔴 `onApprovalLookupFailure`
    //                     DOES NOT COVER IT. That option is scoped to `lookup_failed`
    //                     alone, deliberately: its argument is that a REPLICA read we
    //                     cannot complete should not take down routes where refusing
    //                     removes no exposure. This verdict is a CACHE read failing on the
    //                     dev-tunnel re-check, and the app it guards is already
    //                     NOT-approved — so serving it would not be tolerating an
    //                     unknown, it would be serving a known non-approved app because a
    //                     cache was down. If you are adding a route that wants
    //                     lookup-failure tolerance, this is the row that does not bend.
    //
    // All four are COUNTED regardless, before any of them branches. The counter is the
    // alerting signal and it must not depend on what the route then decided to do.
    //
    // 🔴 The revocation check above fails OPEN and `lookup_failed` here fails CLOSED. That
    // is not an inconsistency in this function: revocation's fail-open lives INSIDE the
    // primitive (`BlockRevocation.isRevoked` swallows a Redis error and returns false), so
    // a "cleanup" here could not align them even if it wanted to.
    //
    // ORDER MATTERS: revocation is a Redis GET and responds to a USER action within seconds, so
    // it runs first and a revoked-AND-suspended instance is reported as revoked. This DB read
    // runs second and only on instances that survived it.
    //
    // ⚠️ THIS SAID "AND MIRRORS THE BRIDGE", WHICH IS FALSE FOR THE CONSENT LEG. Here the
    // per-scope consent check runs BEFORE this DB read; on the bridge it runs AFTER
    // `assertAppBlockApproved`. Both refuse, so there is no defect — but the bridge pays a
    // replica `findUnique` before its cheaper Redis GET, and a reader trusting "mirrors" would
    // draw the wrong conclusion about either side.
    const approval = await resolveRestApprovalVerdict(claims);
    // 🔴 `private_run_exempt` IS ADMITTED, AND IT HAD TO BE NAMED HERE EXPLICITLY. This
    // chain's tail treats an unrecognised verdict as `not_found` and SERVES it (see the
    // `satisfies 'not_found'` below) — the opposite default from the bridge, which fails
    // closed. So adding a verdict to the shared union without touching this condition
    // would have admitted it anyway, silently, and via the branch that logs an
    // observe-only warning about a MISSING row for a token whose row plainly exists.
    // Naming it in the allow-condition is what makes the admission deliberate and keeps
    // it out of the counter's refusal series, where it would read as a failure.
    if (approval !== 'ok' && approval !== 'dev_exempt' && approval !== 'private_run_exempt') {
      recordBlockRestApprovalVerdict(approval);
      if (approval === 'not_approved' || approval === 'tunnel_lookup_failed') {
        // 🔴 BOTH REFUSE 403, WITH THE SAME BODY — the split is for the COUNTER, which
        // has already recorded the distinct `reason=` two lines above. A bearer learning
        // that the dev-tunnel cache is down rather than that the app is not approved
        // would be an infrastructure oracle with no benefit to it.
        //
        // ⚠️ NOT ROUTED THROUGH `lookup_failed`, which is the reuse that would look
        // tidier: that verdict answers 503 and is SERVED on the routes declaring
        // `onApprovalLookupFailure: 'serve'`. A non-approved app must not be served on
        // any route because a CACHE read failed, and a cache fault must not be reported
        // as a replica fault. Refusing here keeps both halves honest.
        // `code` on EVERY 403 this wrapper emits, so an app can treat it as always-present
        // rather than having to test for it. Review found it on 3 of 5; the two it was
        // missing are this one and the context-binding refusal below.
        sendRefusal(req, res, opts, {
          kind: 'app_not_approved',
          status: 403,
          error: 'app block is not approved',
          code: 'app_not_approved',
        });
        return;
      }
      if (approval === 'lookup_failed') {
        if (opts.onApprovalLookupFailure !== 'serve') {
          sendRefusal(req, res, opts, {
            kind: 'approval_unavailable',
            status: 503,
            error: 'app block status unavailable',
          });
          return;
        }
        // SERVED by this route's declared policy; execution falls through to the handler.
        //
        // 🔴 DELIBERATELY NOT LOGGED HERE. `resolveRestApprovalVerdict` has already logged
        // this failure, THROTTLED, with the underlying error message — and an unthrottled
        // second line at this call site would re-create exactly the problem that throttle
        // exists for: a replica incident fails every block REST request on every pod at
        // once, so a per-request line here is a log-volume event at full REST rate. The
        // `not_found` branch below DOES log per request because it is bounded by one app's
        // traffic rather than the whole fleet's, and because its ids are the only
        // attribution that branch has.
      } else {
        // `not_found` — OBSERVED, NOT REFUSED; execution falls through to the handler.
        // The ids go in the log rather than on the counter: this fires once per such
        // request with nothing rate-limiting it, and an `app_block_id` label would be
        // retained in the Node heap forever, per pod.
        //
        // 🔴 THIS LINE IS THE ENTIRE ATTRIBUTION MECHANISM for the one branch the gate
        // serves, so `endpoint` goes through `resolveEndpointLabel()` — interpolating
        // `opts.endpoint` raw stringifies the FUNCTION on a resolver call site and the
        // line then names no endpoint at all.
        approval satisfies 'not_found';
        // eslint-disable-next-line no-console
        console.warn(
          `[block-scope] approved-status lookup found no app_blocks row; SERVING (observe-only) appId=${
            claims.appId
          } blockId=${claims.blockId} endpoint=${resolveEndpointLabel()}`
        );
      }
    }

    // "Any valid block token" mode (opts.requiredScope omitted): the token has
    // already passed full validation + the revocation check above. Skip the
    // per-scope authorization check AND enforceContextBinding — these endpoints
    // (the public catalog) authorize on token-validity alone and derive their
    // only authority (the maturity ceiling) from claims.maxBrowsingLevel, not a
    // scope. See WithBlockScopeOpts.requiredScope.
    if (opts.requiredScope !== undefined) {
      if (!claims.scopes.includes(opts.requiredScope)) {
        // `insufficient_scope` — the token never carried it. DISTINCT from the
        // `consent_revoked` refusal above, which is a token that DOES carry it and a
        // viewer who has since said no. An app that cannot tell those apart either keeps
        // retrying a permission the user withdrew, or reports a consent problem for what
        // is really a manifest/approval gap. The name mirrors RFC 6750's OAuth 2.0 Bearer
        // Token error code, which is the vocabulary an app author already knows.
        sendRefusal(req, res, opts, {
          kind: 'insufficient_scope',
          status: 403,
          error: `missing required scope: ${opts.requiredScope}`,
          code: 'insufficient_scope',
        });
        return;
      }

      try {
        // #5063: the binding runs for THIS ROUTE'S scope only. An unrelated
        // scope the token also happens to carry (a declared `models:read:self`
        // on a buzz read; a consent-exempt `apps:storage:shared:write` on an
        // anon shared READ) no longer 403s a request that never invoked it.
        enforceContextBinding(claims, req, opts.requiredScope);
      } catch (err) {
        if (err instanceof ForbiddenError) {
          // `context_binding` — the token carries the scope and the REQUEST does not match
          // what it was bound to (wrong modelId, anon subject on a self-bound scope, an
          // array-form query param). A fourth distinct cause, and an app's remedy differs
          // again: re-request the token for the right context rather than re-prompt for
          // consent. `err.message` stays the human half, unchanged.
          sendRefusal(req, res, opts, {
            kind: 'context_binding',
            status: 403,
            error: err.message,
            code: 'context_binding',
          });
          return;
        }
        throw err;
      }
    }

    if (opts.requiredScope === APP_STORAGE_BASE_SCOPE) {
      const op = opts.docOp?.(req, claims);
      const refusal =
        refuseImpersonatedDocOp(claims, op) ?? (await refuseRevokedStaffActAsDocWrite(claims, op));
      if (refusal) {
        sendRefusal(req, res, opts, refusal);
        return;
      }
    }
    if (opts.requiredScope === 'apps:storage:write') {
      const refusal = await refuseRevokedStaffActAsWrite(claims);
      if (refusal) {
        sendRefusal(req, res, opts, refusal);
        return;
      }
    }

    (req as BlockScopedNextApiRequest).blockClaims = claims;

    // Audit B3 + B4: when a block JWT is in use, the wrapped handler (which
    // may be PublicEndpoint/AuthedEndpoint) will run its own addCorsHeaders
    // + addPublicCacheHeaders. We want our exact-origin CORS to win and we
    // do NOT want the per-user response to be cached at the edge.
    //
    // Intercept the response's setHeader / removeHeader / writeHead for the
    // keys we own. Subsequent writes to those headers (from the wrapped
    // handler) are dropped; other headers (Content-Type, ETag, etc.) pass
    // through unchanged.
    //
    // Audit-9 #2: also wrap removeHeader (so a wrapped handler can't strip
    // our Cache-Control) and writeHead (which accepts a header bag in its
    // second arg and bypasses setHeader entirely). PublicEndpoint and
    // AuthedEndpoint use only setHeader today; the wrap-everything posture
    // protects against a future change.
    const ownedHeaders = new Set([
      'access-control-allow-origin',
      'access-control-allow-credentials',
      'access-control-allow-headers',
      'access-control-allow-methods',
      'vary',
      'cache-control',
    ]);
    const originalSetHeader = res.setHeader.bind(res);
    const originalRemoveHeader = res.removeHeader.bind(res);
    const originalWriteHead = res.writeHead.bind(res);

    res.setHeader = ((name: string, value: number | string | readonly string[]) => {
      if (typeof name === 'string' && ownedHeaders.has(name.toLowerCase())) {
        return res;
      }
      return originalSetHeader(name, value);
    }) as typeof res.setHeader;

    res.removeHeader = ((name: string) => {
      if (typeof name === 'string' && ownedHeaders.has(name.toLowerCase())) {
        return;
      }
      return originalRemoveHeader(name);
    }) as typeof res.removeHeader;

    res.writeHead = ((statusCode: number, ...rest: unknown[]) => {
      // writeHead supports (status), (status, headers), or
      // (status, statusMessage, headers). Filter owned keys out of any
      // header bag we see; otherwise pass through verbatim.
      const filtered = rest.map((arg) => {
        if (!arg || typeof arg !== 'object' || Array.isArray(arg)) return arg;
        const obj = arg as Record<string, unknown>;
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(obj)) {
          if (!ownedHeaders.has(k.toLowerCase())) out[k] = v;
        }
        return out;
      });
      return (originalWriteHead as (...args: unknown[]) => typeof res)(statusCode, ...filtered);
    }) as typeof res.writeHead;

    // Mark the response as uncacheable for block-JWT calls — even though
    // the v1 payloads happen to be public, the moment a wrapped route
    // differentiates by claims.sub (e.g., shows drafts to the owner), edge
    // caches would otherwise serve one user's view to another.
    originalSetHeader('Cache-Control', 'private, no-store, no-cache, must-revalidate, max-age=0');

    // W5 v0.5: log a BlockScopeInvocation row when the response finishes.
    // Fires after every successful scope+binding check (the wrapped handler
    // may still return 4xx/5xx — captured in statusCode). Only emit for
    // authenticated users — `sub='anon'` doesn't have a userId to attribute
    // to. Fire-and-forget; errors are swallowed so the audit pipeline can't
    // poison the user-facing response.
    const userIdForLog = parseSubjectUserId(claims.sub);
    if (userIdForLog != null) {
      const endpointForLog = normalizeEndpoint(req.url ?? '');
      res.on('finish', () => {
        // W13: a mutation handler may have stashed a structured action detail on
        // the response. Read it defensively (best-effort) — a missing/malformed
        // stash writes a plain, detail-less row (the passive-read path).
        const actionDetail = readBlockActionDetail(res);
        // Dynamic import so this module doesn't eager-load
        // user-app-surface.service (which transitively loads dbRead +
        // Prisma client init). Test envs that import the middleware for
        // pure routing checks shouldn't need a working DB.
        void import('~/server/services/blocks/user-app-surface.service')
          .then(({ recordScopeInvocation }) =>
            recordScopeInvocation({
              userId: userIdForLog,
              appBlockId: claims.appBlockId,
              blockInstanceId: claims.blockInstanceId,
              // In "any valid block token" mode there is no required scope; the
              // audit column is NOT NULL, so record a stable sentinel that
              // distinguishes these rows from real per-scope invocations.
              scope: opts.requiredScope ?? '(any-token)',
              endpoint: endpointForLog,
              statusCode: res.statusCode,
              ...(actionDetail ? { detail: actionDetail } : {}),
              // Phase 2: a dev token MAY carry a synthetic non-FK appBlockId (a
              // pre-approval dev-tunnel app) OR — since #3285 — a real `apb_` id
              // (an owner dev-tunnelling their own suspended/pending/deprecated
              // app). Passing `dev` lets the audit write persist a synthetic id via
              // the nullable-appBlockId path instead of FK-failing + swallowing; a
              // real id persists normally.
              dev: claims.dev === true,
              // 🔴 THE BROADEST OF THE NINE MARKER SITES — this write fires for EVERY
              // scope-gated REST call a private-run token makes, so an omission here leaks
              // the whole REST surface into the delisted app owner's analytics rather than
              // one path. Threaded from the VERIFIED claim (the boolean-or-reject guard
              // above is what makes `=== true` sufficient).
              privateRun: claims.privateRun === true,
            })
          )
          .catch(() => {
            // Audit log is best-effort. A failed write must not surface
            // to the client — the response already shipped. Errors are
            // logged by the service helper itself.
          });
      });
    }

    return handler(req, res);
  };
}

/**
 * Every STATIC path segment reachable through a `withBlockScope`-wrapped route,
 * and nothing else. This is the allowlist `normalizeEndpoint` templates against.
 *
 * It is a CLOSED set by construction: Next.js only dispatches a request to a
 * wrapped handler when the URL matches one of the wrapped route files verbatim
 * except for their `[id]` positions, so any segment not listed here arrived in a
 * dynamic position and is caller-supplied. (The count is deliberately not
 * written here — it was stale at "12" while the population was 13, and it moved
 * again when `blocks/buzz.ts` was restored. The drift test below is the
 * authority.) Kept in lockstep with those route files by
 * `block-scope.normalize-endpoint.test.ts`, which derives the set by walking
 * `src/pages/api` for every page extension Next accepts and matching both the
 * direct and indirect `withBlockScope(` wrap, rather than trusting this
 * comment.
 *
 * Not listed on purpose: `submissions`, `submit-version`, `dev-token`,
 * `block-tokens`. Those routes live under `/api/v1/blocks` too but authenticate
 * with an API key, not a block JWT — they never call this middleware, so listing
 * them would be an unfalsifiable claim about a path this function cannot see.
 *
 * ⚠️ `withdraw` USED TO BE on that not-listed line and no longer is, which is a
 * collision worth naming rather than silently resolving. There are now TWO
 * routes whose last segment is `withdraw`: the API-key `blocks/withdraw` (still
 * invisible to this middleware, still not a reason for the entry) and the
 * block-JWT `blocks/shared-storage/withdraw`, which IS wrapped and is what the
 * entry is for. The allowlist is a flat set of SEGMENTS, not of paths, so it
 * cannot distinguish them — and it does not need to: the full normalized path is
 * what lands in the `endpoint` column, and those two differ.
 */
export const KNOWN_STATIC_ENDPOINT_SEGMENTS = new Set([
  'api',
  'v1',
  'append',
  // The per-viewer app-storage surface. Note what is NOT here: a KEY. All five
  // routes carry the key in the POST body precisely so it never becomes a path
  // segment (it is one viewer's private data — see app-storage/get.ts), so there
  // is no `:seg` position on this surface to lose and no per-key value that could
  // fragment the `endpoint` column.
  'app-storage',
  'blocks',
  'buzz',
  'cancel',
  'collections',
  'counts',
  'delete',
  // `/api/v1/blocks/entitlements` — the viewer's owned-goods read. Static: the
  // app and the viewer both come from the JWT and there is no per-good path
  // segment, so this surface has no `:seg` position to lose.
  'entitlements',
  'estimate',
  'follow',
  'get',
  // `/api/v1/blocks/goods/purchase` — the digital-goods checkout. Static: the
  // good id rides the POST body precisely so it never becomes a path segment
  // and can never fragment the `endpoint` column.
  'goods',
  // The per-viewer gated image read. Note what is NOT here: an IMAGE ID. The ids
  // ride the query string (`?ids=1,2,3`), which `normalizeEndpoint` strips
  // wholesale, so this surface has no `:seg` position at all and nothing that
  // could fragment the `endpoint` column.
  'gated-images',
  'generation-resources',
  // `/api/v1/blocks/generation-sources/persist` — a delegate agent keeping an output. Static.
  'generation-sources',
  // `/api/v1/blocks/generation-samplers` — the per-family sampler catalog. Static: it takes no
  // parameters at all, so there is no `:seg` position on this route.
  'generation-samplers',
  'images',
  'increment',
  'item',
  'list',
  'me',
  // `/api/v1/blocks/sub-listings/mine` — the caller's own store items.
  'mine',
  'models',
  // `/api/v1/blocks/moderation/reports` — the report moderation API
  // (`doc-store-report-api.ts`). Both segments static: the collection, key and import
  // source ride the POST body.
  'moderation',
  'persist',
  'poll',
  // `/api/v1/blocks/resource-intent` — the Jev resource-intent primitive. Static:
  // the prompt and every parameter ride the POST body, so there is no `:seg`
  // position on this route and nothing that could fragment the `endpoint` column.
  'resource-intent',
  // The second segment of `/api/v1/blocks/goods/purchase`. See `goods` above.
  'purchase',
  // `/api/v1/blocks/workflows/query` — the app-subqueue read. Static: the paging
  // cursor and page size ride the POST body, so there is no `:seg` position on
  // this route and nothing per-viewer that could fragment the `endpoint` column.
  'query',
  'quota',
  'report',
  'reports',
  'set',
  'shared-storage',
  // `/api/v1/blocks/storage/…` — the document store, one optional catch-all route. Only
  // `storage` is derivable from the route file; everything after it (collection names,
  // document keys, tally names, and the route's own `_get` / `counters` / `marks` words)
  // templates to `:seg` / `:ulid`, which keeps the column bounded.
  'storage',
  // `/api/v1/blocks/sub-listings/{upsert,withdraw,mine}` — store items. Static: the item
  // key rides the POST body, so no path segment carries a per-item value.
  'sub-listings',
  'submit',
  'tip',
  'tip-allowance',
  'tools',
  'top',
  'unvote',
  'update',
  'upsert',
  // The per-viewer checkpoint override write. Like `app-storage`, nothing
  // identifying is in the path: the install and the viewer both come from the
  // JWT, and the only body field is a bounded integer — so there is no `:seg`
  // position on this surface to lose. Without this entry the audit row records
  // `/api/v1/blocks/:seg/set`, which loses the route's name in the
  // `topEndpoints` rollup and leaves `AppActivityPanel`'s label arm — an exact
  // `===` on the literal path — with nothing to match, so the row renders the
  // raw `(any-token)` scope sentinel to the viewer.
  //
  // ⚠ An earlier version of this comment said the templated form COLLIDES with
  // `app-storage/set.ts`. That was FALSE and is retracted: `'app-storage'` is
  // itself in this set (above), so that route normalises to the literal
  // `/api/v1/blocks/app-storage/set` and never to `:seg/set`. There is no other
  // unlisted segment to collide with either. The entry is still required — for
  // the naming reason above — but not for that reason.
  'user-checkpoint',
  'vote',
  'withdraw',
  'workflow-media',
  'workflows',
]);

/**
 * Reduce req.url to a route-shaped string for the audit log: strip the query
 * string + collapse every per-request path segment to a placeholder so the
 * cardinality of the `endpoint` column stays bounded.
 *
 * WHY THIS MATTERS: `endpoint` is the GROUP BY key of the `topEndpoints` rollup
 * (`app-analytics.service.ts` — `groupBy(['endpoint']) … take: 5`). An unbounded
 * value is not merely ugly, it fragments one logical route into N count-1 rows
 * and pushes the app's real traffic out of the top 5 entirely. #3561 fixed
 * exactly that for the five ROUTER call sites that interpolated an id into a
 * bounded literal; this function is the remaining writer to the same column.
 *
 * THE RULE IS ALLOWLIST-FIRST, NOT SHAPE-FIRST, and deliberately so. The static
 * vocabulary of these routes is itself slug-shaped — `generation-resources`,
 * `tip-allowance`, `shared-storage` — so NO shape heuristic can template
 * `my-collection-slug` without also templating those, and over-templating
 * destroys the aggregate just as thoroughly as under-templating (every route
 * collapses to one row). A segment in `KNOWN_STATIC_ENDPOINT_SEGMENTS` survives
 * verbatim and that arm wins over every shape test; everything else is a value
 * and is templated — `:id` / `:ulid` / `:uuid` where the shape is recognisable,
 * `:seg` otherwise.
 *
 * FIDELITY LIMITS — this is a heuristic. It deliberately does NOT cover:
 *   - Distinguishing a VALUE from a segment that collides with the static
 *     vocabulary. `/api/v1/blocks/collections/models` records as
 *     `/api/v1/blocks/collections/models`, not `…/:seg`. Bounded either way (the
 *     vocabulary is finite), and Next routes it to the `[id]` handler, which
 *     rejects it — so the row is a bounded 4xx, not a cardinality leak.
 *   - A NEW wrapped route whose static segments are not added to the set: it
 *     degrades to `:seg`. That is the safe direction (still bounded, just less
 *     readable) and the drift test fails until the set is updated.
 *   - The query string, which is DROPPED rather than templated — `?cursor=…`
 *     values never reach the column at all, so a cursor cannot fragment it.
 *   - Historical rows. No backfill is run, so the rollup mixes bounded and
 *     legacy unbounded values until the old rows age out of the query range.
 */
export function normalizeEndpoint(rawUrl: string): string {
  const qIdx = rawUrl.indexOf('?');
  const path = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
  return path
    .split('/')
    .map((seg) => {
      if (!seg) return seg;
      // A known static segment is never a caller-supplied value. This arm runs
      // FIRST so that a future static segment which happens to look like an id
      // (a `/v2` prefix, a `/2024` archive route) cannot be templated away.
      if (KNOWN_STATIC_ENDPOINT_SEGMENTS.has(seg)) return seg;
      // Numeric ids (modelId, collectionId, userId, etc.).
      if (/^\d+$/.test(seg)) return ':id';
      // ULIDs + their prefixed forms (apb_<26 ulid>, mbi_<26 ulid>, etc.).
      if (/^[A-Za-z]+_[0-9A-HJKMNP-TV-Z]{26}$/.test(seg)) return ':ulid';
      if (/^[0-9A-HJKMNP-TV-Z]{26}$/.test(seg)) return ':ulid';
      // UUIDs (any version, either case), incl. the same prefixed form.
      if (
        /^(?:[A-Za-z]+_)?[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(
          seg
        )
      )
        return ':uuid';
      // Anything else in a dynamic position: a slug, a hash, a filename, a
      // percent-encoded blob, fuzzer junk. Unbounded by definition.
      return ':seg';
    })
    .join('/');
}
