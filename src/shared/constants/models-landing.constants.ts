/** The /models landing sections a signed-in viewer can hide, in page order. */
export const MODELS_LANDING_SECTIONS = ['featured', 'hot', 'forYou', 'recent'] as const;
export type ModelsLandingSection = (typeof MODELS_LANDING_SECTIONS)[number];

export const MODELS_LANDING_SECTION_LABELS: Record<ModelsLandingSection, string> = {
  featured: 'Featured',
  hot: 'Hot',
  forYou: 'For you',
  recent: 'Recently viewed',
};
