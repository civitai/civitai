import { Alert, Button, Center, Loader, MultiSelect, Text, TextInput, Title } from '@mantine/core';
import { IconSearch } from '@tabler/icons-react';
import { CorrectedQueryNote } from '~/components/Search/FeedSearchSummary';
import { spellcheckFor, useSearchAsTyped } from '~/components/Search/useSearchAsTyped';
import { useRouter } from 'next/router';
import { useEffect, useMemo, useState } from 'react';
import { useBrowsingLevelDebounced } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { ImagesCardMemoized } from '~/components/Image/Infinite/ImagesCard';
import { useAdjustImagesCardHeight } from '~/components/Image/Infinite/use-images-card-footer';
import { ImagesProvider } from '~/components/Image/Providers/ImagesProvider';
import { InViewLoader } from '~/components/InView/InViewLoader';
import { MasonryColumnsVirtual } from '~/components/MasonryColumns/MasonryColumnsVirtual';
import { NextLink as Link } from '~/components/NextLink/NextLink';
import type { FeedbackRating } from '~/components/SemanticSearch/SemanticSearchFeedback';
import { SemanticSearchFeedback } from '~/components/SemanticSearch/SemanticSearchFeedback';
import type { PickedTag } from '~/components/SemanticSearch/TagMultiPicker';
import { TagMultiPicker } from '~/components/SemanticSearch/TagMultiPicker';
import { SEMANTIC_QUERY_MAX_LENGTH } from '~/server/schema/semantic-image-search.schema';
import { getBaseModelSelectData } from '@civitai/shared/basemodel2';
import { MediaType } from '~/shared/utils/prisma/enums';
import { showErrorNotification } from '~/utils/notifications';
import { useScrollToTopOnChange } from '~/hooks/useScrollToTopOnChange';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { trpc } from '~/utils/trpc';
import { pageRefusal } from '~/components/Search/search-refusal';
import { semanticSearchStatus } from '~/components/SemanticSearch/SemanticSearchError';
import { useSearchRefusal } from '~/components/Search/useSearchRefusal';

const imageBaseModelSelectData = getBaseModelSelectData(undefined, { includeHidden: true });

export function SemanticImageSearch() {
  const router = useRouter();
  const query = typeof router.query.q === 'string' ? router.query.q : undefined;
  const imageIdParam = Number(router.query.imageId);
  const imageId = Number.isInteger(imageIdParam) && imageIdParam > 0 ? imageIdParam : undefined;

  const [text, setText] = useState(query ?? '');
  useEffect(() => setText(query ?? ''), [query]);
  const [tags, setTags] = useState<PickedTag[]>([]);
  const [excludedTags, setExcludedTags] = useState<PickedTag[]>([]);
  const [baseModels, setBaseModels] = useState<string[]>([]);
  const [types, setTypes] = useState<MediaType[]>([]);
  const browsingLevel = useBrowsingLevelDebounced();
  const { semanticVideoSearch } = useFeatureFlags();
  const adjustCardHeight = useAdjustImagesCardHeight();
  // Clips are a separate index, so Video is searched on its own rather than mixed with images.
  const videos = !!semanticVideoSearch && types.length === 1 && types[0] === MediaType.video;

  const { asTyped } = useSearchAsTyped(query);
  const input = {
    query: imageId ? undefined : query,
    ...spellcheckFor(asTyped && !imageId),
    imageId,
    browsingLevel,
    tagIds: tags.map((t) => t.id),
    excludedTagIds: excludedTags.map((t) => t.id),
    baseModels,
    types,
  };
  // As the feeds: a query the browser refuses is never searched.
  const { refusal } = useSearchRefusal(input.query, 'images_semantic', 'semantic');
  const enabled = (!!input.query && !refusal) || !!input.imageId;
  const options = {
    getNextPageParam: (lastPage: { nextCursor?: number }) => lastPage.nextCursor,
    retry: false,
  };
  const imageResults = trpc.semanticImageSearch.search.useInfiniteQuery(input, {
    ...options,
    enabled: enabled && !videos,
  });
  const videoResults = trpc.semanticImageSearch.searchVideos.useInfiniteQuery(input, {
    ...options,
    enabled: enabled && videos,
  });
  const {
    data,
    isLoading,
    isError,
    error,
    fetchNextPage,
    hasNextPage,
    isFetching,
    isPlaceholderData,
  } = videos ? videoResults : imageResults;
  const items = useMemo(() => data?.pages.flatMap((p) => p.items) ?? [], [data]);
  const latencyMs = data?.pages[0]?.latencyMs;
  const correctedQuery = data?.pages[0]?.correctedQuery;
  const serverRefusal = pageRefusal(data?.pages[0], isPlaceholderData);

  const searchKey = JSON.stringify(input);
  useScrollToTopOnChange(searchKey);
  const [feedbackSentFor, setFeedbackSentFor] = useState<string>();
  const feedbackMutation = trpc.semanticImageSearch.feedback.useMutation({
    onSuccess: () => setFeedbackSentFor(searchKey),
    onError: (e) => showErrorNotification({ title: 'Feedback not saved', error: e }),
  });
  const handleFeedback = ({ rating, comment }: { rating: FeedbackRating; comment?: string }) =>
    feedbackMutation.mutate({
      rating,
      comment,
      query: input.query,
      imageId,
      filters: JSON.stringify({
        tagIds: input.tagIds,
        excludedTagIds: input.excludedTagIds,
        baseModels,
        types,
        browsingLevel,
        index: videos ? 'videos' : 'images',
      }),
      resultCount: items.length,
      latencyMs,
    });

  const submit = () => {
    const q = text.trim();
    if (!q) return;
    router.push({ pathname: '/search/semantic', query: { q } }, undefined, { shallow: true });
  };

  const status = semanticSearchStatus({
    refusal,
    serverRefusal,
    enabled,
    isLoading,
    error: isError ? error : null,
    empty: !items.length,
    idleMessage: `Enter a query to search ${videos ? 'videos' : 'images'} by meaning.`,
    emptyMessage: `No ${videos ? 'videos' : 'images'} matched. Try other words or fewer filters.`,
  });

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-1">
        <Title order={1}>Semantic {videos ? 'video' : 'image'} search</Title>
        <Text size="sm" c="dimmed">
          Describe what you want to see. Testing only: results and ranking will change.
        </Text>
      </div>

      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <TextInput
          className="flex-1"
          placeholder="a red fox in the snow, watercolor"
          value={text}
          onChange={(e) => setText(e.currentTarget.value)}
          maxLength={SEMANTIC_QUERY_MAX_LENGTH}
          leftSection={<IconSearch size={16} />}
        />
        <Button type="submit">Search</Button>
      </form>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <TagMultiPicker label="With tags" placeholder="Any tags" value={tags} onChange={setTags} />
        <TagMultiPicker
          label="Without tags"
          placeholder="No exclusions"
          value={excludedTags}
          onChange={setExcludedTags}
        />
        <MultiSelect
          label="Base model"
          placeholder="All base models"
          data={imageBaseModelSelectData}
          value={baseModels}
          onChange={setBaseModels}
          searchable
          clearable
        />
        <MultiSelect
          label="Media type"
          placeholder="All types"
          data={semanticVideoSearch ? [MediaType.image, MediaType.video] : [MediaType.image]}
          value={types}
          // One type at a time: the last one picked.
          onChange={(v) => setTypes((v as MediaType[]).slice(-1))}
          clearable
        />
      </div>

      {imageId && !isError && (
        <Alert color="blue">
          Showing {videos ? 'videos' : 'images'} similar to{' '}
          <Link href={`/images/${imageId}`} className="underline">
            image {imageId}
          </Link>
          .
        </Alert>
      )}

      {!isError && <CorrectedQueryNote query={query ?? ''} correctedQuery={correctedQuery} />}

      {enabled && !isLoading && !isError && (
        <SemanticSearchFeedback
          key={searchKey}
          onSubmit={handleFeedback}
          submitting={feedbackMutation.isPending}
          submitted={feedbackSentFor === searchKey}
        />
      )}

      {status ?? (
        <div className="relative">
          <ImagesProvider images={items}>
            <MasonryColumnsVirtual
              data={items}
              imageDimensions={(d) => ({ width: d?.width ?? 450, height: d?.height ?? 450 })}
              adjustHeight={(args) => adjustCardHeight(args)}
              maxItemHeight={600}
              render={ImagesCardMemoized}
              itemId={(d) => d.id}
            />
          </ImagesProvider>
          {hasNextPage && (
            <InViewLoader loadFn={fetchNextPage} loadCondition={!isFetching}>
              <Center p="xl" style={{ height: 36 }} mt="md">
                <Loader />
              </Center>
            </InViewLoader>
          )}
        </div>
      )}
    </div>
  );
}
