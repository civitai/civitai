import { useEffect, useMemo, useRef } from 'react';
import { useBrowsingLevelDebounced } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { useHiddenPreferencesContext } from '~/components/HiddenPreferences/HiddenPreferencesProvider';
import type { BaseDataTypeMap } from '~/components/HiddenPreferences/filter-preferences';
import {
  filterPreferences,
  withoutViewerHidden,
} from '~/components/HiddenPreferences/filter-preferences';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useBrowsingSettingsAddons } from '~/providers/BrowsingSettingsAddonsProvider';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { emitFeedNoImagesDrop } from '~/utils/faro/feedDrop';

// The filter lives in `./filter-preferences` (pure, importable by server code); re-exported so its
// existing importers are unchanged.
export type { BaseDataTypeMap } from '~/components/HiddenPreferences/filter-preferences';
export { filterPreferences, withoutViewerHidden };

export function useApplyHiddenPreferences<
  T extends keyof BaseDataTypeMap,
  TData extends BaseDataTypeMap[T]
>({
  type,
  data,
  showHidden,
  showImageless,
  disabled,
  isRefetching,
  hiddenImages = [],
  hiddenUsers = [],
  hiddenTags = [],
  browsingLevel: browsingLevelOverride,
  allowLowerLevels,
  ignoreViewerHidden,
}: {
  type: T;
  data?: TData;
  showHidden?: boolean;
  showImageless?: boolean;
  disabled?: boolean;
  isRefetching?: boolean;
  hiddenImages?: number[];
  hiddenUsers?: number[];
  hiddenTags?: number[];
  browsingLevel?: number;
  allowLowerLevels?: boolean;
  /** Set aside the users, images and tags the viewer hid; see `withoutViewerHidden`. */
  ignoreViewerHidden?: boolean;
}) {
  const currentUser = useCurrentUser();
  const previousItemsRef = useRef<any[]>([]);
  const systemBrowsingLevel = useBrowsingLevelDebounced();
  const browsingLevel = browsingLevelOverride ?? systemBrowsingLevel;
  const browsingSettingsAddons = useBrowsingSettingsAddons();
  const features = useFeatureFlags();

  const hiddenPreferences = useHiddenPreferencesContext();

  // We need to stringify the hidden preferences to trigger a re-render when they change.
  const stringified = JSON.stringify([...hiddenImages, ...hiddenUsers, ...hiddenTags]);
  const { items, hidden, feedDrop } = useMemo(() => {
    const preferences = ignoreViewerHidden
      ? withoutViewerHidden(hiddenPreferences, { signedIn: !!currentUser })
      : { ...hiddenPreferences };
    if (hiddenImages.length > 0)
      preferences.hiddenImages = new Map([
        ...preferences.hiddenImages,
        ...hiddenImages.map((id): [number, boolean] => [id, true]),
      ]);
    if (hiddenUsers.length > 0)
      preferences.hiddenUsers = new Map([
        ...preferences.hiddenUsers,
        ...hiddenUsers.map((id): [number, boolean] => [id, true]),
      ]);
    if (hiddenTags.length > 0) {
      preferences.hiddenTags = new Map([
        ...preferences.hiddenTags,
        ...hiddenTags.map((id): [number, boolean] => [id, true]),
      ]);
    }

    const result = filterPreferences({
      type,
      data,
      showHidden,
      showImageless,
      disabled,
      browsingLevel,
      hiddenPreferences: preferences,
      currentUser,
      allowLowerLevels,
      canViewNsfw: features.canViewNsfw,
      poiDisabled: browsingSettingsAddons.settings.disablePoi,
      minorDisabled: browsingSettingsAddons.settings.disableMinor,
    });

    return {
      items: result.items,
      hidden: result.hidden,
      // `filterPreferences` is now PURE — it returns the browsing-level feed-drop metadata
      // for the `case 'models'` path instead of emitting telemetry during render. The emit
      // happens in the effect below (once per commit), not here. Only the models branch
      // carries `feedDrop`; every other branch leaves it undefined.
      feedDrop: 'feedDrop' in result ? result.feedDrop : undefined,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    data,
    hiddenPreferences,
    stringified,
    showHidden,
    disabled,
    browsingLevel,
    ignoreViewerHidden,
  ]);

  // Emit the SILENT browsing-level feed-drop telemetry from a COMMIT effect, not from the
  // render-phase memo above — emitting during render violates React purity (double-fires under
  // StrictMode, fires on discarded concurrent renders). Keyed on the primitive drop-metadata so
  // it fires once per commit when the drop changes, not on every render and never per-model.
  // Gating (`droppedNoImages > 0`), the 0.05 sampling, the event shape, and the never-throws all
  // still live in `emitFeedNoImagesDrop` (feedDrop.ts) — unchanged; only the call site moved.
  const feedDropCount = feedDrop?.droppedNoImages ?? 0;
  const feedDropTotal = feedDrop?.total ?? 0;
  const feedDropBrowsingLevel = feedDrop?.browsingLevel ?? 0;
  useEffect(() => {
    if (feedDropCount > 0) {
      emitFeedNoImagesDrop({
        droppedNoImages: feedDropCount,
        total: feedDropTotal,
        browsingLevel: feedDropBrowsingLevel,
      });
    }
  }, [feedDropCount, feedDropTotal, feedDropBrowsingLevel]);

  // Store current items as previous when not refetching
  // This avoids state updates and potential infinite loops
  useEffect(() => {
    if (!isRefetching) {
      previousItemsRef.current = items;
    }
  }, [items, isRefetching]);

  // We will not be counting `noImages` because the user can't do anything about these.
  const hiddenCount =
    hidden.browsingLevel + hidden.models + hidden.images + hidden.tags + hidden.users;

  return {
    loadingPreferences: hiddenPreferences.hiddenLoading,
    items: (isRefetching ? previousItemsRef.current : items) as TData,
    hiddenCount,
    /** Models the viewer's browsing level hides: the level check on the model plus models left with no image at that level. */
    hiddenByBrowsingLevel: hidden.browsingLevel + hidden.noImagesByLevel,
    /** `hiddenCount` without the level check, so a caller can show the two causes separately. */
    hiddenByPreferences: hiddenCount - hidden.browsingLevel,
  };
}
