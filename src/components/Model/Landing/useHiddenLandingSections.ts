import { useHiddenPageSections } from '~/components/Landing/useHiddenPageSections';
import { MODELS_LANDING_SECTIONS } from '~/shared/constants/models-landing.constants';

/** The /models sections this viewer hid from the page's gear. */
export const useHiddenLandingSections = () =>
  useHiddenPageSections('modelsLanding', MODELS_LANDING_SECTIONS);
