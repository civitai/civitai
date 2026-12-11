import { Menu } from '~/components/MantineOverlays';
import { keepPreviousData } from '@tanstack/react-query';
import { IconFlame, IconHistory, IconHistoryOff, IconSparkles } from '@tabler/icons-react';
import { useBrowsingLevelDebounced } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { ModelCardContextProvider, useModelSaleBadges } from '~/components/Cards/ModelCardContext';
import { useApplyHiddenPreferences } from '~/components/HiddenPreferences/useApplyHiddenPreferences';
import { ModelContextMenuProvider } from '~/components/Model/Actions/ModelCardContextMenu';
import { LandingShelf, LandingShelfSkeleton } from '~/components/Model/Landing/LandingShelf';
import { SpotlightCardsOrFallback } from '~/components/Landing/SpotlightCards';
import { LandingSpotlight } from '~/components/Model/Landing/LandingSpotlight';
import { useHiddenLandingSections } from '~/components/Model/Landing/useHiddenLandingSections';
import type { UseQueryModelReturn } from '~/components/Model/model.utils';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { useIsClient } from '~/providers/IsClientProvider';
import {
  clearRecentModels,
  removeRecentModel,
  useRecentModelsStore,
} from '~/store/recent-models.store';
import { trpc } from '~/utils/trpc';
import type { RouterOutput } from '~/types/router';

const iconProps = { size: 22, stroke: 2, className: 'max-sm:size-[18px]' };

// @ai: open product decision: a model may repeat across shelves and the feed; accepted while mod-only.
/** For you waits for `feedLoaded`, so it never competes with the feed's first page. */
export function ModelsLanding({ feedLoaded }: { feedLoaded: boolean }) {
  const browsingLevel = useBrowsingLevelDebounced();
  const features = useFeatureFlags();
  const currentUser = useCurrentUser();
  const isClient = useIsClient();
  const storedIds = useRecentModelsStore((state) => state.ids);
  const { isShown } = useHiddenLandingSections();
  // The store is read from localStorage, which the server render never sees.
  const recentIds = isClient && isShown('recent') ? storedIds : [];

  const landing = trpc.model.getLanding.useQuery(
    { browsingLevel },
    { enabled: isShown('featured') || isShown('hot') }
  );
  const forYou = trpc.model.getForYouShelf.useQuery(
    { browsingLevel },
    { enabled: !!currentUser && feedLoaded && isShown('forYou') }
  );
  const recent = trpc.model.getRecentShelf.useQuery(
    { ids: recentIds, browsingLevel },
    { enabled: recentIds.length > 0, placeholderData: keepPreviousData }
  );

  const hot = useVisibleModels(isShown('hot') ? landing.data?.hot : undefined);
  const forYouModels = useVisibleModels(isShown('forYou') ? forYou.data : undefined);
  const recentModels = useVisibleModels(recent.data).filter((model) =>
    recentIds.includes(model.id)
  );
  const salesByModelId = useModelSaleBadges(
    [...hot, ...forYouModels, ...recentModels].map((model) => model.id)
  );

  return (
    <ModelCardContextProvider salesByModelId={salesByModelId} hasSaleProvider>
      <div className="flex flex-col gap-11 max-sm:gap-8">
        {/* No skeleton: the hero is often empty, and a placeholder that collapses shifts the page. */}
        {isShown('featured') && (
          <SpotlightCardsOrFallback
            surface="Models"
            fallback={
              <LandingSpotlight
                items={landing.data?.spotlight ?? []}
                canGenerate={features.imageGeneration}
              />
            }
          />
        )}
        {!isShown('hot') ? null : landing.isLoading ? (
          <LandingShelfSkeleton icon={<IconFlame {...iconProps} />} title="Hot" />
        ) : hot.length ? (
          <LandingShelf icon={<IconFlame {...iconProps} />} title="Hot" models={hot} />
        ) : null}
        {forYouModels.length > 0 && (
          <LandingShelf
            icon={<IconSparkles {...iconProps} />}
            title="For you"
            subtitle="Picked from what you use and like"
            models={forYouModels}
          />
        )}
        {recentModels.length > 0 && (
          <ModelContextMenuProvider setMenuItems={withRemoveFromRecent}>
            <LandingShelf
              icon={<IconHistory {...iconProps} />}
              title="Recently viewed"
              action={
                <button
                  type="button"
                  onClick={clearRecentModels}
                  className="min-h-6 text-sm font-semibold text-blue-7 hover:underline max-sm:text-[13px] dark:text-blue-3"
                >
                  Clear all
                </button>
              }
              models={recentModels}
            />
          </ModelContextMenuProvider>
        )}
      </div>
    </ModelCardContextProvider>
  );
}

type LandingModels = RouterOutput['model']['getRecentShelf'];

function useVisibleModels(data: LandingModels | undefined) {
  const { items, loadingPreferences } = useApplyHiddenPreferences({ type: 'models', data });
  return loadingPreferences ? [] : items;
}

function withRemoveFromRecent(
  data: UseQueryModelReturn[number],
  items: { key: string; component: React.ReactNode }[]
) {
  return [
    {
      key: 'remove-from-recently-viewed',
      component: (
        <Menu.Item
          key="remove-from-recently-viewed"
          leftSection={<IconHistoryOff size={14} stroke={1.5} />}
          onClick={(e: React.MouseEvent) => {
            e.preventDefault();
            e.stopPropagation();
            removeRecentModel(data.id);
          }}
        >
          Remove from recently viewed
        </Menu.Item>
      ),
    },
    ...(items.length
      ? [
          {
            key: 'remove-from-recently-viewed-divider',
            component: <Menu.Divider key="remove-from-recently-viewed-divider" />,
          },
        ]
      : []),
    ...items,
  ];
}
