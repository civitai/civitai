import { Center, Loader, LoadingOverlay, Stack, Text, ThemeIcon } from '@mantine/core';
import { MetricTimeframe } from '~/shared/utils/prisma/enums';
import { IconCloudOff } from '@tabler/icons-react';
import { isEqual } from 'lodash-es';
import React, { useRef } from 'react';

import { EndOfFeed } from '~/components/EndOfFeed/EndOfFeed';
import { FeedWrapper } from '~/components/Feed/FeedWrapper';
import { InViewLoader } from '~/components/InView/InViewLoader';
import { MasonryColumnsVirtual } from '~/components/MasonryColumns/MasonryColumnsVirtual';
import { MasonryGridVirtual } from '~/components/MasonryColumns/MasonryGridVirtual';
import { PostsCardMemoized } from '~/components/Post/Infinite/PostsCard';
import { usePostFilters, useQueryPosts } from '~/components/Post/post.utils';
import type { PostSort } from '~/server/common/enums';
import { removeEmpty } from '~/utils/object-helpers';

export type PostsInfiniteState = {
  modelId?: number; // not hooked up to service/schema yet
  modelVersionId?: number; // not hooked up to service/schema yet
  tags?: number[];
  username?: string | null;
  userId?: number;
  period?: MetricTimeframe;
  sort?: PostSort;
  collectionId?: number;
  draftOnly?: boolean;
  scheduled?: boolean;
  followed?: boolean;
  pending?: boolean;
  // Text to match in post titles.
  query?: string;
  jumpTo?: string;
};

type PostsInfiniteProps = {
  filters?: PostsInfiniteState;
  showEof?: boolean;
  showAds?: boolean;
  disableStoreFilters?: boolean;
  emptyMessage?: string;
  /** The feed heads its page, so its first row loads first. See `MasonryColumnsVirtual`. */
  firstRowPriority?: boolean;
};

export default function PostsInfinite(props: PostsInfiniteProps) {
  return (
    <FeedWrapper>
      <PostsInfiniteContent {...props} />
    </FeedWrapper>
  );
}

function PostsInfiniteContent({
  filters: filterOverrides = {},
  showEof = false,
  showAds,
  disableStoreFilters,
  emptyMessage,
  firstRowPriority,
}: PostsInfiniteProps) {
  const postFilters = usePostFilters();
  const computedFilters = disableStoreFilters
    ? filterOverrides
    : removeEmpty({ ...postFilters, ...filterOverrides });
  // Stabilize identity so query keys only update on real content change.
  const filtersRef = useRef(computedFilters);
  if (!isEqual(filtersRef.current, computedFilters)) filtersRef.current = computedFilters;
  const filters = filtersRef.current;
  showEof = showEof && filters.period !== MetricTimeframe.AllTime;
  // Masonry places each card in the shortest column, so the server's publish order only
  // survives down a column. A queue has to read left to right, so drafts get the row-major grid.
  const orderedLayout = !!filters.draftOnly;

  const { posts, fetchNextPage, hasNextPage, isRefetching, isFetching } = useQueryPosts(filters, {
    keepPreviousData: true,
  });

  return (
    <>
      {!posts.length && isFetching ? (
        <Center p="xl">
          <Loader />
        </Center>
      ) : !!posts.length ? (
        <div style={{ position: 'relative' }}>
          <LoadingOverlay visible={isRefetching ?? false} zIndex={9} />
          {orderedLayout ? (
            <MasonryGridVirtual
              data={posts}
              render={PostsCardMemoized}
              itemId={(data) => data.id}
              withAds={showAds}
              aspectRatio="square"
              firstRowPriority={firstRowPriority}
            />
          ) : (
            <MasonryColumnsVirtual
              data={posts}
              imageDimensions={(data) => {
                const image = data.images[0];
                const width = image.width ?? 450;
                const height = image.height ?? 450;
                return { width, height };
              }}
              maxItemHeight={600}
              render={PostsCardMemoized}
              itemId={(data) => data.id}
              withAds={showAds}
              firstRowPriority={firstRowPriority}
            />
          )}
          {hasNextPage && (
            <InViewLoader
              loadFn={fetchNextPage}
              loadCondition={!isRefetching}
              style={{ gridColumn: '1/-1' }}
            >
              <Center p="xl" style={{ height: 36 }} mt="md">
                <Loader />
              </Center>
            </InViewLoader>
          )}
          {!hasNextPage && showEof && <EndOfFeed />}
        </div>
      ) : (
        <Stack align="center" py="lg">
          <ThemeIcon size={128} radius={100}>
            <IconCloudOff size={80} />
          </ThemeIcon>
          <Text fz={32} align="center">
            No results found
          </Text>
          <Text align="center">
            {emptyMessage ?? "Try adjusting your search or filters to find what you're looking for"}
          </Text>
        </Stack>
      )}
    </>
  );
}
