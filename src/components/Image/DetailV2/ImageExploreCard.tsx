import { Anchor, Text } from '@mantine/core';
import { IconCompass } from '@tabler/icons-react';
import { useMemo } from 'react';
import { useViewerBrowsingLevelDebounced } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { AspectRatioImageCard } from '~/components/CardTemplates/AspectRatioImageCard';
import { useApplyHiddenPreferences } from '~/components/HiddenPreferences/useApplyHiddenPreferences';
import { useImageSidebarEvent } from '~/components/Image/DetailV2/ImageSidebarEvents';
import { TabbedCollapsibleCard } from '~/components/Image/DetailV2/TabbedCollapsibleCard';
import { NextLink } from '~/components/NextLink/NextLink';
import {
  RemixGalleryBody,
  RemixGalleryManageActions,
  useRemixGalleryVisibility,
} from '~/components/RemixGallery/RemixGalleryCard';
import { SearchBrowsingScope } from '~/components/Search/SearchBrowsingScope';
import { useFeedBrowsingLevel } from '~/components/BrowsingLevel/useFeedBrowsingLevel';
import { SimilarImagesGrid } from '~/components/Image/SimilarImagesHoverCard';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { useFiltersContext } from '~/providers/FiltersProvider';
import type { MediaType } from '~/shared/utils/prisma/enums';
import { isMoreLikeThisAnchor, type MoreLikeThisAnchor } from '~/shared/utils/more-like-this';
import { abbreviateNumber } from '~/utils/number-helpers';
import { trpc } from '~/utils/trpc';

/** The storage key of the "More like this" card's fold and tab. */
export const EXPLORE_CARD_KEY = 'explore';

/**
 * "More like this": similar images, the public collections holding this image and its remix gallery,
 * as tabs. All list other people's content, so they follow the viewer's own level and addons rather
 * than the host image's rating. The card is hidden when no tab has anything to show.
 */
type ExploreCardProps = {
  imageId: number;
  isSong: boolean;
  /** The image, for whether Similar can search from it. */
  anchor: MoreLikeThisAnchor & { type: MediaType | `${MediaType}` };
};

export function ImageExploreCard(props: ExploreCardProps) {
  return (
    <SearchBrowsingScope>
      <ExploreCard {...props} />
    </SearchBrowsingScope>
  );
}

function ExploreCard({ imageId, isSong, anchor }: ExploreCardProps) {
  const sendSidebarEvent = useImageSidebarEvent();
  const features = useFeatureFlags();
  const currentUser = useCurrentUser();
  const browsingLevel = useViewerBrowsingLevelDebounced();
  const { data } = trpc.collection.getPublicByImage.useQuery({ imageId, browsingLevel });
  // Drops a row for its level, a hidden owner, or a cover that is hidden, POI or minor; a cover
  // with a hidden tag is dropped and the row kept. The cover is the only image a row has.
  const rows = useMemo(() => (data ?? []).map((row) => ({ ...row, images: [] })), [data]);
  const { items: kept } = useApplyHiddenPreferences({
    type: 'collections',
    data: rows,
    showImageless: true,
  });
  const keptById = new Map(kept.map((row) => [row.id, row]));
  const collections = (data ?? [])
    .filter((row) => keptById.has(row.id))
    .map((row) => ({ ...row, image: keptById.get(row.id)?.images?.length ? row.image : null }));
  const remix = useRemixGalleryVisibility(imageId);
  const remixVisibility = isSong ? undefined : remix.visibility;

  // A failed read has no data, so it hides only this tab.
  const hasCollections = collections.length > 0;

  return (
    <TabbedCollapsibleCard
      title="More like this"
      icon={<IconCompass />}
      storageKey={EXPLORE_CARD_KEY}
      defaultTab={hasCollections ? 'collections' : 'remixes'}
      onToggle={(open) => sendSidebarEvent('explore', open ? 'open' : 'close')}
      onTabChange={(tab) => sendSidebarEvent('explore', 'tab', { tab })}
      tabs={[
        {
          value: 'similar',
          label: 'Similar',
          // Only on a click: the search never runs on page load.
          remember: false,
          // Moderators only until the search owner signs off on its load (as image.getSimilar).
          hidden: !(
            features.imageDetailSidebarV2 &&
            currentUser?.isModerator &&
            isMoreLikeThisAnchor(anchor)
          ),
          content: (
            <SimilarTab
              imageId={imageId}
              onTileClick={(targetId) =>
                sendSidebarEvent('explore', 'click', { tab: 'similar', targetId })
              }
            />
          ),
        },
        {
          value: 'collections',
          label: 'In collections',
          hidden: !hasCollections,
          content: (
            <div className="flex flex-col gap-2 pt-3">
              {collections.map((collection) => (
                <NextLink
                  key={collection.id}
                  href={`/collections/${collection.id}`}
                  className="flex items-center gap-3 rounded-md p-1 hover:bg-gray-1 dark:hover:bg-dark-5"
                  onClick={() =>
                    sendSidebarEvent('explore', 'click', {
                      tab: 'collections',
                      targetId: collection.id,
                    })
                  }
                >
                  <div className="size-12 shrink-0 overflow-hidden rounded-md bg-gray-1 dark:bg-dark-5">
                    {collection.image && (
                      <AspectRatioImageCard
                        aspectRatio="square"
                        image={collection.image}
                        hideLevelBadge
                        explain={false}
                      />
                    )}
                  </div>
                  <div className="min-w-0">
                    <Text size="sm" fw={600} truncate>
                      {collection.name}
                    </Text>
                    <Text size="xs" c="dimmed" truncate>
                      {collection.user.username ? `by ${collection.user.username} · ` : ''}
                      {abbreviateNumber(collection.itemCount)}{' '}
                      {collection.itemCount === 1 ? 'item' : 'items'}
                    </Text>
                  </div>
                </NextLink>
              ))}
            </div>
          ),
        },
        {
          value: 'remixes',
          label: 'Remixes',
          hidden: !remixVisibility,
          actions: remixVisibility && (
            <RemixGalleryManageActions imageId={imageId} visibility={remixVisibility} />
          ),
          content: remixVisibility && (
            <div className="flex flex-col gap-3 pt-3">
              <RemixGalleryBody
                imageId={imageId}
                visibility={remixVisibility}
                browsingLevel={remix.browsingLevel}
              />
            </div>
          ),
        },
      ]}
    />
  );
}

function SimilarTab({
  imageId,
  onTileClick,
}: {
  imageId: number;
  onTileClick: (imageId: number) => void;
}) {
  const features = useFeatureFlags();
  // As the feed's hover card computes it: the viewer's level with the domain's feed cap.
  const browsingLevel = useFeedBrowsingLevel(
    useFiltersContext((state) => state.images.includePG13)
  );
  const { data, isPending, error, refetch } = trpc.image.getSimilar.useQuery(
    { imageId, browsingLevel },
    { retry: false, refetchOnWindowFocus: false }
  );
  // The viewer's search rate limit: a pause, not a failure.
  const busy = error?.data?.code === 'TOO_MANY_REQUESTS';

  return (
    <div className="flex flex-col gap-3 pt-3">
      {busy ? (
        <Text size="sm" c="dimmed">
          Too many searches just now. Try again in a minute.
        </Text>
      ) : (
        <SimilarImagesGrid
          items={data}
          isPending={isPending}
          isError={!!error}
          refetch={() => void refetch()}
          columns={4}
          onTileClick={onTileClick}
        />
      )}
      {/* That page also needs `moreLikeThis`: without it the link would open a refusal. */}
      {features.imageSearch && features.moreLikeThis && (
        <Anchor component={NextLink} href={`/search/images?similarTo=${imageId}`} size="sm">
          Search all similar
        </Anchor>
      )}
    </div>
  );
}
