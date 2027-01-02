import { Alert, Center, Loader, Stack, Text, Anchor } from '@mantine/core';
import { IconCalendar, IconInbox } from '@tabler/icons-react';
import { useMemo } from 'react';

import { QueueItem } from '~/components/ImageGeneration/QueueItem';
import { useGeneratedRequestsContext } from '~/components/ImageGeneration/GeneratedRequestsProvider';
import { generationGraphPanel } from '~/store/generation-graph.store';
import { InViewLoader } from '~/components/InView/InViewLoader';
import { PrependScrollAnchor } from '~/components/ScrollArea/PrependScrollAnchor';
import { useFiltersContext } from '~/providers/FiltersProvider';
import { ORCHESTRATOR_RETENTION_DAYS } from '@civitai/shared/orchestrator-retention';

export function Queue() {
  const filters = useFiltersContext((state) => state.generation);

  const {
    data = [],
    markerTags,
    isLoading,
    fetchNextPage,
    hasNextPage,
    isFetching,
    isRefetching,
    isError,
    error,
  } = useGeneratedRequestsContext();
  const ids = useMemo(() => data.map((request) => request.id.toString()), [data]);

  if (isError)
    return (
      <Alert color="red">
        <Text align="center">Could not retrieve generation requests</Text>
        {error && (
          <Text align="center" size="xs">
            {error.data && `Status ${error.data?.httpStatus}:`} {error.message}
          </Text>
        )}
      </Alert>
    );

  if (isLoading)
    return (
      <Center p="xl">
        <Loader />
      </Center>
    );

  // A page can come back empty after app runs are filtered out; keep the loader so it pages on.
  if (!data.length && !hasNextPage)
    return (
      // Top-aligned, not centred in the scroller: centred, it moved by half of every change to the
      // scroller's height (a phone's toolbar collapsing, a panel above resizing). pt-4 plus the
      // Stack's py puts the icon's top where the loader's sat, so the swap doesn't move it either.
      <div className="flex flex-col items-center px-3 pt-4">
        <Stack gap="xs" align="center" py="16">
          <IconInbox size={64} stroke={1} />
          {filters.marker && (
            <Stack gap={0}>
              <Text fz={32} align="center">
                No results found
              </Text>
              <Text align="center">{'Try adjusting your filters'}</Text>
            </Stack>
          )}
          {!filters.marker && (
            <div className="flex flex-col items-center">
              <Text size="md" align="center">
                The queue is empty
              </Text>
              <Text size="sm" c="dimmed">
                Try{' '}
                <Text
                  c="blue.4"
                  onClick={() => generationGraphPanel.setView('generate')}
                  style={{ cursor: 'pointer' }}
                  span
                >
                  generating
                </Text>{' '}
                new images with our resources
              </Text>
              <Text size="sm" c="dimmed">
                {`Some new filtering options don't apply retroactively.`}
              </Text>
            </div>
          )}
        </Stack>
      </div>
    );

  const { marker } = filters;

  return (
    <div className="flex flex-col gap-2 px-3">
      <Text size="xs" c="dimmed" mt="xs">
        <IconCalendar size={14} style={{ display: 'inline', marginTop: -3 }} strokeWidth={2} />{' '}
        Creations are kept in the Generator for {ORCHESTRATOR_RETENTION_DAYS} days. Download or Post
        them to your Profile to save them!
      </Text>
      <PrependScrollAnchor itemIds={ids}>
        <div className="flex flex-col gap-2">
          {data.map((request, index) => (
            <QueueItem
              key={request.id}
              id={request.id.toString()}
              request={request}
              markerTags={markerTags}
              // The top card is on screen at first paint and its first image is often the LCP.
              priority={index === 0}
            />
          ))}
        </div>
      </PrependScrollAnchor>
      {hasNextPage ? (
        <InViewLoader
          loadFn={fetchNextPage}
          loadCondition={!isFetching && !isRefetching && hasNextPage}
        >
          <Center style={{ height: 60 }}>
            <Loader />
          </Center>
        </InViewLoader>
      ) : null}
    </div>
  );
}
