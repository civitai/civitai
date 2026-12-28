import { Button, Group, Modal, Stack } from '@mantine/core';
import { useState } from 'react';
import type { OwnItemsKind } from '~/components/Collections/collection-bulk-access';
import { useRefreshCollectionFeeds } from '~/components/Collections/collection.utils';
import { useDialogContext } from '~/components/Dialog/DialogProvider';
import { ShowcaseOwnItemsPicker } from '~/components/Profile/ShowcaseOwnItemsPicker';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { BULK_SAVE_MAX_ITEMS } from '~/server/schema/collection.schema';
import { CollectionType } from '~/shared/utils/prisma/enums';
import { showErrorNotification, showSuccessNotification } from '~/utils/notifications';
import { trpc } from '~/utils/trpc';

const idField = { Model: 'modelIds', Article: 'articleIds', Post: 'postIds' } as const;
const plural = { Model: 'models', Article: 'articles', Post: 'posts' } as const;

/**
 * Pick several of your own models, articles or posts and add them to one collection in a single
 * `bulkSaveItems` call. Image collections use AddUserContentModal, which also takes uploads.
 */
export default function AddOwnItemsModal({
  collectionId,
  kind,
}: {
  collectionId: number;
  kind: OwnItemsKind;
}) {
  const dialog = useDialogContext();
  const currentUser = useCurrentUser();
  const refreshCollectionFeeds = useRefreshCollectionFeeds();
  const [selected, setSelected] = useState<number[]>([]);
  const bulkSave = trpc.collection.bulkSaveItems.useMutation();

  if (!currentUser) return null;

  const toggle = ({ entityId }: { entityId: number }) =>
    setSelected((current) =>
      current.includes(entityId) ? current.filter((id) => id !== entityId) : [...current, entityId]
    );

  const submit = () =>
    bulkSave.mutate(
      { collectionId, [idField[kind]]: selected },
      {
        async onSuccess({ count }) {
          showSuccessNotification({
            message: `Added ${count} ${count === 1 ? kind.toLowerCase() : plural[kind]}`,
          });
          dialog.onClose();
          await refreshCollectionFeeds(CollectionType[kind], collectionId);
        },
        onError(error) {
          showErrorNotification({
            title: `Unable to add ${plural[kind]} to the collection`,
            error: new Error(error.message),
          });
        },
      }
    );

  return (
    <Modal {...dialog} title={`Add your ${plural[kind]}`} size="xl">
      <Stack gap="md">
        <ShowcaseOwnItemsPicker
          userId={currentUser.id}
          username={currentUser.username ?? ''}
          kinds={[kind]}
          selected={selected.map((entityId) => ({ entityType: kind, entityId }))}
          limit={BULK_SAVE_MAX_ITEMS}
          onToggle={toggle}
          listName="collection"
          fullMessage={`You can add up to ${BULK_SAVE_MAX_ITEMS} at a time.`}
        />
        <Group justify="flex-end" gap="xs">
          <Button variant="default" onClick={dialog.onClose}>
            Cancel
          </Button>
          <Button disabled={!selected.length} loading={bulkSave.isPending} onClick={submit}>
            {selected.length ? `Add ${selected.length}` : 'Add'}
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}
