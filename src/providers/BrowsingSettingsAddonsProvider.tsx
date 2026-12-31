import { createContext, useContext, useMemo } from 'react';
import { useBrowsingLevelDebounced } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { BROWSING_LEVEL_FALLBACK } from '~/components/BrowsingLevel/resolve-browsing-level';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useShellSeedsPending } from '~/providers/AppProvider';
import type { BrowsingSettingsAddon } from '~/shared/constants/browsing-settings-addons';
import {
  DEFAULT_BROWSING_SETTINGS_ADDONS,
  resolveBrowsingSettingsAddons,
} from '~/shared/constants/browsing-settings-addons';
import { trpc } from '~/utils/trpc';

const BrowsingSettingsAddonsCtx = createContext<{
  isLoading: boolean;
  /**
   * The debounced level `settings` were resolved at. A filter pairing a level with these addons
   * must read this one: a second debounce of the same level fires on its own timer, and the
   * render between the two pairs the new level with the old addons.
   */
  browsingLevel: number;
  settings: NonNullable<Omit<BrowsingSettingsAddon, 'type' | 'nsfwLevels'>>;
}>({
  settings: {
    disableMinor: false,
    disablePoi: false,
    excludedTagIds: [],
    excludedFooterLinks: [],
    generationDefaultValues: {},
    generationMinValues: {},
  },
  browsingLevel: BROWSING_LEVEL_FALLBACK,
  isLoading: true,
});

export type useBrowsingSettingsAddonsReturn = ReturnType<typeof useBrowsingSettingsAddons>;
export const useBrowsingSettingsAddons = () => {
  const context = useContext(BrowsingSettingsAddonsCtx);
  return context;
};
export const BrowsingSettingsAddonsProvider = ({
  children,
  initialData,
}: {
  children: React.ReactNode;
  // SSR-seeded global addon list. Sharing the query key, only the outermost
  // provider needs it — nested mounts read the primed cache without refetching.
  initialData?: BrowsingSettingsAddon[];
}) => {
  // On a shell boot the page data seeds it (`seedShellCaches`), as the bootstrap seeds a full
  // render's; held, it still reads as loading.
  const held = useShellSeedsPending();
  const { data = DEFAULT_BROWSING_SETTINGS_ADDONS, isLoading: fetching } =
    trpc.system.getBrowsingSettingAddons.useQuery(undefined, {
      gcTime: Infinity,
      staleTime: Infinity,
      initialData,
      enabled: !held,
    });
  const isLoading = fetching || held;
  const currentUser = useCurrentUser();
  const browsingLevel = useBrowsingLevelDebounced();

  const settings = useMemo(
    () =>
      resolveBrowsingSettingsAddons(data, browsingLevel, {
        isModerator: currentUser?.isModerator,
      }),
    [browsingLevel, data, currentUser?.isModerator]
  );

  return (
    <BrowsingSettingsAddonsCtx.Provider
      value={{
        isLoading,
        browsingLevel,
        settings,
      }}
    >
      {children}
    </BrowsingSettingsAddonsCtx.Provider>
  );
};
