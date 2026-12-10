import { Button, Center, Loader, Stack, Text, ThemeIcon, Title } from '@mantine/core';
import { IconCloudOff } from '@tabler/icons-react';
import clsx from 'clsx';
import { useCallback, useMemo, useState } from 'react';
import { useBrowsingLevelDebounced } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import cardClasses from '~/components/Cards/Cards.module.css';
import { useHiddenPreferencesContext } from '~/components/HiddenPreferences/HiddenPreferencesProvider';
import {
  filterPreferences,
  useApplyHiddenPreferences,
} from '~/components/HiddenPreferences/useApplyHiddenPreferences';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useIsMobile } from '~/hooks/useIsMobile';
import { useBrowsingSettingsAddons } from '~/providers/BrowsingSettingsAddonsProvider';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { useIsomorphicLayoutEffect } from '~/hooks/useIsomorphicLayoutEffect';
import { useResizeObserver } from '~/hooks/useResizeObserver';
import { useDebouncer } from '~/utils/debouncer';
import { useResourceSelectContext } from '~/components/ImageGeneration/GenerationForm/ResourceSelectProvider';
import { InViewLoader } from '~/components/InView/InViewLoader';
import { MasonryColumnsVirtual } from '~/components/MasonryColumns/MasonryColumnsVirtual';
import { MasonryProvider } from '~/components/MasonryColumns/MasonryProvider';
import type { TransformedModel } from '~/shared/search/models-transform';
import { trpc } from '~/utils/trpc';
import { HiddenModelsNotice } from './HiddenModelsNotice';
import { ResourceSelectCard } from './ResourceSelectCard';
import {
  selectableVersions,
  needsVersionFilter,
  skipBaseModelForOwnTabs,
} from '~/components/ImageGeneration/GenerationForm/resource-select.types';
import { useResourceSelectInfinite } from './useResourceSelectInfinite';
import { getDisplayName } from '~/utils/string-helpers';
import { isDefined } from '~/utils/type-guards';

const GRID_GAP = 16;
/** Below this a column stops being worth showing, so the count drops instead. */
const MIN_COLUMN_WIDTH = 240;
const MAX_COLUMN_COUNT = 4;
/** Fixed: the virtual list needs row height up front, so the compact row's content must fit it. */
const COMPACT_ROW_HEIGHT = 120;

/**
 * The catalog grid, sized to FILL its pane.
 *
 * `MasonryProvider` holds `columnWidth` fixed and centres whatever it can fit,
 * which is right for the page feeds — they sit in an open page and the leftover
 * becomes margin. In a modal pane that leftover reads as broken padding: at
 * three columns of 278px it is ~150px of dead space. So the column width is
 * derived from the measured pane instead — the count comes from a minimum
 * width, and the columns then divide the space exactly.
 */
function FillingMasonryGrid({
  children,
  maxColumns = MAX_COLUMN_COUNT,
}: {
  children: React.ReactNode;
  maxColumns?: number;
}) {
  const [width, setWidth] = useState(0);
  // Debounced to match MasonryProvider's own 100ms observer. `columnWidth`
  // arrives there as a prop and bypasses that debounce, so an undebounced
  // update here re-lays the grid once per animation frame for the length of a
  // window drag — and the two observers settling at different times briefly
  // disagree about the column count.
  const debounce = useDebouncer(100);
  const ref = useResizeObserver<HTMLDivElement>((entry) => {
    const next = entry.contentRect.width;
    debounce(() => setWidth(next));
  });

  // Measure before paint, as MasonryProvider does. Without this the first paint
  // lays every result into a single MIN_COLUMN_WIDTH column and then relayouts.
  useIsomorphicLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const style = getComputedStyle(node);
    const paddingX = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
    setWidth(node.clientWidth - paddingX);
  }, []);

  const [columnCount, columnWidth] = useMemo(() => {
    if (!width) return [1, MIN_COLUMN_WIDTH];
    const fits = Math.floor((width + GRID_GAP) / (MIN_COLUMN_WIDTH + GRID_GAP));
    const count = Math.min(Math.max(fits, 1), maxColumns);
    return [count, Math.floor((width - (count - 1) * GRID_GAP) / count)];
  }, [width, maxColumns]);

  return (
    <div ref={ref}>
      <MasonryProvider columnWidth={columnWidth} maxColumnCount={columnCount} gap={GRID_GAP}>
        {children}
      </MasonryProvider>
    </div>
  );
}

export function ResourceHitList({ query }: { query: string }) {
  const { canGenerate, resources, selectSource, excludedIds, tab, filters, excludeTurbo } =
    useResourceSelectContext();
  const compact = useIsMobile({ type: 'media' });
  const loadedOnly = filters.loadedOnly;
  const turboOnly = filters.turboOnly;

  const { data: featured } = trpc.model.getFeaturedModels.useQuery(undefined, {
    enabled: tab === 'featured',
  });

  const {
    items,
    coverageNext,
    member,
    isLoading,
    isFetching,
    isFetchingNextPage,
    fetchNextPage,
    hasNextPage,
    isError,
    refetch,
  } = useResourceSelectInfinite({ query });

  const {
    items: models,
    loadingPreferences,
    hiddenByBrowsingLevel,
    hiddenByPreferences,
  } = useApplyHiddenPreferences({
    type: 'models',
    data: items,
  });

  const loading = isLoading || isFetching || loadingPreferences;

  const filterVersions = useCallback(
    (model: TransformedModel) => {
      // Mirror the server query's base-model relaxation so we don't strip every
      // version client-side (e.g. linking a Flux VAE into a Boogu checkpoint).
      // Featured checkpoints span every ecosystem, as the server returns them.
      const skipBaseModel =
        skipBaseModelForOwnTabs(tab, selectSource) ||
        (tab === 'featured' && model.type === 'Checkpoint');
      const modelBaseModels = resources
        .filter((x) => x.type === model.type)
        .flatMap((x) => x.baseModels);

      return selectableVersions(model.versions, {
        canGenerate,
        coverageNext,
        member,
        isCheckpoint: model.type === 'Checkpoint',
        loadedOnly,
        turboOnly,
        excludeTurbo,
        skipBaseModel,
        modelBaseModels,
        excludedIds,
      });
    },
    [
      canGenerate,
      coverageNext,
      member,
      loadedOnly,
      turboOnly,
      excludeTurbo,
      resources,
      excludedIds,
      tab,
      selectSource,
    ]
  );

  const browsingLevel = useBrowsingLevelDebounced();
  const currentUser = useCurrentUser();
  const { canViewNsfw } = useFeatureFlags();
  const { settings: browsingAddons } = useBrowsingSettingsAddons();
  const hiddenPreferences = useHiddenPreferencesContext();

  // Auction winners at positions 1-3 bypass the viewer's own hidden users/tags/models/images,
  // and nothing else: blocks, browsing level, system-hidden tags and the POI/minor rules still
  // apply, through the same filter as the grid below.
  // Filter by resource types AND baseModels to match the current ecosystem's auction.
  const resourceTypes = useMemo(() => resources.map((r) => r.type), [resources]);
  // Per type: an empty list for one type (e.g. Advanced Mode's any-family Checkpoint) must not be
  // narrowed by another type's base models.
  const matchesTypeBaseModel = useCallback(
    (type: string, baseModel: string) =>
      resources.some(
        (r) => r.type === type && (r.baseModels.length === 0 || r.baseModels.includes(baseModel))
      ),
    [resources]
  );
  // A model can be featured in several ecosystems: the first entry in this ecosystem, else the
  // first. The list comes best first (position, or newest version in the collection fallback).
  const featuredVersionIds = useMemo(() => {
    const ids = new Map<number, number>();
    if (tab !== 'featured') return ids;
    const inEcosystem = new Set<number>();
    for (const fm of featured ?? []) {
      if (!fm.modelVersionId || inEcosystem.has(fm.modelId)) continue;
      const matches = matchesTypeBaseModel(fm.type, fm.baseModel);
      if (matches || !ids.has(fm.modelId)) ids.set(fm.modelId, fm.modelVersionId);
      if (matches) inEcosystem.add(fm.modelId);
    }
    return ids;
  }, [tab, featured, matchesTypeBaseModel]);

  const topItems = useMemo(() => {
    if (tab !== 'featured' || !featured?.length) return [];

    // For checkpoints, include all ecosystems so auction winners from any baseModel show.
    const isCheckpointOnly =
      resourceTypes.length > 0 && resourceTypes.every((t) => t === 'Checkpoint');
    const relevantFeatured = featured.filter(
      (fm) =>
        resourceTypes.includes(fm.type) &&
        (isCheckpointOnly || matchesTypeBaseModel(fm.type, fm.baseModel))
    );
    const podiumEntries = relevantFeatured.filter((fm) => fm.position >= 1 && fm.position <= 3);
    const podiumIds = new Set(podiumEntries.map((fm) => fm.modelId));

    const candidates = items
      .filter((model) => podiumIds.has(model.id))
      .map((model) => {
        const versions = filterVersions(model);
        return versions.length ? { ...model, versions } : null;
      })
      .filter(isDefined);

    const { items: visible } = filterPreferences({
      type: 'models',
      data: candidates,
      hiddenPreferences: {
        ...hiddenPreferences,
        hiddenUsers: hiddenPreferences.blockRelations,
        hiddenTags: new Map(),
        hiddenModels: new Map(),
        hiddenImages: new Map(),
      },
      browsingLevel,
      currentUser,
      canViewNsfw,
      poiDisabled: browsingAddons.disablePoi,
      minorDisabled: browsingAddons.disableMinor,
    });

    return (visible as typeof candidates).sort((a, b) => {
      const aPos = relevantFeatured.find((fm) => fm.modelId === a.id)!.position;
      const bPos = relevantFeatured.find((fm) => fm.modelId === b.id)!.position;
      return aPos - bPos;
    });
  }, [
    tab,
    featured,
    items,
    filterVersions,
    resourceTypes,
    matchesTypeBaseModel,
    browsingLevel,
    currentUser,
    canViewNsfw,
    browsingAddons,
    hiddenPreferences,
  ]);

  const topItemIds = useMemo(() => new Set(topItems.map((m) => m.id)), [topItems]);

  const filtered = useMemo(() => {
    if (!needsVersionFilter({ canGenerate, resources, loadedOnly, turboOnly, excludeTurbo }))
      return models;

    const ret = models
      .map((model) => {
        const versions = filterVersions(model);
        if (!versions.length) return null;
        return { ...model, versions };
      })
      .filter(isDefined)
      .filter((model) => model.versions.length > 0);

    if (tab === 'featured') {
      ret.sort((a, b) => {
        const aPos = featured?.find((fm) => fm.modelId === a.id)?.position;
        const bPos = featured?.find((fm) => fm.modelId === b.id)?.position;
        if (!aPos) return 1;
        if (!bPos) return -1;
        return aPos - bPos;
      });
    }

    return ret;
  }, [
    canGenerate,
    loadedOnly,
    turboOnly,
    excludeTurbo,
    featured,
    models,
    resources,
    tab,
    filterVersions,
  ]);

  const renderCard = useCallback(
    ({ data, height }: { data: TransformedModel; height: number }) => (
      <ResourceSelectCard
        data={data}
        height={height}
        selectSource={selectSource}
        coverageNext={coverageNext}
        compact={compact}
        featuredVersionId={featuredVersionIds.get(data.id)}
      />
    ),
    [selectSource, coverageNext, compact, featuredVersionIds]
  );

  if (loading && !filtered.length)
    return (
      <div className="p-3 py-5">
        <Center mt="md">
          <Loader />
        </Center>
      </div>
    );

  // A failed query must never render as "No models found" — that states as fact
  // that no such models exist, which is what sent users hunting for a missing
  // ecosystem when the picker was actually erroring (2026-07-28, and again since).
  if (isError && !filtered.length)
    return (
      <div className="my-20 p-3 py-5">
        <Center>
          <Stack gap="md" align="center" maw={800}>
            <ThemeIcon size={128} radius={100} color="red" style={{ opacity: 0.5 }}>
              <IconCloudOff size={80} />
            </ThemeIcon>
            <Title order={1} className="inline">
              Couldn&rsquo;t load models
            </Title>
            <Text align="center">
              Something went wrong on our end — your models are still there. Try again in a moment.
            </Text>
            <Button onClick={() => refetch()} variant="light">
              Retry
            </Button>
          </Stack>
        </Center>
      </div>
    );

  if (!filtered.length)
    return (
      <div className="my-20 p-3 py-5">
        <Center>
          <Stack gap="md" align="center" maw={800}>
            {hiddenByBrowsingLevel + hiddenByPreferences > 0 && (
              <HiddenModelsNotice
                hiddenByBrowsingLevel={hiddenByBrowsingLevel}
                hiddenByPreferences={hiddenByPreferences}
              />
            )}
            <ThemeIcon size={128} radius={100} style={{ opacity: 0.5 }}>
              <IconCloudOff size={80} />
            </ThemeIcon>
            <Title order={1} className="inline">
              No models found
            </Title>
            <Text align="center">
              We have a bunch of models, but it looks like we couldn&rsquo;t find any matching your
              query.
            </Text>
            {resources.length > 0 && (
              <Text align="center" c="dimmed" size="sm">
                Only showing {[...new Set(resources.map((r) => getDisplayName(r.type)))].join(', ')}{' '}
                compatible with your selected resources. Paste a model link to see why a specific
                model is missing.
              </Text>
            )}
          </Stack>
        </Center>
      </div>
    );

  // Exclude podium items from the main grid
  const restItems = tab === 'featured' ? filtered.filter((m) => !topItemIds.has(m.id)) : filtered;

  return (
    <div className="flex flex-col gap-3 p-3">
      {hiddenByBrowsingLevel + hiddenByPreferences > 0 && (
        <HiddenModelsNotice
          hiddenByBrowsingLevel={hiddenByBrowsingLevel}
          hiddenByPreferences={hiddenByPreferences}
        />
      )}

      {topItems.length > 0 && (
        <div
          className={clsx(
            // `minmax(0,350px)`, not a fixed 350px track: a fixed one is wider
            // than a phone and overflows the pane.
            '!grid grid-cols-[repeat(auto-fit,minmax(0,350px))] justify-center justify-items-center gap-6 p-3'
          )}
        >
          <div className={cardClasses.winnerFirst}>
            <ResourceSelectCard
              data={topItems[0]}
              selectSource={selectSource}
              featuredVersionId={featuredVersionIds.get(topItems[0].id)}
            />
          </div>
          {topItems.length > 1 && (
            <div className={cardClasses.winnerSecond}>
              <ResourceSelectCard
                data={topItems[1]}
                selectSource={selectSource}
                featuredVersionId={featuredVersionIds.get(topItems[1].id)}
              />
            </div>
          )}
          {topItems.length > 2 && (
            <div className={cardClasses.winnerThird}>
              <ResourceSelectCard
                data={topItems[2]}
                selectSource={selectSource}
                featuredVersionId={featuredVersionIds.get(topItems[2].id)}
              />
            </div>
          )}
        </div>
      )}

      <FillingMasonryGrid maxColumns={compact ? 1 : MAX_COLUMN_COUNT}>
        <MasonryColumnsVirtual
          data={restItems}
          render={renderCard}
          imageDimensions={() =>
            compact ? { width: 1, height: 1 } : { width: 450, height: Math.round(450 * (9 / 7)) }
          }
          adjustHeight={({ height }) => (compact ? COMPACT_ROW_HEIGHT : height + 82)}
          itemId={(x) => x.id}
        />
      </FillingMasonryGrid>

      {items.length > 0 && hasNextPage && (
        <InViewLoader loadFn={fetchNextPage} loadCondition={!isFetchingNextPage}>
          <Center style={{ height: 36 }} my="md">
            <Loader />
          </Center>
        </InViewLoader>
      )}
    </div>
  );
}
