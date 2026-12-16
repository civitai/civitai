import type { NextApiRequest } from 'next';
import type { Context } from '~/server/createContext';
import { isRatingWithinCap } from '~/shared/utils/rating-cap';
import { getRegion, isRegionRestricted } from '~/server/utils/region-blocking';
import { getRequestBoardDomainColor } from '~/server/utils/server-domain';
import { modelFaceSite, showsSfwFace } from '~/shared/utils/model-sfw-face';
import { parseVerifiedBotHeader, VERIFIED_BOT_HEADER } from '~/server/utils/bot-detection/header';
import { resolveBrowsingSettingsAddons } from '~/shared/constants/browsing-settings-addons';
import {
  allBrowsingLevelsFlag,
  onlySelectableLevels,
  publicBrowsingLevelsFlag,
  sfwBrowsingLevelsFlag,
} from '~/shared/constants/browsingLevel.constants';

/**
 * SSR equivalent of the client's effective browsing level.
 *
 * 🔴 It takes no page override, so its client twin is
 * `useViewerBrowsingLevelDebounced` (`forced ?? user`), NOT
 * `useBrowsingLevelDebounced` (`forced ?? override ?? user`). The "keep in sync"
 * below means that one. Syncing it against the page-scoped hook would teach SSR
 * to reproduce an override it has no way to know about.
 *
 * Use when SSR code
 * must reproduce a browsing-level-dependent client query key — e.g. resolving
 * the browsing-settings addons to prefetch `image.getInfinite` so a feed/carousel
 * hydrates without a layout shift.
 *
 * Mirrors the cap rules in
 * [BrowsingLevelProvider](../../components/BrowsingLevel/BrowsingLevelProvider.tsx)
 * and the `applyDomainFeature` middleware in [trpc](../trpc.ts) — keep in sync:
 *   - anonymous (any domain)     → public (PG)
 *   - logged-in on green domain  → sfw (PG + PG-13)
 *   - logged-in on blue/red      → the user's saved preference (public if nsfw off)
 *
 * `canViewNsfw` is the per-request feature flag: false on the green (SFW) domain,
 * true on blue/red for authorized users — the same signal the client provider reads.
 */
export function getServerBrowsingLevel({
  canViewNsfw,
  user,
}: {
  canViewNsfw: boolean;
  user?: {
    showNsfw?: boolean | null;
    browsingLevel?: number | null;
    isModerator?: boolean | null;
  } | null;
}): number {
  // Green (SFW) domain forces a cap that overrides the saved preference.
  if (!canViewNsfw) return user ? sfwBrowsingLevelsFlag : publicBrowsingLevelsFlag;
  // Blue/red: honor the user's saved preference; fall back to public when nsfw is off.
  // Only a moderator's browsing picker offers Blocked, so anyone else's saved bit is dropped.
  const saved =
    user?.browsingLevel && !user.isModerator
      ? onlySelectableLevels(user.browsingLevel)
      : user?.browsingLevel;
  return user?.showNsfw && saved ? saved : publicBrowsingLevelsFlag;
}

/**
 * The level plus the addon-derived fields `useQueryImages` adds to every `image.getInfinite`
 * key. An SSR prefetch that omits any of them is keyed differently from the client query, so
 * the page renders its loading state and refetches after hydration (a layout shift). Null
 * when the addons can't be read; the caller should skip the prefetch.
 */
export async function getServerImageQueryFilters(
  browsingLevel: number,
  opts?: { isModerator?: boolean }
) {
  const { getBrowsingSettingAddons } = await import('~/server/services/system-cache');
  const addons = await getBrowsingSettingAddons().catch(() => null);
  if (!addons) return null;
  const { excludedTagIds, disablePoi, disableMinor } = resolveBrowsingSettingsAddons(
    addons,
    browsingLevel,
    opts
  );
  return { browsingLevel, excludedTagIds, disablePoi, disableMinor };
}

/**
 * A request with no Host (or no req) is served PG: with no host every domain-gated flag passes,
 * `canViewNsfw` included, so the domain cannot be known.
 */
const hasNoHost = (req: Pick<NextApiRequest, 'headers'> | undefined) => !req?.headers?.host;

/** `getServerBrowsingLevel` for a request whose feature flags are already resolved. */
export const getRequestBrowsingLevel = ({
  features,
  user,
  req,
}: Pick<Context, 'features' | 'user'> & { req: Pick<NextApiRequest, 'headers'> | undefined }) =>
  hasNoHost(req)
    ? publicBrowsingLevelsFlag
    : getServerBrowsingLevel({ canViewNsfw: !!features.canViewNsfw, user });

/**
 * The host and browsing level a request serves a model's face by (`servedModelFace`), and the level
 * notification details are rendered at.
 */
export const modelFaceReader = (
  request: Pick<Context, 'features' | 'user'> & { req: Pick<NextApiRequest, 'headers'> | undefined }
) => {
  const browsingLevel = getRequestBrowsingLevel(request);
  return {
    site: modelFaceSite(getRequestBoardDomainColor(request.req ?? { headers: {} })),
    showSfwFace: showsSfwFace(browsingLevel),
    browsingLevel,
    domainCap: requestDomainBrowsingLevelCap(request) ?? null,
  };
};

/**
 * What the viewer may see, with the SFW domain applied.
 *
 * The level itself is client-supplied, as it is for every image listing.
 *
 * ⚠️ A BACKSTOP, NOT THE CONTROL. `applyDomainFeature` (see `trpc.ts`) already
 * clamps `input.browsingLevel` in place on every procedure, and clamps it
 * HARDER — anonymous viewers get PG there, where this gives PG-13. This exists
 * so a surface that shows content the host creator did not choose cannot inherit
 * the host's own admissibility if that middleware is ever bypassed; it must
 * never be read as the statement of the rule.
 */
export const viewerBrowsingLevel = (ctx: Context, requested: number) =>
  ctx.features.isGreen ? requested & sfwBrowsingLevelsFlag : requested;

/**
 * What this domain may be SENT, as opposed to what the viewer asked for.
 *
 * The review queues carry no browsing level by design — an owner has to see what
 * is waiting on them whatever their own settings say — which makes them the one
 * path that hands an above-ceiling asset to a SFW client. Blur is not that
 * control: it is built from the viewer's own level and never reads the domain's.
 */
export const domainServableLevels = (ctx: Context) =>
  ctx.features.isGreen ? sfwBrowsingLevelsFlag : allBrowsingLevelsFlag;

/**
 * The most a request may be served, by who is asking and where: signed out (or a
 * crawler on the SFW domain) PG, signed in on the SFW domain PG/PG-13, and
 * `undefined` where the domain caps nothing. `applyDomainFeature` applies it
 * to every procedure.
 */
export const domainBrowsingLevelCap = ({
  isAuthorized,
  canViewNsfw,
}: {
  isAuthorized: boolean;
  canViewNsfw: boolean;
}) => (!isAuthorized ? publicBrowsingLevelsFlag : !canViewNsfw ? sfwBrowsingLevelsFlag : undefined);

/**
 * The verified search crawler making this request, if any: the header the API request policy
 * sets after checking the user agent and source address. Its answers can differ from a
 * signed-out visitor's, so the edge cache must not keep them (`createContext`).
 */
export const requestVerifiedCrawler = (req: Pick<NextApiRequest, 'headers'> | undefined) =>
  parseVerifiedBotHeader(req?.headers[VERIFIED_BOT_HEADER]);

/**
 * `domainBrowsingLevelCap` for a request. A verified search crawler counts as signed in
 * where mature content is allowed (the `Gated` paywall bypass) and as signed out elsewhere.
 */
export function requestDomainBrowsingLevelCap(
  ctx: Pick<Context, 'user' | 'features'> & { req: Pick<NextApiRequest, 'headers'> | undefined }
) {
  if (hasNoHost(ctx.req)) return publicBrowsingLevelsFlag;
  const canViewNsfw = !!ctx.features.canViewNsfw;
  const isAuthorized = !!ctx.user || (requestVerifiedCrawler(ctx.req) !== null && canViewNsfw);
  return domainBrowsingLevelCap({ isAuthorized, canViewNsfw });
}

/**
 * A parent's level (a bounty's, an entry's) is its images' combined level, so the cap on the
 * parent does not reach each image: this applies it per image. An edit saved from such a read
 * keeps the dropped links (`shownImageIds` on `updateEntityImages`).
 */
export function capNestedImages<T extends { nsfwLevel?: number | null }>(
  images: T[],
  ctx: Pick<Context, 'user' | 'features' | 'req'>
) {
  const cap = requestDomainBrowsingLevelCap(ctx);
  if (cap === undefined) return images;
  return images.filter((image) => isRatingWithinCap(image.nsfwLevel, cap));
}

/** Every level a request may be served: its cap from `requestDomainBrowsingLevelCap`, or all. */
export const requestServableLevels = (ctx: Pick<Context, 'user' | 'features' | 'req'>) =>
  requestDomainBrowsingLevelCap(ctx) ?? allBrowsingLevelsFlag;

/** A requested level held to a cap. Unset, or with nothing in common with it, becomes the cap. */
export const clampToDomainCap = (requested: number | undefined, cap: number) =>
  (requested ?? 0) & cap || cap;

export type RequestBrowsingLevels = { browsingLevel?: number; preCapBrowsingLevel?: number };

/**
 * Drops the Blocked bit from a request's levels, in place, unless a moderator asked: only their
 * browsing picker offers it.
 */
export function stripBlockedForNonModerator(input: RequestBrowsingLevels, isModerator?: boolean) {
  if (isModerator) return;
  if (input.browsingLevel !== undefined)
    input.browsingLevel = selectableOrInvalid(input.browsingLevel);
  if (input.preCapBrowsingLevel !== undefined)
    input.preCapBrowsingLevel = selectableOrInvalid(input.preCapBrowsingLevel);
}

/**
 * A number or numeric string as a level held to the browsing levels; a negative or fractional one
 * becomes NaN, so the procedure's schema refuses it rather than masking it into a valid level.
 * Anything else is left for the schema to refuse.
 */
function selectableOrInvalid(level: unknown) {
  if (typeof level !== 'number' && typeof level !== 'string') return level as number;
  const value = Number(level);
  return Number.isInteger(value) && value >= 0 ? onlySelectableLevels(value) : NaN;
}

/**
 * Clamps a request's levels to the domain cap, in place. `preCapBrowsingLevel`
 * (a model gallery's level before its own cap, which a sponsored post is served
 * at) takes the same rule, or it would be a way around this one.
 */
export function clampRequestBrowsingLevels(input: RequestBrowsingLevels, cap: number) {
  input.browsingLevel = clampToDomainCap(input.browsingLevel, cap);
  if (input.preCapBrowsingLevel !== undefined)
    input.preCapBrowsingLevel = clampToDomainCap(input.preCapBrowsingLevel, cap);
}

/**
 * `applyDomainFeature`'s effect on a request's levels, in place: the Blocked bit dropped unless a
 * moderator asked, then the levels held to the domain cap. The middleware applies it to a COPY of the
 * raw input (`withDomainBrowsingLevels`); never apply it to an object a query key holds.
 */
export function applyDomainBrowsingLevels(
  input: RequestBrowsingLevels,
  ctx: Pick<Context, 'user' | 'features'> & { req: Pick<NextApiRequest, 'headers'> | undefined }
) {
  stripBlockedForNonModerator(input, ctx.user?.isModerator);
  const maxAllowed = requestDomainBrowsingLevelCap(ctx);
  if (maxAllowed !== undefined) clampRequestBrowsingLevels(input, maxAllowed);
}

/**
 * The raw input a procedure parses after `applyDomainFeature`: a shallow copy of `raw` with
 * `applyDomainBrowsingLevels` applied, or `raw` itself when it is not a plain object (no input).
 *
 * Never the caller's object. A server-side helper's query key holds the object passed to `prefetch`,
 * so a level written into it changed the dehydrated key: `{ surface }` became
 * `{ surface, browsingLevel }` on a capped domain, the client's `{ surface }` query missed the seeded
 * entry and fetched again. A copy leaves the key exactly as the client asks; the procedure still
 * reads the capped levels, as an HTTP call of the same key does.
 */
export function withDomainBrowsingLevels(
  raw: unknown,
  ctx: Parameters<typeof applyDomainBrowsingLevels>[1]
): unknown {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const input = { ...(raw as RequestBrowsingLevels) };
  applyDomainBrowsingLevels(input, ctx);
  return input;
}

/**
 * Resolves a feed request's browsing levels in place:
 *
 * 1. A signed-in caller who sent no `browsingLevel` gets their own
 *    (`getRequestBrowsingLevel`).
 * 2. The domain cap then applies, as in `applyDomainFeature`.
 *
 * Step 1 matters where the domain caps nothing (signed in with mature content allowed):
 * there `applyDomainFeature` leaves an omitted level `undefined`, and the models query's
 * `("nsfwLevel" & level) != 0` filter binds it as NULL, which matches no row.
 * Signed-out callers skip step 1: they get the cap, or no level at all for a verified
 * crawler where nothing is capped.
 *
 * 🔴 Call it from a read whose query needs a level, never from the shared middleware.
 * That middleware runs on mutations too, and a level filled in there is a value the
 * caller never sent, which `user.updateContentSettings` would save as theirs.
 */
export function resolveRequestBrowsingLevels(
  input: RequestBrowsingLevels,
  ctx: Pick<Context, 'user' | 'features' | 'req'>
) {
  if (ctx.user && input.browsingLevel === undefined)
    input.browsingLevel = getRequestBrowsingLevel(ctx);

  const cap = requestDomainBrowsingLevelCap(ctx);
  if (cap !== undefined) clampRequestBrowsingLevels(input, cap);
}

/**
 * The level a listing of other people's posts is filtered to: the request's level (or, signed in,
 * the saved preference), held to the domain cap; PG where neither says anything.
 */
export function relatedPostsBrowsingLevel(
  ctx: Pick<Context, 'user' | 'features' | 'req'>,
  requested: number | undefined
) {
  const levels: RequestBrowsingLevels = { browsingLevel: requested };
  resolveRequestBrowsingLevels(levels, ctx);
  return viewerBrowsingLevel(ctx as Context, levels.browsingLevel || publicBrowsingLevelsFlag);
}

/** The levels the public API v1 serves: every level, or only the safe ones in a restricted region. */
export function apiBrowsingLevel(req: NextApiRequest) {
  return isRegionRestricted(getRegion(req)) ? sfwBrowsingLevelsFlag : allBrowsingLevelsFlag;
}

/**
 * Whether a downloaded file is named under the model's .com face: in a restricted region, or on a
 * civitai.com request, which names the file as the model page lists it. API v1 advertises the
 * name the download serves.
 */
export function downloadNameShowsSfwFace(req: NextApiRequest) {
  return (
    showsSfwFace(apiBrowsingLevel(req)) || modelFaceSite(getRequestBoardDomainColor(req)) === 'com'
  );
}

/** Whether `downloadNameShowsSfwFace` turns on the caller's region: only off a .com board. */
export function downloadNameVariesByRegion(req: NextApiRequest) {
  return modelFaceSite(getRequestBoardDomainColor(req)) !== 'com';
}
