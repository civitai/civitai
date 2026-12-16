import {
  Button,
  Center,
  Chip,
  CloseButton,
  Group,
  Loader,
  Stack,
  Text,
  TextInput,
  Title,
} from '@mantine/core';
import { useDebouncedValue } from '@mantine/hooks';
import { IconChevronLeft, IconPencil, IconSearch } from '@tabler/icons-react';
import { useState } from 'react';
import { FolderPrivacyBadges } from '~/components/Profile/Folders/FolderPrivacyBadges';
import { useRouter } from 'next/router';
import { NotFound } from '~/components/AppLayout/NotFound';
import { Page } from '~/components/AppLayout/Page';
import { useQueryArticles } from '~/components/Article/article.utils';
import { useBrowsingLevelDebounced } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { ArticlesInfinite } from '~/components/Article/Infinite/ArticlesInfinite';
import { ArticleCard } from '~/components/Cards/ArticleCard';
import { ImageCard } from '~/components/Cards/ImageCard';
import { ImpressionSentinel } from '~/components/TrackView/ImpressionSentinel';
import { ModelCard } from '~/components/Cards/ModelCard';
import { useQueryImages } from '~/components/Image/image.utils';
import ImagesInfinite from '~/components/Image/Infinite/ImagesInfinite';
import { ImagesProvider } from '~/components/Image/Providers/ImagesProvider';
import { IsClient } from '~/components/IsClient/IsClient';
import { MasonryContainer } from '~/components/MasonryColumns/MasonryContainer';
import { MasonryProvider } from '~/components/MasonryColumns/MasonryProvider';
import { ModelsInfinite } from '~/components/Model/Infinite/ModelsInfinite';
import { useQueryModels } from '~/components/Model/model.utils';
import { NextLink } from '~/components/NextLink/NextLink';
import PostsInfinite from '~/components/Post/Infinite/PostsInfinite';
import { useQueryPosts } from '~/components/Post/post.utils';
import { FolderPostCard } from '~/components/Profile/Folders/FolderPostCard';
import { openFolderEditModal } from '~/components/Dialog/triggers/folder-edit';
import { folderUrl } from '~/components/Profile/Folders/folder.utils';
import { folderPreviewLimit } from '~/components/Profile/Folders/folder-preview';
import { FolderPreviewGroup } from '~/components/Profile/Folders/FolderPreviewGroup';
import { FolderSearchResults } from '~/components/Profile/Folders/FolderSearchResults';
import { UserProfileLayout } from '~/components/Profile/ProfileLayout2';
import { constants } from '~/server/common/constants';
import { ArticleSort, ImageSort, ModelSort, PostSort } from '~/server/common/enums';
import { getUserBannedAtByUsername } from '~/server/services/user-banned-at.service';
import { createServerSideProps } from '~/server/utils/server-side-helpers';
import { prefetchHiddenPreferencesForSsr } from '~/server/trpc/feed-go-ssr-prefetch';
import { CollectionReadConfiguration, MetricTimeframe } from '~/shared/utils/prisma/enums';
import { trpc } from '~/utils/trpc';

export const getServerSideProps = createServerSideProps({
  useSSG: true,
  resolver: async ({ ctx, features, ssg, session }) => {
    if (!features?.profileRedesign || !features?.profileFolders) return { notFound: true };

    const username = ctx.query.username as string;
    const user = await getUserBannedAtByUsername(username);
    if (user?.bannedAt) return { redirect: { destination: `/user/${username}`, permanent: false } };

    await Promise.all([
      ssg?.userProfile.get.prefetch({ username }),
      ssg?.userProfile.overview.prefetch({ username }),
      // The layout's header filters its cover through these, so without them no cover is rendered.
      prefetchHiddenPreferencesForSsr({ ssg, req: ctx.req, session, features }),
    ]);
  },
});

// Folder search covers these types; posts aren't searchable yet.
type ItemType = 'Model' | 'Image' | 'Article';
type View = 'all' | 'models' | 'images' | 'articles' | 'posts';
const views: {
  value: View;
  label: string;
  count: 'Model' | 'Image' | 'Article' | 'Post' | 'total';
}[] = [
  { value: 'all', label: 'All', count: 'total' },
  { value: 'models', label: 'Models', count: 'Model' },
  { value: 'images', label: 'Images & videos', count: 'Image' },
  { value: 'articles', label: 'Articles', count: 'Article' },
  { value: 'posts', label: 'Posts', count: 'Post' },
];

function UserFolderPage() {
  const router = useRouter();
  const username = (router.query.username as string) ?? '';
  const folderId = Number(router.query.folderId);
  const view = (views.find((v) => v.value === router.query.type)?.value ?? 'all') as View;
  const setView = (next: View) =>
    router.replace(
      { query: { ...router.query, type: next === 'all' ? undefined : next } },
      undefined,
      { shallow: true, scroll: false }
    );

  const [search, setSearch] = useState('');
  const [query] = useDebouncedValue(search.trim(), 300);

  const { data: user, isLoading } = trpc.userProfile.get.useQuery(
    { username },
    { enabled: !!username }
  );
  const browsingLevel = useBrowsingLevelDebounced();
  const {
    data: folder,
    isLoading: folderLoading,
    error,
  } = trpc.profileFolders.get.useQuery(
    { userId: user?.id ?? 0, folderId, browsingLevel },
    { enabled: !!user && Number.isInteger(folderId) && folderId > 0, retry: false }
  );

  if (!username || !Number.isInteger(folderId) || folderId <= 0) return <NotFound />;
  if (isLoading || (user && folderLoading && !error))
    return (
      <Center mt="md">
        <Loader />
      </Center>
    );
  if (!user || !folder) return <NotFound />;

  const profileUser = { id: user.id, username: user.username ?? username };
  const viewCount = views.find((v) => v.value === view)?.count ?? 'total';
  const searchTypes: ItemType[] =
    viewCount === 'total' ? ['Model', 'Image', 'Article'] : viewCount === 'Post' ? [] : [viewCount];

  return (
    <Stack gap="md" py="md">
      <Group gap="sm" wrap="nowrap" align="center">
        <Button
          component={NextLink}
          href={folderUrl(profileUser.username)}
          variant="default"
          radius="xl"
          size="compact-md"
          leftSection={<IconChevronLeft size={16} />}
        >
          All folders
        </Button>
        <Title order={2} lineClamp={1} className="min-w-0 flex-1" c="var(--mantine-color-bright)">
          {folder.name}
        </Title>
        {folder.isOwner && (
          <Button
            variant="default"
            radius="xl"
            leftSection={<IconPencil size={14} />}
            onClick={() => openFolderEditModal({ folder, user: profileUser })}
          >
            Edit folder
          </Button>
        )}
      </Group>
      {(folder.description || folder.read !== CollectionReadConfiguration.Public) && (
        <Group gap="xs">
          <FolderPrivacyBadges read={folder.read} />
          {folder.description && (
            <Text size="sm" c="dimmed">
              {folder.description}
            </Text>
          )}
        </Group>
      )}

      <Group gap="xs" justify="space-between">
        <Group gap="xs">
          {views
            .filter((v) => v.value === 'all' || folder.counts[v.count] > 0)
            .map((v) => (
              <Chip
                key={v.value}
                checked={view === v.value}
                onChange={() => setView(v.value)}
                variant="outline"
                radius="md"
              >
                {v.label} {folder.counts[v.count]}
              </Chip>
            ))}
        </Group>
        {folder.counts.total > 0 && (
          <TextInput
            className="w-full sm:w-64"
            radius="xl"
            placeholder="Search this folder"
            aria-label="Search this folder"
            leftSection={<IconSearch size={16} />}
            rightSection={
              search ? (
                <CloseButton size="sm" aria-label="Clear search" onClick={() => setSearch('')} />
              ) : null
            }
            value={search}
            onChange={(event) => setSearch(event.currentTarget.value)}
          />
        )}
      </Group>

      {folder.counts.total === 0 ? (
        <Text c="dimmed" ta="center" py="xl" data-profile-panel>
          {folder.isOwner
            ? 'This folder is empty. Use Edit folder to add your work.'
            : 'This folder is empty.'}
        </Text>
      ) : (
        <IsClient>
          {query ? (
            <FolderSearchResults
              folderId={folder.id}
              query={query}
              types={searchTypes}
              counts={folder.counts}
            />
          ) : view === 'all' ? (
            <AllView folderId={folder.id} counts={folder.counts} onSeeAll={setView} />
          ) : (
            <MasonryProvider columnWidth={constants.cardSizes.model}>
              <MasonryContainer p={0}>
                {view === 'models' ? (
                  <ModelsInfinite
                    filters={{
                      collectionId: folder.id,
                      sort: ModelSort.Newest,
                      period: MetricTimeframe.AllTime,
                    }}
                    disableStoreFilters
                  />
                ) : view === 'images' ? (
                  <ImagesInfinite
                    filters={{
                      collectionId: folder.id,
                      sort: ImageSort.Newest,
                      period: MetricTimeframe.AllTime,
                    }}
                    collectionId={folder.id}
                    disableStoreFilters
                  />
                ) : view === 'articles' ? (
                  <ArticlesInfinite
                    filters={{
                      collectionId: folder.id,
                      sort: ArticleSort.Newest,
                      period: MetricTimeframe.AllTime,
                    }}
                    disableStoreFilters
                  />
                ) : (
                  <PostsInfinite
                    filters={{
                      collectionId: folder.id,
                      sort: PostSort.Newest,
                      period: MetricTimeframe.AllTime,
                    }}
                    disableStoreFilters
                  />
                )}
              </MasonryContainer>
            </MasonryProvider>
          )}
        </IsClient>
      )}
    </Stack>
  );
}

function AllView({
  folderId,
  counts,
  onSeeAll,
}: {
  folderId: number;
  counts: { Model: number; Image: number; Article: number; Post: number };
  onSeeAll: (view: View) => void;
}) {
  const models = useQueryModels(
    {
      collectionId: folderId,
      sort: ModelSort.Newest,
      period: MetricTimeframe.AllTime,
      limit: folderPreviewLimit,
    },
    { enabled: counts.Model > 0 }
  );
  const images = useQueryImages(
    {
      collectionId: folderId,
      sort: ImageSort.Newest,
      period: MetricTimeframe.AllTime,
      limit: folderPreviewLimit,
      withMeta: false,
      include: ['cosmetics'],
    },
    { enabled: counts.Image > 0 }
  );
  const articles = useQueryArticles(
    {
      collectionId: folderId,
      sort: ArticleSort.Newest,
      period: MetricTimeframe.AllTime,
      limit: folderPreviewLimit,
    },
    { enabled: counts.Article > 0 }
  );
  const posts = useQueryPosts(
    {
      collectionId: folderId,
      sort: PostSort.Newest,
      period: MetricTimeframe.AllTime,
      limit: folderPreviewLimit,
    },
    { enabled: counts.Post > 0 }
  );

  return (
    <Stack gap="xl">
      {counts.Model > 0 && (
        <FolderPreviewGroup
          title="Models"
          count={counts.Model}
          items={models.models}
          loading={models.isLoading}
          onSeeAll={() => onSeeAll('models')}
          render={(shown) => shown.map((model) => <ModelCard key={model.id} data={model} />)}
        />
      )}
      {counts.Image > 0 && (
        <FolderPreviewGroup
          title="Images & videos"
          count={counts.Image}
          items={images.images}
          loading={images.isLoading}
          onSeeAll={() => onSeeAll('images')}
          render={(shown) => (
            <ImagesProvider images={shown}>
              {shown.map((image) => (
                <div key={image.id} className="relative">
                  <ImpressionSentinel impressions={[{ entityType: 'Image', entityId: image.id }]} />
                  <ImageCard data={image} hideCreator />
                </div>
              ))}
            </ImagesProvider>
          )}
        />
      )}
      {counts.Article > 0 && (
        <FolderPreviewGroup
          title="Articles"
          count={counts.Article}
          items={articles.articles}
          loading={articles.isLoading}
          onSeeAll={() => onSeeAll('articles')}
          render={(shown) =>
            shown.map((article) => (
              <ArticleCard key={article.id} data={article} aspectRatio="portrait" />
            ))
          }
        />
      )}
      {counts.Post > 0 && (
        <FolderPreviewGroup
          title="Posts"
          count={counts.Post}
          items={posts.posts}
          loading={posts.isLoading}
          onSeeAll={() => onSeeAll('posts')}
          render={(shown) => shown.map((post) => <FolderPostCard key={post.id} data={post} />)}
        />
      )}
    </Stack>
  );
}

export default Page(UserFolderPage, { getLayout: UserProfileLayout });
