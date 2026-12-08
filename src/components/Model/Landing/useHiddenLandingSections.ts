import { useCurrentUserSettingsState } from '~/components/UserSettings/hooks';
import { MODELS_LANDING_SECTIONS } from '~/shared/constants/models-landing.constants';
import type { ModelsLandingSection } from '~/shared/constants/models-landing.constants';

/**
 * The /models sections this viewer hid from the page's gear. Signed out, none. Until the settings
 * resolve no section shows, so a hidden one is never fetched first.
 */
export function useHiddenLandingSections() {
  const { settings, isResolved } = useCurrentUserSettingsState();
  const hidden = settings?.modelsLanding?.hidden ?? [];
  return {
    isShown: (section: ModelsLandingSection) => isResolved && !hidden.includes(section),
    allHidden: isResolved && MODELS_LANDING_SECTIONS.every((section) => hidden.includes(section)),
  };
}
