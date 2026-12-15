/**
 * The /models landing seed (`modelsLandingSeed`, docs/features/models-landing.md, Server seed): the
 * server prefetches Featured and Hot so their first cards are in the HTML.
 *
 * Client-safe on purpose: the page's server code and `ModelsLanding` both build their query inputs
 * here, so the prefetched cache entries are the ones the client reads.
 */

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
 * The queries to prefetch for a /models request, or null to render as without the seed.
 *
 * Only a bare `/models`: any query parameter (a creator's listing, a search, a filter, a tracking
 * tag) leaves the page as it is. The viewer's hidden sections are not read here: a hidden section
 * renders nothing on the server or the client, so its prefetch is only unused.
 */
export function planModelsLandingSeed({
  features,
  query,
  browsingLevel,
}: {
  features: { modelsLanding?: boolean; modelsLandingSeed?: boolean } | null | undefined;
  query: Record<string, unknown>;
  /** Called only when the page is seeded. */
  browsingLevel: () => number;
}): ModelsLandingSeedPlan | null {
  if (!features?.modelsLandingSeed || !features.modelsLanding) return null;
  if (Object.keys(query).length > 0) return null;
  return {
    landing: landingShelfInput(browsingLevel()),
    spotlight: MODELS_SPOTLIGHT_INPUT,
    hiddenPreferences: true,
  };
}
