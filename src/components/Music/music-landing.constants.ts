/** The /music landing sections a signed-in viewer can hide, in page order. */
export const MUSIC_LANDING_SECTIONS = ['featured', 'recent', 'rising'] as const;
export type MusicLandingSection = (typeof MUSIC_LANDING_SECTIONS)[number];

export const MUSIC_LANDING_SECTION_LABELS: Record<MusicLandingSection, string> = {
  featured: 'Featured',
  recent: 'Recently played',
  rising: 'Rising this week',
};
