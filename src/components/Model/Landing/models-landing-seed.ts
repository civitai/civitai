/**
 * The /models landing seed (`modelsLandingSeed`, docs/features/models-landing.md, Server seed): the
 * server prefetches Featured and Hot so their first cards are in the HTML.
 *
 * Client-safe on purpose: `_app`'s server branch, the seed's server module and `ModelsLanding` all
 * read it, so the prefetched cache entries are the ones the client reads, and `_app` decides whether
 * to seed before it loads any server code.
 */

type SeedFlags = { modelsLanding?: boolean; modelsLandingSeed?: boolean } | null | undefined;

/** The route the seed serves (`ctx.pathname`, the page's file path). */
export const MODELS_LANDING_SEED_PATHNAME = '/models';

/** The Hot shelf's `model.getLanding` input. */
export const landingShelfInput = (browsingLevel: number) => ({ browsingLevel });

/** The Featured hero's `landingSpotlight.getCards` input on /models. */
export const MODELS_SPOTLIGHT_INPUT = { surface: 'Models' } as const;

/** What a seeded page tells the landing: the device guess its first render uses for compact cards. */
export type ModelsLandingSeed = { compact: boolean };

export type ModelsLandingSeedPlan = {
  landing: ReturnType<typeof landingShelfInput>;
  spotlight: typeof MODELS_SPOTLIGHT_INPUT;
  /**
   * `hiddenPreferences.getHidden` too: the shelves render nothing until the viewer's hidden
   * preferences are in, so without them Hot is missing from the HTML and pops in after.
   */
  hiddenPreferences: true;
};

/**
 * Whether a /models request is seeded: both flags on, and a bare `/models`. Any query parameter (a
 * creator's listing, a search, a filter, a tracking tag) leaves the page as it is. The viewer's
 * hidden sections are not read: a hidden section renders nothing on the server or the client, so its
 * prefetch is only unused.
 */
export function seedsModelsLanding({
  features,
  query,
}: {
  features: SeedFlags;
  query: Record<string, unknown>;
}) {
  return (
    !!features?.modelsLandingSeed && !!features.modelsLanding && Object.keys(query).length === 0
  );
}

/** The queries to prefetch for a /models request, or null to render as without the seed. */
export function planModelsLandingSeed({
  features,
  query,
  browsingLevel,
}: {
  features: SeedFlags;
  query: Record<string, unknown>;
  /** Called only when the page is seeded. */
  browsingLevel: () => number;
}): ModelsLandingSeedPlan | null {
  if (!seedsModelsLanding({ features, query })) return null;
  return {
    landing: landingShelfInput(browsingLevel()),
    spotlight: MODELS_SPOTLIGHT_INPUT,
    hiddenPreferences: true,
  };
}

/** What a seeded render adds to the page props: the prefetched cache, and the landing's seed. */
export type ModelsLandingSeedProps = { trpcState: unknown; landingSeed: ModelsLandingSeed };

/**
 * `_app.getInitialProps`' seed branch, on a server render. `seed` (which loads the server code) runs
 * only for a seeded /models request; anything else returns null, and `_app` adds nothing to the
 * page props.
 */
export async function resolveModelsLandingSeed({
  pathname,
  query,
  features,
  seed,
}: {
  pathname: string;
  query: Record<string, unknown>;
  features: SeedFlags;
  seed: () => Promise<ModelsLandingSeedProps | null>;
}): Promise<ModelsLandingSeedProps | null> {
  if (pathname !== MODELS_LANDING_SEED_PATHNAME) return null;
  if (!seedsModelsLanding({ features, query })) return null;
  return seed();
}
