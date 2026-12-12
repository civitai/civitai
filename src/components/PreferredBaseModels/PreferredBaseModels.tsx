import { Anchor } from '@mantine/core';
import Link from 'next/link';
import { useMemo } from 'react';
import { create } from 'zustand';
import { FeedFilterNotice } from '~/components/Model/Infinite/FeedFilterNotice';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useBrowsingSettings } from '~/providers/BrowserSettingsProvider';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { resolvePreferredBaseModels } from '~/shared/constants/base-model-lineages';

export const PREFERRED_BASE_MODELS_SETTING_HREF = '/user/account?setting=preferred-base-models';

/** "Show all" lasts for this tab: in memory, so a reload brings the default back. */
const useShowAll = create<{ showAll: boolean }>(() => ({ showAll: false }));
export const showAllBaseModels = () => useShowAll.setState({ showAll: true });
export const resetShowAllBaseModels = () => useShowAll.setState({ showAll: false });

/**
 * The viewer's saved preferred base models as a feed's default Base model filter, or null when
 * there is none to apply. /models and /images apply it only while their own Base model filter is
 * empty and write it nowhere, so any pick there replaces it. Model search instead ticks it into the
 * facet once (`PreferredBaseModelsSearchDefault`), after which it counts as the viewer's own pick.
 */
export function usePreferredBaseModels() {
  const features = useFeatureFlags();
  const currentUser = useCurrentUser();
  const keys = useBrowsingSettings((x) => x.preferredBaseModels);
  const showAll = useShowAll((x) => x.showAll);
  const enabled = !!features.preferredBaseModels && !!currentUser && !showAll;

  return useMemo(() => {
    if (!enabled || !keys.length) return null;
    const resolved = resolvePreferredBaseModels(keys);
    return resolved.baseModels.length ? resolved : null;
  }, [enabled, keys]);
}

export function PreferredBaseModelsNotice({
  labels,
  noun,
  onShowAll = showAllBaseModels,
}: {
  labels: string[];
  noun: 'models' | 'images';
  onShowAll?: () => void;
}) {
  const list = labels.join(', ');
  return (
    <FeedFilterNotice
      onShowAll={onShowAll}
      action={
        <Anchor component={Link} href={PREFERRED_BASE_MODELS_SETTING_HREF} size="sm">
          Change
        </Anchor>
      }
    >
      {noun === 'images'
        ? `Showing images made with ${list}, your preferred base models.`
        : `Showing ${list} models, your preferred base models.`}
    </FeedFilterNotice>
  );
}
