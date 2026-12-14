import { useHiddenPageSections } from '~/components/Landing/useHiddenPageSections';
import { MUSIC_LANDING_SECTIONS } from '~/components/Music/music-landing.constants';

/** The /music sections this viewer hid from the page's gear. */
export const useHiddenMusicSections = () =>
  useHiddenPageSections('musicLanding', MUSIC_LANDING_SECTIONS);
