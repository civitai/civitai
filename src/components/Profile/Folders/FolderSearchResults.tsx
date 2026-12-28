import { Button, Center, Group, Loader, Stack, Text } from '@mantine/core';
import { useEffect, useMemo, useState } from 'react';
import { useQueryArticles } from '~/components/Article/article.utils';
import { ArticleCard } from '~/components/Cards/ArticleCard';
import { ImageCard } from '~/components/Cards/ImageCard';
import { ModelCard } from '~/components/Cards/ModelCard';
import { useQueryImages } from '~/components/Image/image.utils';
import { ImagesProvider } from '~/components/Image/Providers/ImagesProvider';
import { useQueryModels } from '~/components/Model/model.utils';
import {
  folderSearchImagePages,
  folderSearchPageSize,
  folderSearchTerms,
  matchesFolderSearch,
  shouldLoadNextPage,
} from '~/components/Profile/Folders/folder-search';
import { folderGridStyle } from '~/components/Profile/Folders/FolderPreviewGroup';
import { ImpressionSentinel } from '~/components/TrackView/ImpressionSentinel';
import { ArticleSort, ImageSort, ModelSort } from '~/server/common/enums';
import { MetricTimeframe } from '~/shared/utils/prisma/enums';

type FolderItemType = 'Model' | 'Image' | 'Article';

/**
 * A folder's items of the given types that match `query`. Models and articles use the feeds' own
 * name/title match; images have none scoped to a collection, so they are paged in and matched here.
 */
export function FolderSearchResults({
  folderId,
  query,
  types,
  counts,
}: {
  folderId: number;
  query: string;
  types: FolderItemType[];
  counts: Record<FolderItemType, number>;
}) {
  const searches = (type: FolderItemType) => types.includes(type) && counts[type] > 0;
  const common = {
    collectionId: folderId,
    period: MetricTimeframe.AllTime,
    limit: folderSearchPageSize,
  };

  const models = useQueryModels(
    { ...common, sort: ModelSort.Newest, query },
    { enabled: searches('Model') }
  );
  const articles = useQueryArticles(
    { ...common, sort: ArticleSort.Newest, query },
    { enabled: searches('Article') }
  );
  const images = useQueryImages(
    { ...common, sort: ImageSort.Newest, withMeta: false, include: ['cosmetics', 'tags'] },
    { enabled: searches('Image') }
  );

  const [imagePages, setImagePages] = useState(folderSearchImagePages);
  const imagePagesLoaded = images.data?.pages.length ?? 0;
  const { hasNextPage, isFetching, isError, fetchNextPage } = images;
  useEffect(() => {
    if (
      shouldLoadNextPage({
        hasNextPage,
        isFetching,
        isError,
        pagesLoaded: imagePagesLoaded,
        maxPages: imagePages,
      })
    )
      fetchNextPage();
  }, [hasNextPage, isFetching, isError, imagePagesLoaded, imagePages, fetchNextPage]);

  const terms = useMemo(() => folderSearchTerms(query), [query]);
  const matchedImages = useMemo(
    () =>
      images.images.filter((image) =>
        matchesFolderSearch(terms, [
          image.name,
          image.user.username,
          ...(image.tags?.map((tag) => tag.name) ?? []),
        ])
      ),
    [images.images, terms]
  );

  const imagesSearching =
    searches('Image') &&
    (images.isLoading || (hasNextPage && !isError && imagePagesLoaded < imagePages));
  const loading =
    (searches('Model') && models.isLoading) ||
    (searches('Article') && articles.isLoading) ||
    imagesSearching;
  const failed =
    (searches('Model') && models.isError) ||
    (searches('Article') && articles.isError) ||
    (searches('Image') && isError);
  const found = models.models.length + matchedImages.length + articles.articles.length;
  const imagesHidden = searches('Image') && !imagesSearching && images.images.length < counts.Image;

  return (
    <Stack gap="xl">
      {models.models.length > 0 && (
        <SearchGroup
          title="Models"
          count={models.models.length}
          more={models.hasNextPage}
          loadingMore={models.isFetchingNextPage}
          onMore={() => models.fetchNextPage()}
        >
          {models.models.map((model) => (
            <ModelCard key={model.id} data={model} />
          ))}
        </SearchGroup>
      )}
      {matchedImages.length > 0 && (
        <SearchGroup title="Images & videos" count={matchedImages.length}>
          <ImagesProvider images={matchedImages}>
            {matchedImages.map((image) => (
              <div key={image.id} className="relative">
                <ImpressionSentinel impressions={[{ entityType: 'Image', entityId: image.id }]} />
                <ImageCard data={image} hideCreator />
              </div>
            ))}
          </ImagesProvider>
        </SearchGroup>
      )}
      {searches('Image') && !imagesSearching && hasNextPage && !isError && (
        <Group gap="xs" justify="center">
          <Text size="sm" c="dimmed">
            Searched the newest {imagePagesLoaded * folderSearchPageSize} images and videos.
          </Text>
          <Button
            variant="subtle"
            size="compact-sm"
            onClick={() => setImagePages((pages) => pages + folderSearchImagePages)}
          >
            Search older ones
          </Button>
        </Group>
      )}
      {articles.articles.length > 0 && (
        <SearchGroup
          title="Articles"
          count={articles.articles.length}
          more={articles.hasNextPage}
          loadingMore={articles.isFetchingNextPage}
          onMore={() => articles.fetchNextPage()}
        >
          {articles.articles.map((article) => (
            <ArticleCard key={article.id} data={article} aspectRatio="portrait" />
          ))}
        </SearchGroup>
      )}
      {loading ? (
        <Center py="md">
          <Loader size="sm" />
        </Center>
      ) : failed ? (
        <Text c="dimmed" ta="center" py="xl">
          Part of this folder couldn&rsquo;t be searched. Try again in a moment.
        </Text>
      ) : (
        found === 0 && (
          <Text c="dimmed" ta="center" py="xl">
            Nothing in this folder matches &ldquo;{query}&rdquo;.
            {imagesHidden && ' Some items are hidden by your browsing settings.'}
          </Text>
        )
      )}
    </Stack>
  );
}

function SearchGroup({
  title,
  count,
  more,
  loadingMore,
  onMore,
  children,
}: {
  title: string;
  count: number;
  more?: boolean;
  loadingMore?: boolean;
  onMore?: () => void;
  children: React.ReactNode;
}) {
  return (
    <Stack gap="xs">
      <Text fw={700} size="lg" c="var(--mantine-color-bright)">
        {title} {more ? `${count}+` : count}
      </Text>
      <div style={folderGridStyle}>{children}</div>
      {more && (
        <Center>
          <Button variant="subtle" size="compact-sm" loading={loadingMore} onClick={onMore}>
            Show more
          </Button>
        </Center>
      )}
    </Stack>
  );
}
