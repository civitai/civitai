import {
  Button,
  Center,
  Checkbox,
  Group,
  Loader,
  Modal,
  ScrollArea,
  Stack,
  Text,
  TextInput,
} from '@mantine/core';
import { IconLock, IconPlus, IconSearch } from '@tabler/icons-react';
import { useEffect, useState } from 'react';
import { useDialogContext } from '~/components/Dialog/DialogProvider';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { profileFolderLimits } from '~/server/schema/profile-folders.schema';
import type { FolderItemType } from '~/server/services/profile-folder-guard';
import { CollectionReadConfiguration, CollectionType } from '~/shared/utils/prisma/enums';
import { showErrorNotification, showSuccessNotification } from '~/utils/notifications';
import { trpc } from '~/utils/trpc';

export type AddToFolderModalProps = { type: FolderItemType; id: number };

const idField = { Image: 'imageId', Model: 'modelId', Article: 'articleId' } as const;

/** Put one of your own images, models or articles into your profile folders, or take it out. */
export default function AddToFolderModal({ type, id }: AddToFolderModalProps) {
  const dialog = useDialogContext();
  const utils = trpc.useUtils();
  const currentUser = useCurrentUser();
  const [search, setSearch] = useState('');
  const [newName, setNewName] = useState('');
  const [checked, setChecked] = useState<Set<number> | null>(null);

  const { data: folders = [], isLoading } = trpc.profileFolders.getForItem.useQuery({ type, id });
  useEffect(() => {
    if (!isLoading && checked === null)
      setChecked(new Set(folders.filter((folder) => folder.contains).map((folder) => folder.id)));
  }, [folders, isLoading, checked]);

  const create = trpc.profileFolders.create.useMutation({
    onSuccess: async (folder) => {
      setNewName('');
      setChecked((current) => new Set([...(current ?? []), folder.id]));
      await utils.profileFolders.getForItem.invalidate({ type, id });
    },
    onError: (error) =>
      showErrorNotification({
        title: 'Could not create the folder',
        error: new Error(error.message),
      }),
  });
  const save = trpc.collection.saveItem.useMutation();

  const term = search.trim().toLowerCase();
  // A checked folder stays listed, so filtering never hides a change still waiting to be saved.
  const shown = folders.filter(
    (folder) => !term || folder.name.toLowerCase().includes(term) || checked?.has(folder.id)
  );
  const toggle = (folderId: number) =>
    setChecked((current) => {
      const next = new Set(current ?? []);
      if (next.has(folderId)) next.delete(folderId);
      else next.add(folderId);
      return next;
    });

  const added = folders.filter((folder) => !folder.contains && checked?.has(folder.id));
  const removed = folders.filter((folder) => folder.contains && !checked?.has(folder.id));
  const submit = async () => {
    if (!added.length && !removed.length) return dialog.onClose();
    try {
      await save.mutateAsync({
        type: CollectionType[type],
        [idField[type]]: id,
        collections: added.map((folder) => ({ collectionId: folder.id })),
        removeFromCollectionIds: removed.map((folder) => folder.id),
      });
      await Promise.all([
        utils.profileFolders.getForItem.invalidate({ type, id }),
        currentUser && utils.profileFolders.getAll.invalidate({ userId: currentUser.id }),
        utils.profileFolders.get.invalidate(),
      ]);
      showSuccessNotification({ message: 'Folders updated' });
      dialog.onClose();
    } catch (error) {
      showErrorNotification({ title: 'Could not update your folders', error: error as Error });
    }
  };

  return (
    <Modal {...dialog} title="Add to folder" size="sm">
      <Stack gap="sm">
        {folders.length > 6 && (
          <TextInput
            size="xs"
            placeholder="Find a folder"
            leftSection={<IconSearch size={14} />}
            value={search}
            onChange={(event) => setSearch(event.currentTarget.value)}
          />
        )}
        {isLoading || checked === null ? (
          <Center py="md">
            <Loader size="sm" />
          </Center>
        ) : folders.length === 0 ? (
          <Text size="sm" c="dimmed" ta="center" py="sm">
            You have no folders yet. Name one below to start.
          </Text>
        ) : (
          <ScrollArea.Autosize mah={320}>
            <Stack gap={6}>
              {shown.map((folder) => (
                <Checkbox
                  key={folder.id}
                  checked={checked.has(folder.id)}
                  onChange={() => toggle(folder.id)}
                  label={
                    <Group gap={6} wrap="nowrap">
                      <Text size="sm" lineClamp={1}>
                        {folder.name}
                      </Text>
                      {folder.read !== CollectionReadConfiguration.Public && (
                        <IconLock
                          size={12}
                          className="shrink-0 text-gray-6"
                          aria-label="Not public"
                        />
                      )}
                    </Group>
                  }
                />
              ))}
              {shown.length === 0 && (
                <Text size="sm" c="dimmed">
                  No folder matches &quot;{search.trim()}&quot;.
                </Text>
              )}
            </Stack>
          </ScrollArea.Autosize>
        )}

        <form
          className="flex gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (newName.trim()) create.mutate({ name: newName.trim() });
          }}
        >
          <TextInput
            className="flex-1"
            size="xs"
            placeholder="New folder name"
            maxLength={profileFolderLimits.name}
            value={newName}
            onChange={(event) => setNewName(event.currentTarget.value)}
          />
          <Button
            type="submit"
            size="xs"
            variant="light"
            leftSection={<IconPlus size={14} />}
            loading={create.isPending}
            disabled={!newName.trim()}
          >
            Create
          </Button>
        </form>

        <Group justify="flex-end">
          <Button variant="default" onClick={dialog.onClose} disabled={save.isPending}>
            Cancel
          </Button>
          <Button onClick={submit} loading={save.isPending} disabled={checked === null}>
            Save
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}
