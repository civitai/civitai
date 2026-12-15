/**
 * The /models landing seed (`modelsLandingSeed`, docs/features/models-landing.md, Server seed): the
 * server prefetches Featured and Hot so their first cards are in the HTML.
 *
 * Client-safe on purpose: `_app`'s server branch, the seed's server module and `ModelsLanding` all
 * read it, so the prefetched cache entries are the ones the client reads, and `_app` decides whether
 * to seed before it loads any server code.
 */
import {
  BROWSING_LEVEL_FALLBACK,
  domainForcedBrowsingLevel,
  intersectBrowsingCaps,
  resolvePageBrowsingLevel,
} from '~/components/BrowsingLevel/resolve-browsing-level';
import { sessionBrowsingPreference } from '~/components/CivitaiWrapped/session-browsing-preference';
import { publicBrowsingLevelsFlag } from '~/shared/constants/browsingLevel.constants';

type SeedFlags = { modelsLanding?: boolean; modelsLandingSeed?: boolean } | null | undefined;

/** The route the seed serves (`ctx.pathname`, the page's file path). */
export const MODELS_LANDING_SEED_PATHNAME = '/models';

/** The Hot shelf's `model.getLanding` input. */
export const landingShelfInput = (browsingLevel: number) => ({ browsingLevel });

/** The Featured hero's `landingSpotlight.getCards` input on /models. */
export const MODELS_SPOTLIGHT_INPUT = { surface: 'Models' } as const;

/**
 * What the seed prefetches besides `hiddenPreferences.getHidden` (always: the shelves render nothing
 * until the viewer's hidden preferences are in, so without them Hot would pop in after).
 */
export const landingSeedInputs = (browsingLevel: number) => ({
  landing: landingShelfInput(browsingLevel),
  spotlight: MODELS_SPOTLIGHT_INPUT,
});

/** What a seeded page tells the landing: the device guess its first render uses for compact cards. */
export type ModelsLandingSeed = { compact: boolean };

/** What a seeded render adds to the page props: the prefetched cache, and the landing's seed. */
export type ModelsLandingSeedProps = { trpcState: unknown; landingSeed: ModelsLandingSeed };

/**
 * THE gate: the /models route, both flags on, and no query parameter at all (a creator's listing, a
 * search, a filter or a tracking tag leaves the page as it is). The viewer's hidden sections are not
 * read: a hidden section renders nothing on the server or the client, so its prefetch is only unused.
 */
export function seedsModelsLanding({
  pathname,
  features,
  query,
}: {
  pathname: string;
  features: SeedFlags;
  query: Record<string, unknown>;
}) {
  return (
    pathname === MODELS_LANDING_SEED_PATHNAME &&
    !!features?.modelsLandingSeed &&
    !!features.modelsLanding &&
    Object.keys(query).length === 0
  );
}

/**
 * `_app.getInitialProps`' seed branch, on a server render. `seed` (which loads the server code) runs
 * only when `seedsModelsLanding` passes; anything else returns null, and `_app` adds nothing to the
 * page props.
 */
export async function resolveModelsLandingSeed({
  seed,
  ...request
}: Parameters<typeof seedsModelsLanding>[0] & {
  seed: () => Promise<ModelsLandingSeedProps | null>;
}): Promise<ModelsLandingSeedProps | null> {
  return seedsModelsLanding(request) ? seed() : null;
}

/**
 * The browsing level the landing's queries will carry on the client, from the inputs `_app` hands
 * it: the session preference as `CivitaiSessionProvider` sets it (`sessionBrowsingPreference`), its
 * `showNsfw` gate as the browsing-settings store applies it, and `BrowsingLevelProvider`'s domain cap
 * and fallback (`useBrowsingLevelDebounced`; /models sets no page override). Pinned against the real
 * providers by `models-landing-seed.level.browser.test.tsx`.
 */
export function seedLandingBrowsingLevel({
  canViewNsfw,
  ...preference
}: Parameters<typeof sessionBrowsingPreference>[0] & { canViewNsfw: boolean }) {
  const { showNsfw, browsingLevel } = sessionBrowsingPreference(preference);
  const level = resolvePageBrowsingLevel({
    forced: intersectBrowsingCaps(
      domainForcedBrowsingLevel({ canViewNsfw, loggedIn: !!preference.user })
    ),
    user: showNsfw ? browsingLevel : publicBrowsingLevelsFlag,
  });
  return level ? level : BROWSING_LEVEL_FALLBACK;
}
