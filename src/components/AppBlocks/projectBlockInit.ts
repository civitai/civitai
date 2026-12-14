/**
 * BLOCK_INIT data-minimization projection (security audit — MEDIUM).
 *
 * The host posts a single BLOCK_INIT message to the third-party publisher
 * iframe. The transport is safe (exact-origin postMessage, event.source-pinned
 * — see usePostMessage), but the payload itself must not over-share: the
 * publisher's code legitimately receives this object, so it must carry ONLY the
 * fields the documented `@civitai/app-sdk/blocks` v1 contract defines, never the
 * incidental PII / internal ids that happen to ride along on the host's
 * `SlotContext`.
 *
 * Before this projection, IframeHost spread the ENTIRE slot context
 * (`{ ...context, checkpoint, showcaseImages }`) into BLOCK_INIT.context. That
 * leaked, to untrusted publisher code:
 *   - `viewerNsfwEnabled` — the viewer's NSFW preference (privacy-sensitive; no
 *      block renders against it).
 *   - `creatorUserId` — the model owner's internal numeric user id.
 *   - `viewerUserId` / `viewerUsername` — duplicated in raw form (the `viewer`
 *      object carries id/username intentionally).
 *   - `viewerStatus` — viewer ban/mute moderation state; not forwarded to the
 *      iframe at all (dropped from both context and the `viewer` object).
 *
 * The fix is an explicit ALLOWLIST: only the contract fields below are copied
 * into the projected context; everything else is dropped. Default-to-drop — a
 * new field added to SlotContext does not reach the iframe until it is added
 * here on purpose.
 *
 * These are pure functions (no React, no postMessage) so the allowlist is
 * unit-testable in isolation — see __tests__/projectBlockInit.test.ts.
 */
import { Flags } from '~/shared/utils/flags';
import {
  BLOCK_ERRORS_CAPABILITY,
  BLOCK_HOST_ERROR_REPORTS,
  type BlockHostSurface,
} from './blockInitFragmentGate';
import type {
  BlockCheckpointInfo,
  BlockInitPayload,
  BlockInitViewerImage,
  ModelSlotContext,
  ShowcaseImage,
  SlotContext,
} from './types';

/**
 * Context fields that are part of the BLOCK_INIT contract and safe to forward
 * to the iframe. Anything NOT in this list is dropped by the projection.
 *
 * Kept (model-rendering + presentation fields a block renders against):
 *   slotId, modelId, modelVersionId, modelName, modelType, modelNsfwLevel,
 *   theme, checkpoint, showcaseImages.
 *
 * Deliberately ABSENT (over-share — dropped):
 *   creatorUserId       internal owner user id, no block needs it
 *   viewerNsfwEnabled   viewer privacy preference
 *   viewerUserId        duplicate of viewer.id
 *   viewerStatus        viewer ban/mute state — not sent to the iframe at all
 *   viewerUsername      duplicate of viewer.username
 */
const CONTEXT_ALLOWLIST = [
  'slotId',
  'modelId',
  'modelVersionId',
  'modelName',
  'modelType',
  'modelNsfwLevel',
  'theme',
] as const;

/**
 * Project a slot context down to the contract allowlist, then layer in the
 * host-resolved render extras (effective checkpoint + showcase images). The
 * extras are added explicitly (not spread from `context`) so they're always
 * the host-authoritative values, never whatever a producer happened to set.
 *
 * Returns a fresh object — the input `context` is never mutated.
 */
export function projectBlockInitContext(
  context: SlotContext,
  extras: {
    checkpoint: BlockCheckpointInfo | null;
    showcaseImages: ShowcaseImage[];
  }
): SlotContext {
  const source = context as Partial<ModelSlotContext> & SlotContext;
  // slotId is required by SlotContext; everything else is copied only when the
  // source actually carries it (non-model slots omit the model fields).
  const projected: SlotContext = { slotId: source.slotId };
  for (const key of CONTEXT_ALLOWLIST) {
    if (key === 'slotId') continue;
    if (key in source && source[key] !== undefined) {
      projected[key] = source[key];
    }
  }
  // Host-resolved extras override anything the producer may have set.
  projected.checkpoint = extras.checkpoint;
  projected.showcaseImages = extras.showcaseImages;
  return projected;
}

/**
 * Project the color-domain maturity signal into the BLOCK_INIT contract fields.
 *
 * These are ADVISORY (block self-filtering / blur). The values are the
 * server-authoritative ones the token mint computed from the request host
 * (`getRequestDomainColor` → `domainBrowsingCeiling`) and returned alongside
 * the token — the host never derives them client-side, it forwards them. The
 * AUTHORITATIVE maturity enforcement is the server generation clamp keyed on
 * the same value baked into the token claim.
 *
 * Defaults are FAIL-CLOSED: an absent ceiling projects `undefined` (the SDK
 * `useDomainMaturity()` hook treats absent as the most restrictive), and an
 * unrecognized domain projects `null` rather than leaking a raw value.
 *
 * ── `effectiveBrowsingLevel` ──────────────────────────────────────────────
 *
 * `maxBrowsingLevel` is a property of the DOMAIN: every viewer on `civitai.red`
 * gets the same maximally-wide ceiling, including one whose own NSFW setting is
 * off. `effectiveBrowsingLevel` is that ceiling intersected with the VIEWER's
 * own browsing level, computed at mint by `resolveEffectiveBrowsingLevel`
 * (`src/pages/api/v1/block-tokens/index.ts`) on top of the platform's existing
 * `getServerBrowsingLevel` source of truth.
 *
 * 🔴 THE VIEWER'S RAW LEVEL IS DELIBERATELY NOT PROJECTED, AND MUST NOT BE.
 * On `blue` the App-Blocks domain ceiling is SFW while a viewer's saved level
 * may carry R/X/XXX — so the raw viewer level is WIDER than the domain permits
 * and would read to a publisher as permission it does not have. It is also the
 * higher-resolution form of `viewerNsfwEnabled`, which this very module was
 * written to STOP sending to untrusted iframes (see the file header). Only the
 * intersection goes on the wire.
 *
 * 🔴 THE CLAMP IS RE-APPLIED HERE RATHER THAN TRUSTED FROM THE SERVER, and the
 * two clamps are not redundant in the way they look. The server's runs against
 * the ceiling it computed in the same request; this one runs against the
 * ceiling actually being PROJECTED on this message, after the sanitisation
 * above has had its say. They can disagree — a `maxBrowsingLevel` that fails
 * the finite check is dropped to `undefined` HERE, at which point there is no
 * ceiling left to bound anything, and a value the server considered clamped
 * would ride out unbounded. Hence the two rules below.
 *
 * FAIL-CLOSED, in the same shape as its sibling field, plus one rule of its own:
 *   - absent / non-finite / negative → `undefined`; the SDK then falls back to
 *     `maxBrowsingLevel`, i.e. exactly the pre-field behaviour. A host or server
 *     that predates this field cannot regress, and an upgrading block can only
 *     ever see the SAME or a NARROWER permission — never a wider one.
 *   - 🔴 NEVER projected without a projected `maxBrowsingLevel`. With no ceiling
 *     to intersect against there is nothing bounding the value, so it is
 *     dropped rather than forwarded on trust. Negative is rejected for the
 *     reason `effectiveBrowsingCeiling` documents: `-1 & ceiling === ceiling`,
 *     so masking junk would resolve it to the WIDEST possible viewer.
 */
export function projectBlockInitMaturity(input: {
  domain?: string | null;
  maxBrowsingLevel?: number | null;
  effectiveBrowsingLevel?: number | null;
}): Pick<BlockInitPayload, 'domain' | 'maxBrowsingLevel' | 'effectiveBrowsingLevel'> {
  const domain =
    input.domain === 'green' || input.domain === 'blue' || input.domain === 'red'
      ? input.domain
      : null;
  const maxBrowsingLevel =
    typeof input.maxBrowsingLevel === 'number' && Number.isFinite(input.maxBrowsingLevel)
      ? input.maxBrowsingLevel
      : undefined;
  const rawEffective = input.effectiveBrowsingLevel;
  const effectiveBrowsingLevel =
    maxBrowsingLevel !== undefined &&
    typeof rawEffective === 'number' &&
    Number.isFinite(rawEffective) &&
    rawEffective >= 0
      ? Flags.intersection(maxBrowsingLevel, rawEffective)
      : undefined;
  return { domain, maxBrowsingLevel, effectiveBrowsingLevel };
}

/**
 * Stamp the BLOCK_INIT `viewer` object with the v2 `signedIn` flag.
 *
 * 🔴 THIS EXISTS BECAUSE THERE ARE TWO PRODUCERS OF THAT OBJECT, NOT ONE.
 * `IframeHost` (the model-slot surface) derives the viewer from the slot context
 * via `projectBlockInitViewer` below. `PageBlockHost` (the W10 full-page
 * surface) does NOT — it receives an already-resolved `viewer` PROP from the run
 * route and passes it straight into `buildInitPayload`. The two hosts share no
 * bridge (the gotcha-#73 class `hostHandlerParity.ts` documents), so a flag
 * added inside `projectBlockInitViewer` alone reaches exactly half the fleet.
 * Both paths funnel through THIS function so the stamped shape cannot drift.
 *
 * `signedIn` is the literal `true`, never a computed boolean: a present
 * ViewerInfo IS a signed-in viewer — the host has no way to produce a viewer
 * object for an anonymous session — so a computed value could only ever be
 * `true` or a bug. Anonymous is represented by the ABSENCE of the object
 * (`null`), which is the shape the deployed `isValidBlockInitPayload` guard
 * requires; see BlockInitPayload.viewer.
 *
 * `id` / `username` are DEPRECATED but still stamped through unchanged — the
 * deployed guard requires the numeric `id`, and 5 of the 9 currently-approved
 * apps read it for load-bearing logic. See the field docs on
 * BlockInitPayload.viewer.
 *
 * 🔴 `username` IS COALESCED TO `null`, NOT PASSED THROUGH RAW. An `undefined`
 * username serialises to an ABSENT key over postMessage (structured clone drops
 * `undefined` object values), and the deployed `isValidBlockInitPayload` guard
 * distinguishes the two: an explicit `null` is accepted, an ABSENT `username` is
 * rejected. A rejected payload means the block never initialises at all.
 *
 * 🔴 THE POPULATION THAT WAS MEASURED FOR *THIS* FIELD IS NOT ON RECORD. An
 * earlier draft of this note claimed "16 of 16 extracted guards". 16 matches
 * NONE of the three counts the population note above `BlockInitPayload` in
 * types.ts defines (9 guard-executed / 20 deployments / 21 rows), appears
 * nowhere else in the repo, and could not be reconciled to any of them — so it
 * has been withdrawn rather than rounded to whichever neighbour looked closest.
 * Do not re-introduce a count here without saying which enumeration produced it.
 * The coalesce stands regardless of the number: it is unconditionally correct,
 * costs nothing, and is the safe side of a distinction the guard demonstrably
 * makes.
 *
 * No current caller can pass `undefined`: the parameter type forbids it, and
 * BOTH call sites arrive already coalesced — `projectBlockInitViewer` below does
 * it itself (`source.viewerUsername ?? null`), while `PageBlockHost` passes its
 * `viewer` PROP straight into this helper and depends on the /apps/run route
 * having coalesced upstream (`src/pages/apps/run/[slug]/[[...path]].tsx`, where
 * `viewer` is built as `{ id, username: currentUser.username ?? null }`). That
 * second one is precisely why the coalesce lives HERE: the guarantee is held by
 * a route this module does not own and one refactor away from lapsing, and this
 * helper is the single choke point BOTH hosts funnel through.
 *
 * 🔴 THE FIELDS ARE PICKED EXPLICITLY, NEVER SPREAD. `{ ...viewer, signedIn }`
 * would pass every shape assertion written against a narrow fixture while
 * forwarding whatever else the caller's object happens to carry — and the
 * PageBlockHost caller's `viewer` is a route-supplied object, not one this module
 * built. The projection is the data-minimisation property this module exists for,
 * and it is pinned by a test that feeds a DELIBERATELY WIDER viewer object than
 * any host produces — a narrow fixture cannot tell a pick from a spread.
 */
export function withSignedInFlag(
  viewer: { id: number; username: string | null } | null | undefined,
  /** The mint's `viewerImage`, raw. Shape-checked by {@link projectBlockInitViewerImage}. */
  image?: unknown
): BlockInitPayload['viewer'] {
  if (!viewer) return null;
  const projectedImage = projectBlockInitViewerImage(image);
  return {
    id: viewer.id,
    username: viewer.username ?? null,
    signedIn: true,
    ...(projectedImage !== undefined ? { image: projectedImage } : {}),
  };
}

const VIEWER_IMAGE_RATINGS: ReadonlySet<string> = new Set(['pg', 'pg13', 'r', 'x', 'xxx']);

/**
 * The mint's `viewerImage` → `BLOCK_INIT.viewer.image`, or `undefined` (the key is then
 * ABSENT) for anything that is not one of the three shapes {@link BlockInitViewerImage}
 * allows. The server already decided what the app may see (`projectBlockViewerImage`);
 * this only refuses to forward a value it cannot vouch for, and copies by field so
 * nothing else the response carried reaches the iframe. A url must be absolute
 * http(s): a relative or `javascript:`/`data:` value is dropped, not forwarded.
 */
export function projectBlockInitViewerImage(raw: unknown): BlockInitViewerImage | undefined {
  if (raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  // No reason is forwarded even if one arrives: see `BlockViewerImage` for why there is none.
  if (value.restricted === true) return { restricted: true };
  if (
    typeof value.url === 'string' &&
    /^https?:\/\//i.test(value.url) &&
    typeof value.nsfwLevel === 'string' &&
    VIEWER_IMAGE_RATINGS.has(value.nsfwLevel)
  ) {
    return {
      url: value.url,
      nsfwLevel: value.nsfwLevel as 'pg' | 'pg13' | 'r' | 'x' | 'xxx',
    };
  }
  return undefined;
}

/**
 * Build the BLOCK_INIT `viewer` object from the slot context (the model-slot
 * host's path — see `withSignedInFlag` for why there are two).
 *
 * The viewer's `status` (ban/mute moderation state) is intentionally NOT sent:
 * no block consumes it, and exposing a viewer's moderation state to untrusted
 * third-party publisher code is a privacy leak with no benefit — a block's
 * authoritative check is its own `/api/v1/blocks/me` call.
 *
 * Returns `null` for anonymous viewers (no numeric viewer id).
 */
export function projectBlockInitViewer(
  context: SlotContext,
  /** The mint's `viewerImage`, raw — see {@link withSignedInFlag}. */
  image?: unknown
): BlockInitPayload['viewer'] {
  const source = context as Partial<ModelSlotContext>;
  if (typeof source.viewerUserId !== 'number') return null;
  return withSignedInFlag(
    {
      id: source.viewerUserId,
      username: source.viewerUsername ?? null,
    },
    image
  );
}

/** Capabilities the page host advertises in `BLOCK_INIT`; see `BlockInitPayload.capabilities`. */
/** The page host takes `PUBLISH_GENERATION_OUTPUTS { items }`: several workflows, one confirm. */
export const PUBLISH_BATCH_CAPABILITY = 'publishBatch:v1';

export const PAGE_HOST_CAPABILITIES = ['workflowMedia:v1', PUBLISH_BATCH_CAPABILITY];

/**
 * The page host's `BLOCK_INIT.capabilities` on `surface`: {@link PAGE_HOST_CAPABILITIES}, plus
 * `blockErrors:v1` where the surface collects the block's non-fatal errors
 * (`BLOCK_HOST_ERROR_REPORTS`).
 */
export function pageHostCapabilities(surface: BlockHostSurface): string[] {
  return BLOCK_HOST_ERROR_REPORTS[surface]
    ? [...PAGE_HOST_CAPABILITIES, BLOCK_ERRORS_CAPABILITY]
    : [...PAGE_HOST_CAPABILITIES];
}
