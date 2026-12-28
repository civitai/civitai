import {
  ActionIcon,
  Button,
  Center,
  Group,
  Loader,
  Modal,
  Select,
  Stack,
  Text,
  Textarea,
  TextInput,
} from '@mantine/core';
import { IconStar, IconStarFilled, IconTrash } from '@tabler/icons-react';
import clsx from 'clsx';
import { isEqual } from 'lodash-es';
import { useEffect, useMemo, useState } from 'react';
import { useDialogContext } from '~/components/Dialog/DialogProvider';
import { Tooltip } from '~/components/MantineOverlays';
import type { FolderItem } from '~/components/Profile/Folders/folder.utils';
import {
  folderItemCover,
  folderItemKey,
  useFolderItems,
} from '~/components/Profile/Folders/folder.utils';
import { folderAddBatches, removeBatches } from '~/components/Profile/Folders/folder-rows';
import { FolderCardOrder } from '~/components/Profile/Folders/FolderCardOrder';
import type { ShowcaseStagedItem } from '~/components/Profile/Folders/folder-showcase';
import {
  moveShowcased,
  showcaseIds,
  toggleShowcased,
} from '~/components/Profile/Folders/folder-showcase';
import { FolderThumb } from '~/components/Profile/Folders/FolderThumb';
import { ShowcaseOwnItemsPicker } from '~/components/Profile/ShowcaseOwnItemsPicker';
import { profileFolderLimits } from '~/server/schema/profile-folders.schema';
import type { FolderItemRef } from '~/server/services/profile-folder-reads.service';
import { CollectionReadConfiguration, CollectionType } from '~/shared/utils/prisma/enums';
import { showErrorNotification, showSuccessNotification } from '~/utils/notifications';
import { trpc } from '~/utils/trpc';

export type FolderEditModalProps = {
  folder: {
    id: number;
    name: string;
    description: string | null;
    read: CollectionReadConfiguration;
  };
  user: { id: number; username: string };
};

const privacyOptions = [
  { value: CollectionReadConfiguration.Public, label: 'Public: on your profile' },
  { value: CollectionReadConfiguration.Unlisted, label: 'Unlisted: only people with the link' },
  { value: CollectionReadConfiguration.Private, label: 'Private: only you' },
];

const PAGE = 48;

/**
 * Edit a folder: its name, description and privacy, what is in it, and which items its card
 * shows in what order (the first is the cover). Everything is staged and saved together.
 */
export default function FolderEditModal({ folder, user }: FolderEditModalProps) {
  const dialog = useDialogContext();
  const utils = trpc.useUtils();
  const [name, setName] = useState(folder.name);
  const [description, setDescription] = useState(folder.description ?? '');
  const [read, setRead] = useState(folder.read);
  const [staged, setStaged] = useState<ShowcaseStagedItem[] | null>(null);
  const [shown, setShown] = useState(PAGE);
  const [saving, setSaving] = useState(false);

  const { data: stored, isLoading } = trpc.profileFolders.getItems.useQuery({
    folderId: folder.id,
  });
  useEffect(() => {
    if (stored && staged === null) setStaged(stored);
  }, [stored, staged]);

  const items = useMemo(() => staged ?? [], [staged]);
  const visibleRefs = useMemo(() => items.slice(0, shown), [items, shown]);
  const hydrated = useFolderItems(visibleRefs, { userId: user.id, username: user.username });
  const hydratedByKey = new Map(hydrated.items.map((item) => [folderItemKey(item), item]));
  const showcased = items.filter((item) => item.showcased);
  const showcasedCount = showcased.length;

  const upsert = trpc.collection.upsert.useMutation();
  const bulkSave = trpc.collection.bulkSaveItems.useMutation();
  const remove = trpc.collection.removeFromCollection.useMutation();
  const setShowcase = trpc.profileFolders.setShowcase.useMutation();

  const toggleItem = (entry: { entityType: string; entityId: number }) =>
    setStaged((current) => {
      const list = current ?? [];
      const at = list.findIndex(
        (item) => item.type === entry.entityType && item.id === entry.entityId
      );
      if (at > -1) return list.filter((_, i) => i !== at);
      return [
        { type: entry.entityType as FolderItemRef['type'], id: entry.entityId, showcased: false },
        ...list,
      ];
    });
  const toggleShowcase = (target: ShowcaseStagedItem) =>
    setStaged((current) => toggleShowcased(current ?? [], target));

  const save = async () => {
    if (!name.trim()) return;
    setSaving(true);
    try {
      const before = stored ?? [];
      const key = (item: FolderItemRef) => `${item.type}-${item.id}`;
      const now = new Set(items.map(key));
      const was = new Set(before.map(key));
      const removed = before.filter((item) => !now.has(key(item)));
      const added = items.filter((item) => !was.has(key(item)));

      if (
        name.trim() !== folder.name ||
        description.trim() !== (folder.description ?? '') ||
        read !== folder.read
      )
        await upsert.mutateAsync({
          id: folder.id,
          name: name.trim(),
          description: description.trim() || null,
          read,
        });

      for (const type of ['Image', 'Model', 'Article', 'Post'] as const) {
        const ids = removed.filter((item) => item.type === type).map((item) => item.id);
        for (const batch of removeBatches(folder.id, CollectionType[type], ids))
          await remove.mutateAsync(batch);
      }
      for (const batch of folderAddBatches(folder.id, added)) await bulkSave.mutateAsync(batch);

      const nextShowcase = showcaseIds(items);
      if (!isEqual(nextShowcase, showcaseIds(before)))
        await setShowcase.mutateAsync({ folderId: folder.id, collectionItemIds: nextShowcase });

      await Promise.all([
        utils.profileFolders.getAll.invalidate({ userId: user.id }),
        utils.profileFolders.get.invalidate({ folderId: folder.id }),
        utils.profileFolders.getItems.invalidate({ folderId: folder.id }),
        // A privacy change moves the Folders tab count.
        utils.userProfile.overview.invalidate({ username: user.username }),
      ]);
      showSuccessNotification({ message: 'Folder saved' });
      dialog.onClose();
    } catch (error) {
      showErrorNotification({ title: 'Could not save the folder', error: error as Error });
      // Show what did save, so a retry does not repeat it.
      await utils.profileFolders.getItems.invalidate({ folderId: folder.id });
      setStaged(null);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal {...dialog} title="Edit folder" size="xl">
      <Stack gap="md">
        <TextInput
          label="Name"
          required
          value={name}
          maxLength={profileFolderLimits.name}
          onChange={(event) => setName(event.currentTarget.value)}
          error={!name.trim() ? 'Give the folder a name' : undefined}
        />
        <Textarea
          label="Description"
          value={description}
          maxLength={profileFolderLimits.description}
          autosize
          minRows={2}
          onChange={(event) => setDescription(event.currentTarget.value)}
        />
        <Select
          label="Privacy"
          data={privacyOptions}
          value={read}
          allowDeselect={false}
          onChange={(value) => value && setRead(value as CollectionReadConfiguration)}
        />

        <Stack gap={6}>
          <Group justify="space-between">
            <Text size="sm" fw={600}>
              In this folder ({items.length})
            </Text>
            <Text size="xs" c="dimmed">
              <IconStar size={12} className="inline align-[-2px]" /> picks what the folder card
              shows, the first as its cover ({showcasedCount}/{profileFolderLimits.showcase})
            </Text>
          </Group>
          {showcasedCount > 0 && (
            <FolderCardOrder
              items={showcased}
              onMove={(fromKey, toKey) =>
                setStaged((current) => moveShowcased(current ?? [], fromKey, toKey))
              }
              renderThumb={(item) => {
                const hydratedItem = hydratedByKey.get(folderItemKey(item));
                return hydratedItem && folderItemCover(hydratedItem) ? (
                  <FolderThumb item={hydratedItem} />
                ) : (
                  <Center className="size-full">
                    <Text size="10px" c="dimmed">
                      {item.type}
                    </Text>
                  </Center>
                );
              }}
            />
          )}
          <Text size="xs" c="dimmed">
            Removing an item only takes it out of this folder; nothing is deleted from your account.
          </Text>
          {isLoading || staged === null ? (
            <Center py="md">
              <Loader size="sm" />
            </Center>
          ) : items.length === 0 ? (
            <Text size="sm" c="dimmed" ta="center" py="md">
              Nothing here yet. Add your work below.
            </Text>
          ) : (
            <>
              <div className="grid grid-cols-4 gap-2 sm:grid-cols-8">
                {visibleRefs.map((item) => (
                  <StagedTile
                    key={folderItemKey(item)}
                    item={item}
                    hydrated={hydratedByKey.get(folderItemKey(item))}
                    loading={hydrated.isLoading}
                    showcaseFull={showcasedCount >= profileFolderLimits.showcase}
                    onRemove={() => toggleItem({ entityType: item.type, entityId: item.id })}
                    onToggleShowcase={() => toggleShowcase(item)}
                  />
                ))}
              </div>
              {items.length > shown && (
                <Button
                  variant="subtle"
                  size="compact-sm"
                  className="self-center"
                  onClick={() => setShown((n) => n + PAGE)}
                >
                  Show more ({items.length - shown})
                </Button>
              )}
            </>
          )}
        </Stack>

        <Stack gap={6}>
          <Text size="sm" fw={600}>
            Add from your work
          </Text>
          <ShowcaseOwnItemsPicker
            userId={user.id}
            username={user.username}
            kinds={['Image', 'Model', 'Article', 'Post']}
            listName="folder"
            selected={items.map((item) => ({ entityType: item.type, entityId: item.id }))}
            limit={profileFolderLimits.editorItems}
            fullMessage={`The editor holds up to ${profileFolderLimits.editorItems} items.`}
            onToggle={toggleItem}
          />
        </Stack>

        <Group justify="flex-end">
          <Button variant="default" onClick={dialog.onClose} disabled={saving}>
            Cancel
          </Button>
          <Button onClick={save} loading={saving} disabled={!name.trim() || staged === null}>
            Save
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

function StagedTile({
  item,
  hydrated,
  loading,
  showcaseFull,
  onRemove,
  onToggleShowcase,
}: {
  item: ShowcaseStagedItem;
  hydrated?: FolderItem;
  loading: boolean;
  showcaseFull: boolean;
  onRemove: () => void;
  onToggleShowcase: () => void;
}) {
  const saved = item.collectionItemId != null;
  const canShowcase = saved && (item.showcased || !showcaseFull);
  const label = hydrated
    ? hydrated.type === 'Model'
      ? hydrated.data.name
      : hydrated.type === 'Article'
      ? hydrated.data.title
      : hydrated.type === 'Post'
      ? hydrated.data.title ?? `Post ${item.id}`
      : `Image ${item.id}`
    : `${item.type} ${item.id}`;
  return (
    <div
      className={clsx(
        'relative aspect-square overflow-hidden rounded-md border-2 bg-gray-2 dark:bg-dark-5',
        item.showcased ? 'border-yellow-5' : 'border-transparent'
      )}
      title={label}
    >
      {hydrated && folderItemCover(hydrated) ? (
        <FolderThumb item={hydrated} />
      ) : (
        <Center className="size-full">
          {loading ? (
            <Loader size="xs" />
          ) : (
            <Text size="10px" c="dimmed" ta="center" px={4}>
              {item.type}
            </Text>
          )}
        </Center>
      )}
      <ActionIcon
        className="absolute left-1 top-1"
        size="sm"
        radius="xl"
        color="red"
        variant="filled"
        aria-label={`Remove ${label} from this folder`}
        onClick={onRemove}
      >
        <IconTrash size={12} />
      </ActionIcon>
      <Tooltip
        label={
          !saved
            ? 'Save the folder first'
            : item.showcased
            ? 'Shown on the folder card'
            : canShowcase
            ? 'Show on the folder card'
            : `The card shows up to ${profileFolderLimits.showcase}`
        }
      >
        <ActionIcon
          className="absolute right-1 top-1"
          size="sm"
          radius="xl"
          color={item.showcased ? 'yellow' : 'dark'}
          variant="filled"
          aria-label={
            item.showcased ? `Stop showing ${label} on the card` : `Show ${label} on the card`
          }
          aria-pressed={item.showcased}
          disabled={!canShowcase}
          onClick={onToggleShowcase}
        >
          {item.showcased ? <IconStarFilled size={12} /> : <IconStar size={12} />}
        </ActionIcon>
      </Tooltip>
    </div>
  );
}
