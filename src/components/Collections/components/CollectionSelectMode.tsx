import { Button, Center, Checkbox, Group, Loader, Paper, Text, Title } from '@mantine/core';
import { IconTrash, IconX } from '@tabler/icons-react';
import clsx from 'clsx';
import { useMemo, useState } from 'react';
import { useBrowsingLevelDebounced } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { AspectRatioImageCard } from '~/components/CardTemplates/AspectRatioImageCard';
import {
  getCollectionItemReviewData,
  useRefreshCollectionFeeds,
} from '~/components/Collections/collection.utils';
import { removeBatches } from '~/components/Profile/Folders/folder-rows';
import { openConfirm } from '~/components/Dialog/Common/ConfirmDialog';
import { EndOfFeed } from '~/components/EndOfFeed/EndOfFeed';
import { InViewLoader } from '~/components/InView/InViewLoader';
import type { MasonryRenderItemProps } from '~/components/MasonryColumns/masonry.types';
import { MasonryGrid } from '~/components/MasonryColumns/MasonryGrid';
import { NoContent } from '~/components/NoContent/NoContent';
import type { CollectionItemExpanded } from '~/server/services/collection.service';
import type { CollectionType } from '~/shared/utils/prisma/enums';
import { CollectionItemStatus } from '~/shared/utils/prisma/enums';
import { createSelectionContext, createSelectionStore } from '~/store/createSelectionStore';
import { showErrorNotification, showSuccessNotification } from '~/utils/notifications';
import { trpc } from '~/utils/trpc';

type SelectableItem = { entityId: number };

// No default store: each select mode gets its own, so a selection never outlives the collection
// it was made in and is never sent against another one.
const { SelectionProvider, useActions, useIsSelected, useSelection, useRegisterOrder } =
  createSelectionContext<SelectableItem>();

const GROUP = 'collection-items';
// Pending and rejected entries are as removable as accepted ones; only removers reach select mode.
const allStatuses = [
  CollectionItemStatus.ACCEPTED,
  CollectionItemStatus.REVIEW,
  CollectionItemStatus.REJECTED,
];

/**
 * The collection page's select mode: the collection's items as a grid, any number picked
 * (shift-click for a range), and removed in one confirmed action. Shown to whoever may remove
 * every item (owner, manager, moderator); the server checks each item again.
 */
export function CollectionSelectMode(props: SelectModeProps) {
  const [store] = useState(() =>
    createSelectionStore<SelectableItem>({ getKey: (item) => String(item.entityId) })
  );
  return (
    <SelectionProvider store={store}>
      <SelectModeGrid {...props} />
    </SelectionProvider>
  );
}

type SelectModeProps = {
  collection: { id: number; type: CollectionType };
  onDone: () => void;
};

function SelectModeGrid({ collection, onDone }: SelectModeProps) {
  const refreshCollectionFeeds = useRefreshCollectionFeeds();
  const browsingLevel = useBrowsingLevelDebounced();
  const actions = useActions();
  const selected = useSelection();
  const [removing, setRemoving] = useState(false);
  const remove = trpc.collection.removeFromCollection.useMutation();

  const filters = { collectionId: collection.id, browsingLevel, statuses: allStatuses };
  const { data, isLoading, isFetching, fetchNextPage, hasNextPage } =
    trpc.collection.getAllCollectionItems.useInfiniteQuery(filters, {
      getNextPageParam: (lastPage) => lastPage.nextCursor,
    });
  const items = useMemo(() => data?.pages.flatMap((page) => page.collectionItems) ?? [], [data]);
  const entities = useMemo(() => items.map((item) => ({ entityId: item.data.id })), [items]);
  useRegisterOrder(GROUP, entities);
  const selectedIds = new Set(selected.map((item) => item.entityId));
  const allLoadedSelected = entities.every((entity) => selectedIds.has(entity.entityId));

  const done = () => {
    actions.clear();
    onDone();
  };

  const removeSelected = async () => {
    const ids = selected.map((item) => item.entityId);
    setRemoving(true);
    let removed = 0;
    try {
      for (const batch of removeBatches(collection.id, collection.type, ids)) {
        await remove.mutateAsync(batch);
        removed += batch.itemIds.length;
      }
      showSuccessNotification({
        title: `Removed ${removed} ${removed === 1 ? 'item' : 'items'}`,
        message: 'They are no longer in this collection.',
      });
      actions.clear();
    } catch (error) {
      showErrorNotification({
        title: removed
          ? `Removed ${removed} of ${ids.length} items, then failed`
          : 'Unable to remove the items',
        error: error as Error,
      });
    } finally {
      setRemoving(false);
      await refreshCollectionFeeds(collection.type, collection.id);
    }
  };

  const confirmRemove = () =>
    openConfirm({
      title: 'Remove from collection',
      message: `Remove ${selected.length} ${
        selected.length === 1 ? 'item' : 'items'
      } from this collection? The items themselves are not deleted.`,
      labels: { cancel: 'Cancel', confirm: 'Remove' },
      confirmProps: { color: 'red' },
      onConfirm: removeSelected,
    });

  return (
    <div className="flex flex-col gap-3">
      <Paper
        withBorder
        shadow="md"
        p="xs"
        className="sticky z-10 flex flex-wrap items-center justify-between gap-2"
        style={{ top: 'var(--header-height,0)' }}
      >
        <Group gap="xs">
          <Title order={4}>{selected.length} selected</Title>
          <Button
            variant="subtle"
            size="compact-sm"
            disabled={!entities.length || allLoadedSelected}
            onClick={() => actions.selectMany(entities, true)}
          >
            Select all loaded
          </Button>
          <Button
            variant="subtle"
            size="compact-sm"
            disabled={!selected.length}
            onClick={() => actions.clear()}
          >
            Clear
          </Button>
        </Group>
        <Group gap="xs">
          <Button
            color="red"
            leftSection={<IconTrash size={16} />}
            disabled={!selected.length}
            loading={removing}
            onClick={confirmRemove}
          >
            Remove
          </Button>
          <Button variant="default" leftSection={<IconX size={16} />} onClick={done}>
            Done
          </Button>
        </Group>
      </Paper>
      <Text size="sm" c="dimmed">
        Pick the items to take out of this collection. Shift-click picks a range.
      </Text>
      {isLoading ? (
        <Center py="xl">
          <Loader />
        </Center>
      ) : (
        <>
          <MasonryGrid
            data={items}
            render={SelectableCollectionItem}
            itemId={(item) => item.id}
            empty={<NoContent mt="lg" message="This collection has no items" />}
            withAds={false}
          />
          {hasNextPage && (
            <InViewLoader loadFn={fetchNextPage} loadCondition={!isFetching}>
              <Center p="xl" style={{ height: 36 }} mt="md">
                <Loader />
              </Center>
            </InViewLoader>
          )}
          {!hasNextPage && items.length > 0 && <EndOfFeed />}
        </>
      )}
    </div>
  );
}

function SelectableCollectionItem({ data: item }: MasonryRenderItemProps<CollectionItemExpanded>) {
  const entity = useMemo(() => ({ entityId: item.data.id }), [item.data.id]);
  const isSelected = useIsSelected(entity);
  const { select } = useActions();
  const reviewData = getCollectionItemReviewData(item);
  const title =
    item.type === 'model' ? item.data.name : 'title' in reviewData ? reviewData.title : undefined;

  return (
    <AspectRatioImageCard
      onClick={(event) => select(entity, { shiftKey: event.shiftKey, checked: !isSelected })}
      className={clsx(isSelected && 'opacity-60')}
      image={reviewData.image}
      header={
        <div className="flex w-full justify-end">
          <Checkbox checked={isSelected} readOnly size="lg" aria-label="Select item" />
        </div>
      }
      footer={
        title ? (
          <Text size="md" fw={700} lineClamp={2} c="white">
            {title}
          </Text>
        ) : undefined
      }
    />
  );
}
