import { useCurrentUserSettingsState } from '~/components/UserSettings/hooks';

/** The user settings key each customizable landing page saves its hidden sections under. */
export type LandingSettingKey = 'modelsLanding' | 'musicLanding';

/**
 * The sections of a landing page this viewer hid from its gear. Signed out, none. Until the
 * settings resolve no section shows, so a hidden one is never fetched first.
 */
export function useHiddenPageSections<S extends string>(
  settingKey: LandingSettingKey,
  sections: readonly S[]
) {
  const { settings, isResolved } = useCurrentUserSettingsState();
  const hidden: readonly string[] = settings?.[settingKey]?.hidden ?? [];
  return {
    isResolved,
    isShown: (section: S) => isResolved && !hidden.includes(section),
    allHidden: isResolved && sections.every((section) => hidden.includes(section)),
  };
}
