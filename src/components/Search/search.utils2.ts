import { flagifyBrowsingLevel } from '~/shared/constants/browsingLevel.constants';
import type { Hit, TransformItemsMetadata } from 'instantsearch.js';
import { useHits, useInfiniteHits } from 'react-instantsearch';
import { useEffect, useMemo } from 'react';
import {
  applySearchProfilePictures,
  useSearchProfilePictures,
} from '~/components/Search/searchAvatarHydration';
import type { ImpressionEntityType } from '~/server/schema/track.schema';
import { recordSearchFeedHits } from '~/utils/feed-events';
import type { ArticleSearchIndexRecord } from '~/server/search-index/articles.search-index';
import type { BountySearchIndexRecord } from '~/server/search-index/bounties.search-index';
import type { CollectionSearchIndexRecord } from '~/server/search-index/collections.search-index';
import type { ModelSearchIndexRecord } from '~/server/search-index/models.search-index';
import type { UserSearchIndexRecord } from '~/server/search-index/users.search-index';
import type { ImagesInfiniteModel } from '~/server/services/image.service';

import { ImageIngestionStatus } from '~/shared/utils/prisma/enums';
import { transformModelHits } from '~/shared/search/models-transform';
import type { ReverseSearchIndexKey } from '~/components/Search/search.types';
import { reverseSearchIndexMap } from '~/components/Search/search.types';
import type { ToolSearchIndexRecord } from '~/server/search-index/tools.search-index';
import type { ComicSearchIndexRecord } from '~/server/search-index/comics.search-index';
import type { SongSearchHit } from '~/server/services/song-search.service';
import type { Model3DSearchRecord } from '~/components/Search/semanticModel3DSearchClient';
import type { ImageMetadata } from '~/server/schema/media.schema';
import { totalReactionCount } from '~/components/Reaction/image-reaction-metrics';

// #region [transformers]
type ModelsTransformed = ReturnType<typeof modelsTransform>;
function modelsTransform(items: Hit<ModelSearchIndexRecord>[]) {
  return transformModelHits(items);
}

// Image search hits are full images; the optional fields are the ones the retired Meilisearch
// record carried that the dropdown row still reads when they are there.
type ImageSearchHit = ImagesInfiniteModel & {
  prompt?: string;
  hideMeta?: boolean;
  tagNames?: string[];
  sortAt?: Date | null;
  stats?: ImagesInfiniteModel['stats'] & { reactionCountAllTime?: number };
};

type ImagesTransformed = ReturnType<typeof imagesTransform>;
function imagesTransform(items: Hit<ImageSearchHit>[]) {
  return items.map((item) => {
    // Semantic search hits are already full images and carry their own values.
    const hydrated = item as { hasMeta?: boolean; publishedAt?: Date | null };
    return {
      ...item,
      prompt: item.prompt ?? '',
      tagNames: item.tagNames ?? [],
      stats: item.stats && {
        ...item.stats,
        reactionCountAllTime: item.stats.reactionCountAllTime ?? totalReactionCount(item.stats),
      },
      hasMeta: hydrated.hasMeta ?? (!item.hideMeta && item.prompt),
      nsfwLevel: item.nsfwLevel,
      ingestion: ImageIngestionStatus.Scanned,
      publishedAt: hydrated.publishedAt ?? item.sortAt,
    };
  });
}

type ArticlesTransformed = ReturnType<typeof articlesTransform>;
function articlesTransform(items: Hit<ArticleSearchIndexRecord>[]) {
  return items.map((article) => ({
    ...article,
    nsfwLevel: flagifyBrowsingLevel(article.nsfwLevel),
    coverImage: article.coverImage && {
      ...article.coverImage,
      tags: article.coverImage.tags.map((x) => x.id),
      metadata: article.coverImage.metadata as ImageMetadata,
    },
  }));
}

type BountiesTransformed = ReturnType<typeof bountiesTransform>;
function bountiesTransform(items: Hit<BountySearchIndexRecord>[]) {
  return items.map((bounty) => ({
    ...bounty,
    nsfwLevel: flagifyBrowsingLevel(bounty.nsfwLevel),
    tags: bounty.tags.map((x) => x.id),
    images: bounty.images.map((image) => ({ ...image, tagIds: image.tags.map((x) => x.id) })),
  }));
}

type CollectionsTransformed = ReturnType<typeof collectionsTransform>;
function collectionsTransform(items: Hit<CollectionSearchIndexRecord>[]) {
  return items.map((collection) => ({
    ...collection,
    nsfwLevel: flagifyBrowsingLevel(collection.nsfwLevel),
    userId: collection.user.id,
    image: collection.image
      ? {
          ...collection.image,
          tagIds: collection.image?.tags.map((x) => x.id),
        }
      : null,
    images: collection.images.map((image) => ({
      ...image,
      tagIds: image.tags.map((x) => x.id),
    })),
  }));
}

type UsersTransformed = ReturnType<typeof usersTransform>;
function usersTransform(items: Hit<UserSearchIndexRecord>[]) {
  return items;
}

type ToolsTransformed = ReturnType<typeof toolsTransform>;
function toolsTransform(items: Hit<ToolSearchIndexRecord>[]) {
  return items;
}

type ComicsTransformed = ReturnType<typeof comicsTransform>;
function comicsTransform(items: Hit<ComicSearchIndexRecord>[]) {
  return items.map((comic) => ({
    ...comic,
    nsfwLevel: flagifyBrowsingLevel(comic.nsfwLevel),
  }));
}

type SongsTransformed = ReturnType<typeof songsTransform>;
function songsTransform(items: Hit<SongSearchHit>[]) {
  return items;
}

type Model3DTransformed = ReturnType<typeof model3dTransform>;
function model3dTransform(items: Hit<Model3DSearchRecord>[]) {
  return items;
}

type IndexName = keyof SearchIndexDataMap;
export type SearchIndexDataMap = {
  models: ModelsTransformed;
  images: ImagesTransformed;
  articles: ArticlesTransformed;
  users: UsersTransformed;
  collections: CollectionsTransformed;
  bounties: BountiesTransformed;
  tools: ToolsTransformed;
  comics: ComicsTransformed;
  songs: SongsTransformed;
  model3d: Model3DTransformed;
};
// type IndexName = keyof typeof searchIndexTransformMap;
// export type SearchIndexDataTransformType<T extends IndexName> = ReturnType<
//   (typeof searchIndexTransformMap)[T]
// >[number];
const searchIndexTransformMap = {
  models: modelsTransform,
  images: imagesTransform,
  articles: articlesTransform,
  users: usersTransform,
  collections: collectionsTransform,
  bounties: bountiesTransform,
  tools: toolsTransform,
  comics: comicsTransform,
  songs: songsTransform,
  model3d: model3dTransform,
};
// #endregion

export const transformItems = (items: any[], metadata: TransformItemsMetadata) => {
  if (!metadata.results?.nbHits) return [];
  const index = metadata.results.index as ReverseSearchIndexKey;
  const type = reverseSearchIndexMap[index];
  const transformFn = searchIndexTransformMap[type];
  if (!type) throw new Error(`type does not exist on searchIndexTransformMap: ${type}`);
  return transformFn(items);
};

export function useHitsTransformed<T extends IndexName>() {
  return useHits<SearchIndexDataMap[T][number]>({
    transformItems,
  });
}

/** Hands a search page's hits, in order, to its search feed load, for their seen and click rows. */
export function useSearchFeedHits(
  index: string,
  entityType: ImpressionEntityType,
  hits: { id: number }[]
) {
  const ids = hits.map((hit) => hit.id).join(',');
  useEffect(() => {
    recordSearchFeedHits(index, entityType, ids ? ids.split(',').map(Number) : []);
  }, [index, entityType, ids]);
}

export function useInfiniteHitsTransformed<T extends IndexName>() {
  const result = useInfiniteHits<SearchIndexDataMap[T][number]>({
    transformItems,
  });
  // Avatars a deferred hydration fetched after the hits rendered (`searchDeferAvatarHydration`).
  // With the flag off the store is empty, so this hands back `result` itself, unchanged.
  const pictures = useSearchProfilePictures((state) => state.pictures);
  const hits = useMemo(
    () => applySearchProfilePictures(result.hits, pictures),
    [result.hits, pictures]
  );
  // `hits` is the deprecated alias of `items` (the same array); both carry the override.
  return hits === result.hits ? result : { ...result, hits, items: hits };
}
