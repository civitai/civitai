import type { AppsStoreFeatureFlags } from '~/shared/utils/app-blocks-access';
import { hasAppsStoreAccess } from '~/shared/utils/app-blocks-access';

type ProfileUser = { bannedAt?: Date | string | null } | null | undefined;

/**
 * Whether `/user/<name>/apps` renders: only to a viewer who can see the app store (the shared
 * `hasAppsStoreAccess`, the same rule as `/apps`), and never on a banned account's profile. The
 * page answers this alone, so a shared link to a developer's Apps page works whatever their count.
 * `user` is absent while the profile loads (and is `null` in the page's SSR check).
 */
export function canOpenProfileApps(features: AppsStoreFeatureFlags, user: ProfileUser): boolean {
  return hasAppsStoreAccess(features) && !user?.bannedAt;
}

/**
 * Whether a profile shows its "Apps" TAB: everything {@link canOpenProfileApps} requires (so the
 * tab never links to a page that 404s), AND the profile has at least one app THIS viewer could
 * find in the store.
 *
 * `appCount` is the profile overview's `storeAppCount` (`userProfile.overview`), which is
 * `getDeveloperTrackRecord`'s `appCount` for the profile's user, counted for THIS viewer after the
 * overview's shared cache (`getStoreAppCountForViewer`): the same store-visible set, for the same
 * viewer, that the tab's grid (`UserAppsGrid`, reading `listAvailable` with `userId`) lists. So
 * the tab shows exactly when its grid would not be empty, with no request of its own.
 * The owner is a viewer like any other: their tab shows when they have a store-visible app, and
 * their drafts, pending and private listings (which the grid does not list either) do not count.
 *
 * `appCount` is `undefined` while the count loads, and `null` when the store is dark for the
 * viewer: both hide the tab, so it appears once the count is known instead of showing and then
 * disappearing on a profile with no apps.
 */
export function canShowProfileAppsTab(
  features: AppsStoreFeatureFlags,
  user: ProfileUser,
  appCount: number | null | undefined
): boolean {
  return canOpenProfileApps(features, user) && (appCount ?? 0) > 0;
}
