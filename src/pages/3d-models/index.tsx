import { Center, Loader, LoadingOverlay, Stack } from '@mantine/core';
import { useRouter } from 'next/router';
import { useMemo } from 'react';
import { Announcements } from '~/components/Announcements/Announcements';
import { FeedLayout } from '~/components/AppLayout/FeedLayout';
import { Page } from '~/components/AppLayout/Page';
import { Model3DCard } from '~/components/Cards/Model3DCard';
import { EndOfFeed } from '~/components/EndOfFeed/EndOfFeed';
import { useApplyHiddenPreferences } from '~/components/HiddenPreferences/useApplyHiddenPreferences';
import { InViewLoader } from '~/components/InView/InViewLoader';
import { useQueryModel3Ds } from '~/components/Model3D/Infinite/model3d-feed';
import { MasonryContainer } from '~/components/MasonryColumns/MasonryContainer';
import { MasonryGridVirtual } from '~/components/MasonryColumns/MasonryGridVirtual';
import { Meta } from '~/components/Meta/Meta';
import { ActiveTagFilter } from '~/components/Tags/ActiveTagFilter';
import { NoContent } from '~/components/NoContent/NoContent';
import { SearchRefusalNotice } from '~/components/Search/SearchRefusalNotice';
import { Model3DSort } from '~/server/schema/model3d.schema';
import { createServerSideProps } from '~/server/utils/server-side-helpers';
import { MetricTimeframe } from '~/shared/utils/prisma/enums';
import { parseNumericStringArray } from '~/utils/query-string-helpers';
import { Model3DFeedFilters } from '~/components/Filters/FeedFilters/Model3DFeedFilters';
import { SubNav2 } from '~/components/AppLayout/SubNav';

/**
 * 3D Models feed page.
 *
 * Flag gating lives in `getServerSideProps` (returns 404 server-side when the
 * flag is off) so unauthorized viewers never see a flash of content.
 *
 * Discovery affordances:
 *   - SortFilter (Newest / Most Downloaded / Highest Rated / Most Liked)
 *   - PeriodFilter (Day / Week / Month / Year / AllTime)
 *   - Animated toggle — filters on the PolyGen `enableAnimation` flag
 *     stored on `Model3D.generationParams`. Rigging used to have its own
 *     toggle but the Meshy API binds rigging to animation (rigging is
 *     required when animation is enabled), so we now expose a single
 *     "Animate" affordance and `toMeshyPolyGenInput` pins
 *     `enableRigging = enableAnimation`.
 *   - Include PG-13 toggle — green-domain, logged-in viewers only; opts the
 *     feed out of the PG-only cap the domain otherwise forces.
 *   - Search — the header bar's `?query=` (flag `semanticModel3DSearch`) swaps
 *     the feed for `semanticModel3DSearch.search`, ranked by match.
 *
 * State lives on the URL (sort / period / tags / animated) so deep links +
 * back/forward retain filter context. Switching any filter resets the
 * infinite-query cursor automatically — TanStack Query re-keys on input.
 */
export const getServerSideProps = createServerSideProps({
  useSession: true,
  resolver: async ({ features }) => {
    if (!features?.model3dFeed) return { notFound: true };
    return { props: {} };
  },
});

const SORT_VALUES = new Set<string>(Object.values(Model3DSort));
const PERIOD_VALUES = new Set<string>(Object.values(MetricTimeframe));

function Model3DsPage() {
  const router = useRouter();
  const { query } = router;

  // ---- URL-backed filter state ------------------------------------------------
  const sort: Model3DSort = useMemo(() => {
    const raw = typeof query.sort === 'string' ? query.sort : undefined;
    return raw && SORT_VALUES.has(raw) ? (raw as Model3DSort) : Model3DSort.Newest;
  }, [query.sort]);

  const period: MetricTimeframe = useMemo(() => {
    const raw = typeof query.period === 'string' ? query.period : undefined;
    return raw && PERIOD_VALUES.has(raw) ? (raw as MetricTimeframe) : MetricTimeframe.AllTime;
  }, [query.period]);

  // Read-only since the category scroller was removed: `?tags=` still filters
  // the feed so existing deep links keep working, but nothing on the page sets it.
  const tagIds = useMemo(
    () => parseNumericStringArray(router.query.tags) ?? [],
    [router.query.tags]
  );

  const animated = query.animated === 'true';
  // Mod/owner-only "unrated" filter — the server ignores it for other viewers.
  const unrated = query.unrated === 'true';
  const includePG13 = query.includePG13 === 'true';
  // `getModel3DsInfinite` clamps Model3D.nsfwLevel to `browsingLevel`, so paging counts are
  // correct; `useApplyHiddenPreferences` adds the viewer's hidden images, users and tags.
  const {
    items: rawItems,
    isLoading,
    isFetching,
    isRefetching,
    hasNextPage,
    fetchNextPage,
    searchFailed,
    serverRefusal,
  } = useQueryModel3Ds({ sort, period, tagIds, animated, unrated, includePG13 });
  const { items, loadingPreferences } = useApplyHiddenPreferences({
    type: 'model3d',
    data: rawItems,
    isRefetching,
  });

  return (
    <>
      <Meta
        title="3D Models | Civitai"
        description="Browse 3D models generated and shared by the Civitai community."
        canonical="/3d-models"
        deIndex
      />

      <MasonryContainer>
        <Stack gap="md">
          <ActiveTagFilter tagIds={tagIds} />
          {isLoading || loadingPreferences ? (
            <Center p="xl">
              <Loader size="xl" />
            </Center>
          ) : items.length ? (
            <div className="relative">
              <LoadingOverlay visible={isRefetching ?? false} zIndex={9} />
              <MasonryGridVirtual
                data={items}
                render={Model3DCard}
                itemId={(x) => x.id}
                empty={<NoContent />}
              />
              {hasNextPage && (
                <InViewLoader
                  loadFn={fetchNextPage}
                  loadCondition={!isFetching}
                  style={{ gridColumn: '1/-1' }}
                >
                  <Center p="xl" style={{ height: 36 }} mt="md">
                    <Loader />
                  </Center>
                </InViewLoader>
              )}
              {!hasNextPage && <EndOfFeed />}
            </div>
          ) : serverRefusal ? (
            <SearchRefusalNotice refusal="policy" refusedBy={serverRefusal.refusedBy} />
          ) : searchFailed ? (
            <NoContent py="lg" message="Search isn't available right now. Try again in a moment." />
          ) : (
            <NoContent py="lg" />
          )}
        </Stack>
      </MasonryContainer>
    </>
  );
}

export default Page(Model3DsPage, {
  InnerLayout: FeedLayout,
  announcements: <Announcements className="mb-3" />,
  subNav: <SubNav2 filters={<Model3DFeedFilters ml="auto" />} />,
});
