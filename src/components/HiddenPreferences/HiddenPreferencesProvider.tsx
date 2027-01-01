import type { ReactNode } from 'react';
import { useContext, createContext, useMemo, useDeferredValue } from 'react';
import { useQueryHiddenPreferences } from '~/hooks/hidden-preferences';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useBrowsingSettings } from '~/providers/BrowserSettingsProvider';
import { useBrowsingSettingsAddons } from '~/providers/BrowsingSettingsAddonsProvider';
import {
  buildHiddenPreferencesState,
  type HiddenPreferencesState,
} from '~/components/HiddenPreferences/hidden-preferences-state';

// Built in `./hidden-preferences-state` (pure, importable by server code); re-exported so the
// existing importers are unchanged.
export {
  deriveHiddenUsers,
  deriveModeratedHiddenImages,
  type HiddenPreferencesState,
} from '~/components/HiddenPreferences/hidden-preferences-state';

const HiddenPreferencesContext = createContext<HiddenPreferencesState | null>(null);
export const useHiddenPreferencesContext = () => {
  const context = useContext(HiddenPreferencesContext);
  if (!context)
    throw new Error('useHiddenPreferences can only be used inside HiddenPreferencesProvider');
  return context;
};

export const HiddenPreferencesProvider = ({ children }: { children: ReactNode }) => {
  const { data, isLoading } = useQueryHiddenPreferences();
  const currentUser = useCurrentUser();
  const disableHidden = useBrowsingSettings((x) => x.disableHidden);
  const { settings } = useBrowsingSettingsAddons();

  const hidden = useMemo(
    () =>
      buildHiddenPreferencesState(data, {
        isModerator: !!currentUser?.isModerator,
        disableHidden,
        excludedTagIds: settings?.excludedTagIds,
        hiddenLoading: isLoading,
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [data, isLoading, disableHidden, settings]
  );

  const hiddenDeferred = useDeferredValue(hidden);

  return (
    <HiddenPreferencesContext.Provider value={hiddenDeferred}>
      {children}
    </HiddenPreferencesContext.Provider>
  );
};
