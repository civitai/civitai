import type { DragEndEvent, UniqueIdentifier } from '@dnd-kit/core';
import { closestCenter, DndContext, PointerSensor, useSensor, useSensors } from '@dnd-kit/core';
import { arrayMove, SortableContext, verticalListSortingStrategy } from '@dnd-kit/sortable';
import type { ComboboxItem } from '@mantine/core';
import { Stack, Text, Card, Group, Button, Center, Loader, Badge, Box, Chip } from '@mantine/core';
import type { AssociationType } from '~/shared/utils/prisma/enums';
import { IconGripVertical, IconTrash, IconUser } from '@tabler/icons-react';
import { isEqual } from 'lodash-es';
import { forwardRef, useEffect, useState } from 'react';
import { SortableItem, SortableItemHandle } from '~/components/ImageUpload/SortableItem';
import type { AssociatedResourceModel } from '~/server/selectors/model.selector';
import type { ModelGetAssociatedResourcesSimple } from '~/types/router';
import { trpc } from '~/utils/trpc';
import type { QuickSearchDropdownProps } from '../Search/QuickSearchDropdown';
import { QuickSearchDropdown } from '../Search/QuickSearchDropdown';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import {
  getIsSafeBrowsingLevel,
  allBrowsingLevelsFlag,
} from '~/shared/constants/browsingLevel.constants';
import type { SearchIndexDataMap } from '~/components/Search/search.utils2';
import { LegacyActionIcon } from '~/components/LegacyActionIcon/LegacyActionIcon';
import { constants } from '~/server/common/constants';
import { selectNewlyAddedModelIds } from '~/server/services/model-association.utils';
import { showWarningNotification } from '~/utils/notifications';
import { getDisplayName } from '~/utils/string-helpers';

type State = Array<Omit<ModelGetAssociatedResourcesSimple[number], 'id'> & { id?: number }>;

export function AssociateModels({
  fromId,
  type,
  ownerId,
  onSave,
}: {
  fromId: number;
  type: AssociationType;
  ownerId: number;
  onSave?: () => void;
}) {
  const limit = constants.modelAssociations.limit;
  const currentUser = useCurrentUser();
  const queryUtils = trpc.useUtils();
  const [changed, setChanged] = useState(false);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 8 } }));

  const {
    data: savedAssociations,
    isLoading,
    isStale,
    isError,
    dataUpdatedAt,
  } = trpc.model.getAssociatedResourcesSimple.useQuery({
    fromId,
    type,
    browsingLevel: allBrowsingLevelsFlag,
  });
  const data = savedAssociations ?? [];
  const [associatedResources, setAssociatedResources] = useState<State>(data);
  const [linkBack, setLinkBack] = useState<number[]>([]);
  const [searchMode, setSearchMode] = useState<'me' | 'all'>('all');

  // The one question every edit affordance asks: is the list on screen the saved list?
  // `isStale` is set by `invalidate` and cleared only by a SUCCESSFUL fetch, so it stays true
  // while a correction is in flight, has failed, or is paused offline. `!isFetching` is NOT
  // enough: a failed background refetch goes back to idle while `data` is still the last
  // successful, pre-correction payload.
  // Save and Reset sit outside this flag and are safe only because `staleTime: Infinity` plus
  // this component's own save being the key's ONLY invalidator means the sole stale window is
  // one where `isSaving` already disables them. Add a second invalidator, a `refetchInterval`,
  // or drop the `await` in `onSuccess`, and they need the flag too.
  const canEdit = !!savedAssociations && !isStale;

  const { mutate, isPending: isSaving } = trpc.model.setAssociatedResources.useMutation({
    onSuccess: async (result) => {
      const declined = result.reciprocal.skipped.filter((x) => x.reason !== 'alreadyLinked');
      if (declined.length)
        showWarningNotification({
          title: 'Some links back were not added',
          message: `${declined.length} of the resources you added could not be linked back — either they belong to someone else, or their own suggested resources are already full.`,
        });

      // Refetch instead of seeding the cache with the local rows. They carry no association
      // ids, and staleTime is Infinity, so writing them back leaves the next open of this
      // modal unable to tell a saved resource from a newly added one.
      await Promise.all([
        queryUtils.model.getAssociatedResourcesSimple.invalidate({
          fromId,
          type,
          browsingLevel: allBrowsingLevelsFlag,
        }),
        queryUtils.model.getAssociatedResourcesCardData.invalidate({ fromId, type }),
      ]);
      setChanged(false);
      setLinkBack([]);
      onSave?.();
    },
  });

  const handleDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    if (!canEdit || !over) return;
    if (active.id !== over.id) {
      const resources = [...associatedResources];
      const ids: UniqueIdentifier[] = resources.map(({ item }) => item.id);
      const oldIndex = ids.indexOf(active.id);
      const newIndex = ids.indexOf(over.id);
      const sorted = arrayMove(resources, oldIndex, newIndex);
      setAssociatedResources(sorted);
      setChanged(!isEqual(data, sorted));
    }
  };

  const handleSelect: QuickSearchDropdownProps['onItemSelected'] = (item, data) => {
    if (!canEdit) return;
    setChanged(true);
    setAssociatedResources((resources) => {
      if (item.entityType === 'Model') {
        const itemData = data as SearchIndexDataMap['models'][number];
        return resources.some((r) => r.item.id === item.entityId) || item.entityId === fromId
          ? resources
          : [...resources, { resourceType: 'model' as const, item: itemData }];
      }

      const itemData = data as SearchIndexDataMap['articles'][number];
      return resources.some((r) => r.item.id === item.entityId) || item.entityId === fromId
        ? resources
        : [...resources, { resourceType: 'article' as const, item: itemData }];
    });
  };

  const handleRemove = (id: number) => {
    if (!canEdit) return;
    const models = [...associatedResources.filter(({ item }) => item.id !== id)];
    setAssociatedResources(models);
    // Drop the tick too: re-adding the row in the same edit would otherwise arrive
    // pre-ticked and write a back-link the user never asked for in this composition.
    setLinkBack((current) => current.filter((modelId) => modelId !== id));
    setChanged(!isEqual(data, models));
  };

  const handleReset = () => {
    setChanged(false);
    setLinkBack([]);
    setAssociatedResources(data);
  };

  const handleSave = () => {
    mutate({
      fromId,
      type,
      associations: associatedResources.map(({ id, resourceType, item }) => ({
        id,
        resourceType,
        resourceId: item.id,
      })),
      reciprocal: linkBack.filter((id) => reciprocalEligible.has(id)),
    });
  };

  const toggleSearchMode = () => setSearchMode((current) => (current === 'me' ? 'all' : 'me'));

  // Gated on `changed`, not on the local list being empty: a list seeded from a stale cache is
  // non-empty, so only-when-empty refuses the correction and the next set-replace deletes
  // whatever the stale copy never knew about.
  // Keyed on `dataUpdatedAt` rather than on the array, which is only reference-stable by grace of
  // React Query's structural sharing — add a `select` or `placeholderData` to this query and an
  // array dependency becomes an unbounded setState loop, which a test runner reports as a hang
  // rather than a failure. A fetch timestamp cannot churn that way.
  useEffect(() => {
    if (!changed && savedAssociations) setAssociatedResources(savedAssociations);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dataUpdatedAt, changed]);

  const onlyMe = searchMode === 'me';

  // The model ids this model already points at, taken from the saved list rather than from
  // whether a row carries an association id. Same question the server asks, same answer.
  const savedTargetIds = new Set(
    data.filter(({ resourceType }) => resourceType === 'model').map(({ item }) => item.id)
  );
  const newlyAdded = selectNewlyAddedModelIds(
    associatedResources.map(({ resourceType, item }) => ({ resourceType, resourceId: item.id })),
    savedTargetIds
  );
  const newlyAddedIds = new Set(newlyAdded);
  // A row can be linked back only if it is newly added AND the creator owns it. The first half
  // comes from the shared derivation the server also uses; the second is the same ownership
  // rule the server re-derives from the database, which remains the authority.
  //
  // This asks whether the MODEL OWNER owns the row. The author badge below asks whether the
  // VIEWER does. They are different questions and they disagree for a moderator, so do not
  // merge them into one derivation — an earlier revision did, and the shared set mixed model
  // ids with article ids because only this half is model-only.
  const reciprocalEligible = new Set(
    associatedResources
      .filter(({ item }) => newlyAddedIds.has(item.id) && item.user.id === ownerId)
      .map(({ item }) => item.id)
  );
  const toggleLinkBack = (modelId: number) => {
    if (!canEdit) return;
    setChanged(true);
    setLinkBack((current) =>
      current.includes(modelId) ? current.filter((id) => id !== modelId) : [...current, modelId]
    );
  };

  return (
    <Stack>
      {/* Disabled rather than unmounted while the list cannot be edited: the InstantSearch tree
          and its Meili round trip are rebuilt on every remount, and a box that vanishes tells the
          user nothing. `handleSelect` re-reads `canEdit` for the same reason the other handlers
          do — the disabled input is the affordance, the check is the guard. */}
      {savedAssociations && associatedResources.length < limit && (
        <QuickSearchDropdown
          supportedIndexes={['models', 'articles']}
          onItemSelected={handleSelect}
          filters={{
            // handleSelect drops the model being edited, so keep it out of the results. Per index:
            // an article may share this numeric id.
            models: [
              `id != ${fromId}`,
              onlyMe && currentUser?.username ? `user.username='${currentUser.username}'` : null,
            ]
              .filter(Boolean)
              .join(' AND '),
            articles:
              onlyMe && currentUser?.username
                ? `user.username='${currentUser.username}'`
                : undefined,
          }}
          rightSectionWidth={100}
          rightSection={
            <Button variant="light" onClick={toggleSearchMode} size="compact-xs">
              {onlyMe ? 'Only mine' : 'Everywhere'}
            </Button>
          }
          dropdownItemLimit={25}
          clearable={false}
          disabled={!canEdit}
        />
      )}

      {/* Outside the branches below: a model with no saved resources renders the empty state, and
          that branch needs the reason for a dead search box just as much as the list does. */}
      {savedAssociations && !canEdit && (
        <Text c="dimmed" size="xs">
          {isError
            ? `Couldn't check whether this list is up to date, so editing is paused. Close this and reopen to try again.`
            : `Checking this list for changes — editing is paused while we check.`}
        </Text>
      )}

      {isLoading ? (
        <Center p="xl">
          <Loader />
        </Center>
      ) : !savedAssociations ? (
        <Text align="center" c="dimmed" size="sm" py="lg">
          Couldn&apos;t load this model&apos;s {type.toLowerCase()} resources. Close this and try
          again — nothing has been changed.
        </Text>
      ) : !associatedResources.length ? (
        <Text align="center" c="dimmed" size="sm" py="lg">
          No {type.toLowerCase()} resources yet{canEdit ? ' — search above to add one' : ''}
        </Text>
      ) : (
        <Stack gap="xs">
          <Group justify="space-between" gap="xs" wrap="nowrap">
            <Text c="dimmed" size="xs">
              Drag to reorder
            </Text>
            <Text c="dimmed" size="xs">
              {/* The list is seeded from the saved set, which predates the cap — 9 models hold
                  11-12 — so it can exceed `limit` and "12 of 10" would be nonsense. */}
              {associatedResources.length > limit
                ? `${associatedResources.length} selected`
                : `${associatedResources.length} of ${limit} selected`}
            </Text>
          </Group>
          <DndContext
            sensors={sensors}
            collisionDetection={closestCenter}
            onDragEnd={handleDragEnd}
          >
            <SortableContext
              items={associatedResources.map(({ item }) => item.id)}
              strategy={verticalListSortingStrategy}
            >
              <Stack gap={4}>
                {associatedResources.map((association) => (
                  <SortableItem
                    key={association.item.id}
                    id={association.item.id}
                    disabled={!canEdit}
                    withHandle
                  >
                    <Card
                      withBorder
                      pl={4}
                      pr={6}
                      pt={4}
                      pb={6}
                      className={
                        newlyAddedIds.has(association.item.id)
                          ? 'border-blue-5 dark:border-blue-5'
                          : undefined
                      }
                    >
                      <Group justify="space-between" wrap="nowrap">
                        <Group align="center" gap="xs" wrap="nowrap">
                          <SortableItemHandle
                            label={`Reorder ${
                              'name' in association.item
                                ? association.item.name
                                : association.item.title
                            }`}
                            className="-m-1 p-1"
                          >
                            <IconGripVertical size={20} className="text-gray-6 dark:text-dark-2" />
                          </SortableItemHandle>
                          <Stack gap={4}>
                            <Text size="md" lineClamp={2}>
                              {'name' in association.item
                                ? association.item.name
                                : association.item.title}
                            </Text>
                            <Group gap={4}>
                              <Badge size="md" radius="xl">
                                {'type' in association.item
                                  ? getDisplayName(association.item.type)
                                  : 'Article'}
                              </Badge>
                              <Badge size="md" radius="xl" pl={4} color="gray">
                                <Group gap={2}>
                                  <IconUser size={12} strokeWidth={2.5} />
                                  {association.item.user.id === currentUser?.id
                                    ? 'You'
                                    : association.item.user.username}
                                </Group>
                              </Badge>
                              {!getIsSafeBrowsingLevel(association.item.nsfwLevel) && (
                                <Badge color="red" size="md" radius="xl">
                                  NSFW
                                </Badge>
                              )}
                              {reciprocalEligible.has(association.item.id) && (
                                <Chip
                                  size="xs"
                                  checked={linkBack.includes(association.item.id)}
                                  disabled={!canEdit}
                                  onChange={() => toggleLinkBack(association.item.id)}
                                  classNames={{ label: 'uppercase font-bold tracking-[0.25px]' }}
                                >
                                  Link back
                                </Chip>
                              )}
                            </Group>
                          </Stack>
                        </Group>
                        <LegacyActionIcon
                          variant="subtle"
                          color="red"
                          aria-label="Remove resource"
                          disabled={!canEdit}
                          onClick={() => handleRemove(association.item.id)}
                        >
                          <IconTrash size={20} />
                        </LegacyActionIcon>
                      </Group>
                    </Card>
                  </SortableItem>
                ))}
              </Stack>
            </SortableContext>
          </DndContext>
        </Stack>
      )}
      <Group justify="flex-end">
        <Button variant="default" onClick={handleReset} disabled={!changed || isSaving}>
          Reset
        </Button>
        {/* `!canEdit` as well as `!changed`: a save is the destructive commit, and the four edit
            affordances going inert while the button that writes them stays live is the same gap
            one level up. Unreachable today only because this component's own save is the key's
            only invalidator. */}
        <Button onClick={handleSave} loading={isSaving} disabled={!changed || !canEdit}>
          Save Changes
        </Button>
      </Group>
    </Stack>
  );
}

type SearchItemProps = ComboboxItem & { item: AssociatedResourceModel; nsfw: boolean };
const SearchItem = forwardRef<HTMLDivElement, SearchItemProps>(
  ({ value, item, nsfw, ...props }, ref) => {
    return (
      <Box ref={ref} {...props}>
        <Group wrap="nowrap" gap="xs">
          <Stack gap={0}>
            <Text lineClamp={1} lh={1}>
              {value}
            </Text>
            <Text size="xs" c="dimmed" lineClamp={1} lh={1}>
              by {item.user.username}
            </Text>
          </Stack>
          {nsfw && (
            <Badge color="red" ml="auto">
              NSFW
            </Badge>
          )}
        </Group>
      </Box>
    );
  }
);
SearchItem.displayName = 'SearchItem';
