import {
  Button,
  Center,
  CloseButton,
  Loader,
  SegmentedControl,
  SimpleGrid,
  Stack,
  Text,
  TextInput,
} from '@mantine/core';
import { useDebouncedValue } from '@mantine/hooks';
import { IconCheck, IconSearch } from '@tabler/icons-react';
import clsx from 'clsx';
import { useState } from 'react';
import { SongCardArt } from '~/components/Cards/SongCardArt';
import { EdgeMedia } from '~/components/EdgeMedia/EdgeMedia';
import { useQueryArticles } from '~/components/Article/article.utils';
import { useQueryImages } from '~/components/Image/image.utils';
import { useQueryModels } from '~/components/Model/model.utils';
import { useQueryPosts } from '~/components/Post/post.utils';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { ArticleSort, ImageSort, ModelSort, PostSort } from '~/server/common/enums';
import { MediaType, MetricTimeframe } from '~/shared/utils/prisma/enums';
import { trpc } from '~/utils/trpc';

type Kind = 'Image' | 'Model' | 'Article' | 'Post';

const kindLabels: Record<Kind, string> = {
  Image: 'Your images',
  Model: 'Your models',
  Article: 'Your articles',
  Post: 'Your posts',
};
type Tile = {
  entityType: Kind;
  entityId: number;
  /** The cover media's own id: a song's cover is read by it. */
  mediaId?: number;
  url?: string;
  type?: MediaType;
  name?: string;
};

/**
 * The owner's own images, models and (where offered) articles and posts, newest first, to add to
 * or take off a list with one tap each, with a search over the kind shown. Full at the limit: the
 * rest are disabled, never swapped in for an older item.
 */
export function ShowcaseOwnItemsPicker<K extends Kind = 'Image' | 'Model'>({
  userId,
  username,
  selected,
  limit,
  onToggle,
  kinds = ['Image', 'Model'] as K[],
  listName = 'showcase',
  fullMessage = `Your showcase is full (${limit}). Remove an item above to add another.`,
}: {
  userId: number;
  username: string;
  selected: { entityType: string; entityId: number }[];
  limit: number;
  onToggle: (item: { entityType: NoInfer<K>; entityId: number }) => void;
  kinds?: K[];
  /** The list the tiles add to, for screen readers: "Add to {listName}: …". */
  listName?: string;
  fullMessage?: string;
}) {
  const [kind, setKind] = useState<Kind>(kinds[0]);
  const [search, setSearch] = useState('');
  const [query] = useDebouncedValue(search.trim(), 300);
  const currentUser = useCurrentUser();
  // getMyImages always answers for the signed-in user, so it serves the owner only.
  const viewerIsOwner = currentUser?.id === userId;
  const myImages = trpc.image.getMyImages.useInfiniteQuery(
    {
      mediaTypes: [MediaType.image, MediaType.video],
      publishedOnly: true,
      limit: 24,
      query: query || undefined,
    },
    {
      enabled: kind === 'Image' && viewerIsOwner,
      getNextPageParam: (lastPage) => lastPage.nextCursor,
      placeholderData: (previous) => previous,
    }
  );
  const images = useQueryImages(
    {
      userId,
      sort: ImageSort.Newest,
      period: MetricTimeframe.AllTime,
      limit: 24,
      withMeta: false,
      notPublished: false,
    },
    { enabled: kind === 'Image' && !viewerIsOwner, applyHiddenPreferences: false }
  );
  const models = useQueryModels(
    {
      username,
      sort: ModelSort.Newest,
      period: MetricTimeframe.AllTime,
      limit: 24,
      query: query || undefined,
    },
    { enabled: kind === 'Model', keepPreviousData: true }
  );
  const articles = useQueryArticles(
    {
      username,
      sort: ArticleSort.Newest,
      period: MetricTimeframe.AllTime,
      limit: 24,
      query: query || undefined,
    },
    { enabled: kind === 'Article', applyHiddenPreferences: false, keepPreviousData: true }
  );
  const posts = useQueryPosts(
    {
      userId,
      sort: PostSort.Newest,
      period: MetricTimeframe.AllTime,
      limit: 24,
      query: query || undefined,
    },
    { enabled: kind === 'Post', keepPreviousData: true }
  );

  const imageQuery = viewerIsOwner ? myImages : images;
  const imageRows = viewerIsOwner
    ? myImages.data?.pages.flatMap((page) => page.items) ?? []
    : images.images;
  const active =
    kind === 'Image' ? imageQuery : kind === 'Model' ? models : kind === 'Post' ? posts : articles;
  const searchable = kind !== 'Image' || viewerIsOwner;
  const tiles: Tile[] =
    kind === 'Post'
      ? posts.posts.map((post) => ({
          entityType: 'Post',
          entityId: post.id,
          mediaId: post.images[0]?.id,
          url: post.images[0]?.url,
          type: post.images[0]?.type as MediaType | undefined,
          name: post.title ?? undefined,
        }))
      : kind === 'Article'
      ? articles.articles.map((article) => ({
          entityType: 'Article',
          entityId: article.id,
          mediaId: article.coverImage?.id,
          url: article.coverImage?.url,
          type: article.coverImage?.type as MediaType | undefined,
          name: article.title,
        }))
      : kind === 'Image'
      ? imageRows.map((image) => ({
          entityType: 'Image',
          entityId: image.id,
          mediaId: image.id,
          url: image.url,
          type: image.type as MediaType,
        }))
      : models.models.map((model) => ({
          entityType: 'Model',
          entityId: model.id,
          mediaId: model.images?.[0]?.id,
          url: model.images?.[0]?.url,
          type: model.images?.[0]?.type as MediaType | undefined,
          name: model.name,
        }));

  const isSelected = (tile: Tile) =>
    selected.some((item) => item.entityType === tile.entityType && item.entityId === tile.entityId);
  const full = selected.length >= limit;

  return (
    <Stack gap="xs">
      {kinds.length > 1 && (
        <SegmentedControl
          size="xs"
          value={kind}
          onChange={(value) => setKind(value as Kind)}
          data={kinds.map((value) => ({ value, label: kindLabels[value] }))}
        />
      )}
      {searchable && (
        <TextInput
          size="xs"
          placeholder={
            kind === 'Image'
              ? 'Search your images by prompt, post title or tag'
              : kind === 'Model'
              ? 'Search your models'
              : kind === 'Post'
              ? 'Search your posts by title'
              : 'Search your articles'
          }
          leftSection={<IconSearch size={14} />}
          rightSection={
            search ? (
              <CloseButton size="sm" aria-label="Clear search" onClick={() => setSearch('')} />
            ) : null
          }
          value={search}
          onChange={(event) => setSearch(event.currentTarget.value)}
        />
      )}
      {full && (
        <Text size="xs" c="dimmed">
          {fullMessage}
        </Text>
      )}
      {active.isLoading ? (
        <Center py="md">
          <Loader size="sm" />
        </Center>
      ) : tiles.length === 0 ? (
        <Text size="sm" c="dimmed" ta="center" py="md">
          {query && searchable
            ? `Nothing of yours matches "${query}".`
            : kind === 'Image'
            ? 'You have no published images yet.'
            : kind === 'Model'
            ? 'You have no models yet.'
            : kind === 'Post'
            ? 'You have no published posts yet.'
            : 'You have no articles yet.'}
        </Text>
      ) : (
        <SimpleGrid cols={{ base: 3, sm: 6 }} spacing={6}>
          {tiles.map((tile) => {
            const chosen = isSelected(tile);
            const disabled = !chosen && full;
            return (
              <button
                key={`${tile.entityType}-${tile.entityId}`}
                type="button"
                disabled={disabled}
                // Tiles come only from the kinds this picker was given.
                onClick={() =>
                  onToggle({ entityType: tile.entityType as K, entityId: tile.entityId })
                }
                aria-pressed={chosen}
                aria-label={
                  `${chosen ? 'Remove from' : 'Add to'} ${listName}: ` +
                  (tile.name ?? `${tile.entityType.toLowerCase()} ${tile.entityId}`)
                }
                className={clsx(
                  'relative aspect-square overflow-hidden rounded-md border-2 bg-gray-2 dark:bg-dark-5',
                  chosen ? 'border-blue-5' : 'border-transparent',
                  disabled ? 'cursor-not-allowed opacity-40' : 'cursor-pointer hover:opacity-90'
                )}
              >
                {/* EdgeMedia would render an audio player here, taking the tile's tap as play/pause. */}
                {tile.type === MediaType.audio && tile.mediaId ? (
                  <SongCardArt
                    songId={tile.mediaId}
                    showCover
                    width={100}
                    iconSize={24}
                    className="size-full"
                    gradient
                  />
                ) : tile.url ? (
                  <EdgeMedia
                    src={tile.url}
                    type={tile.type ?? MediaType.image}
                    width={200}
                    className="size-full object-cover"
                    anim={false}
                  />
                ) : null}
                {tile.name && (
                  <span className="absolute inset-x-0 bottom-0 truncate bg-black/60 px-1 text-left text-[10px] text-white">
                    {tile.name}
                  </span>
                )}
                {chosen && (
                  <span className="absolute right-1 top-1 flex size-5 items-center justify-center rounded-full bg-blue-6 text-white">
                    <IconCheck size={12} />
                  </span>
                )}
              </button>
            );
          })}
        </SimpleGrid>
      )}
      {active.hasNextPage && (
        <Button
          variant="subtle"
          size="compact-sm"
          onClick={() => active.fetchNextPage()}
          loading={active.isFetchingNextPage}
          className="self-center"
        >
          Show more
        </Button>
      )}
    </Stack>
  );
}
