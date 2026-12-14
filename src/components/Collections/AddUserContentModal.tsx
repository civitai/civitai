import {
  Anchor,
  AspectRatio,
  Button,
  Checkbox,
  Divider,
  Group,
  Modal,
  Select,
  Stack,
  Text,
  useComputedColorScheme,
  useMantineTheme,
} from '@mantine/core';
import { IconInfoCircle } from '@tabler/icons-react';
import { useCallback, useState, memo } from 'react';
import { create } from 'zustand';
import { immer } from 'zustand/middleware/immer';
import { AlertWithIcon } from '~/components/AlertWithIcon/AlertWithIcon';
import { useDialogContext } from '~/components/Dialog/DialogProvider';
import { EdgeMedia } from '~/components/EdgeMedia/EdgeMedia';
import ImagesInfinite from '~/components/Image/Infinite/ImagesInfinite';
import { ImageMetaPopover2 } from '~/components/Image/Meta/ImageMetaPopover';
import { ImageGuard2 } from '~/components/ImageGuard/ImageGuard2';
import { MediaHash } from '~/components/ImageHash/ImageHash';
import { MasonryContainer } from '~/components/MasonryColumns/MasonryContainer';
import { MasonryProvider } from '~/components/MasonryColumns/MasonryProvider';
import { MasonryCard } from '~/components/MasonryGrid/MasonryCard';
import { NextLink as Link } from '~/components/NextLink/NextLink';
import { ScrollArea as ScrollAreaProvider } from '~/components/ScrollArea/ScrollArea';
import { useCFImageUpload } from '~/hooks/useCFImageUpload';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { constants } from '~/server/common/constants';
import { ImageSort } from '~/server/common/enums';
import {
  addSimpleImagePostInput,
  BULK_SAVE_MAX_ITEMS,
  bulkSaveCollectionItemsInput,
} from '~/server/schema/collection.schema';
import { CollectionType } from '~/shared/utils/prisma/enums';
import type { ImageGetInfinite } from '~/types/router';
import { showErrorNotification, showSuccessNotification } from '~/utils/notifications';
import { trpc } from '~/utils/trpc';
import { useCollection } from './collection.utils';
import clsx from 'clsx';
import { LegacyActionIcon } from '~/components/LegacyActionIcon/LegacyActionIcon';
import { ownContentPickerFilters } from '~/components/Image/image.utils';
import { guardLabelFor, SongCardArt } from '~/components/Cards/SongCardArt';

export function AddUserContentModal({ collectionId }: Props) {
  const dialog = useDialogContext();
  const currentUser = useCurrentUser();
  const queryUtils = trpc.useUtils();
  const { collection } = useCollection(collectionId);
  const selected = useStore((state) => Object.keys(state.selected).map(Number));
  const deselectAll = useStore((state) => state.deselectAll);
  const [error, setError] = useState('');
  const [tagId, setTagId] = useState<number | null>(null);
  const theme = useMantineTheme();
  const colorScheme = useComputedColorScheme('dark');

  const { files, resetFiles } = useCFImageUpload();

  const handleClose = () => {
    resetFiles();
    dialog.onClose();
    deselectAll();
    setError('');
  };

  const addSimpleImagePostCollectionMutation = trpc.collection.addSimpleImagePost.useMutation();
  const handleSubmitUploads = () => {
    setError('');
    const filteredImages = files.filter((file) => file.status === 'success');
    const data = { collectionId, images: filteredImages };
    // Manually check for input errors
    const results = addSimpleImagePostInput.safeParse(data);
    if (!results.success) {
      setError(
        filteredImages.length > BULK_SAVE_MAX_ITEMS
          ? `You can upload up to ${BULK_SAVE_MAX_ITEMS} images at a time`
          : 'You must upload or select at least one image.'
      );
      return;
    }

    addSimpleImagePostCollectionMutation.mutate(
      { collectionId, images: filteredImages },
      {
        onSuccess: async (data) => {
          handleClose();
          showSuccessNotification({
            autoClose: 10000, // 10s
            title: 'Your media has been successfully added to this collection.',
            message: (
              <Stack>
                <Text>
                  <Anchor href={`/posts/${data.post.id}/edit`}>Click here</Anchor> to add tags and
                  descriptions to your images.
                </Text>
              </Stack>
            ),
          });
          await queryUtils.image.getInfinite.invalidate();
          await queryUtils.collection.getById.invalidate({ id: collectionId });
          await queryUtils.collection.getEntryCount.invalidate({ id: collectionId });
          await queryUtils.collection.getAllUser.invalidate();
        },
        onError(error) {
          showErrorNotification({
            title: 'Unable to add images to collection',
            error: new Error(error.message),
          });
        },
      }
    );
  };

  const saveCollectionItemsMutation = trpc.collection.bulkSaveItems.useMutation();
  const handleSubmitExisting = () => {
    setError('');
    const data = { collectionId, imageIds: selected, tagId };
    // Manually check for input errors
    const results = bulkSaveCollectionItemsInput.safeParse(data);
    if (!results.success) {
      setError(
        selected.length > BULK_SAVE_MAX_ITEMS
          ? `You can add up to ${BULK_SAVE_MAX_ITEMS} images at a time`
          : 'You must upload or select at least one image'
      );
      return;
    }

    saveCollectionItemsMutation.mutate(data, {
      onSuccess: async () => {
        handleClose();
        await queryUtils.collection.getEntryCount.invalidate({ id: collectionId });
        await queryUtils.image.getInfinite.invalidate();
        if (collection?.type === CollectionType.Music)
          await queryUtils.user.getBookmarkedSongs.invalidate();
      },
      onError(error) {
        showErrorNotification({
          title: 'Unable to add images to collection',
          error: new Error(error.message),
        });
      },
    });
  };

  const uploading = files.some((file) => file.status === 'uploading');
  const loading =
    uploading ||
    addSimpleImagePostCollectionMutation.isPending ||
    saveCollectionItemsMutation.isPending;
  const availableTags = (collection?.tags ?? []).filter((t) => !t.filterableOnly);

  return (
    <Modal {...dialog} title="Add images to collection" size="80%" onClose={handleClose} centered>
      <Stack gap="xl">
        {error && (
          <AlertWithIcon color="red" iconColor="red" size="sm" icon={<IconInfoCircle size={16} />}>
            {error}
          </AlertWithIcon>
        )}

        <Button
          component={Link}
          href={`/posts/create?collectionId=${collectionId}`}
          onClick={() => dialog.onClose()}
        >
          Create a new image post
        </Button>

        <Divider label="or select from your library" labelPosition="center" />
        <ScrollAreaProvider style={{ maxHeight: '440px', overflowY: 'auto' }}>
          <MasonryProvider
            columnWidth={constants.cardSizes.image}
            maxColumnCount={4}
            maxSingleColumnWidth={450}
          >
            <MasonryContainer m={0} p={0} px={0}>
              <ImagesInfinite
                filters={{
                  // The feed carves out the caller's own unpublished posts, which is right
                  // for a profile and wrong for a picker: an unpublished image cannot be
                  // added to a collection. `ownContentPickerFilters` also routes this
                  // picker off the search index — see its docblock.
                  ...ownContentPickerFilters(currentUser?.id),
                  collectionId: undefined,
                  period: 'AllTime',
                  sort: ImageSort.Newest,
                  hidden: undefined,
                  types: undefined,
                  withMeta: undefined,
                  followed: undefined,
                  fromPlatform: undefined,
                  hideAutoResources: undefined,
                  hideManualResources: undefined,
                }}
                renderItem={SelectableImageCardMemoized}
                disableStoreFilters
              />
            </MasonryContainer>
          </MasonryProvider>
        </ScrollAreaProvider>
        {(availableTags?.length ?? 0) > 0 && (
          <Select
            label="Please select what category of the contest you are participating in."
            withAsterisk={!collection?.metadata?.disableTagRequired}
            placeholder="Select a category for your submission"
            data={(availableTags ?? []).map((tag) => ({
              value: tag.id.toString(),
              label: tag.name,
            }))}
            onChange={(value) => setTagId(value ? Number(value) : null)}
            value={tagId?.toString() ?? null}
            clearable
          />
        )}
        <Group
          gap="xs"
          justify="flex-end"
          mx="-lg"
          px="lg"
          pt="lg"
          style={{
            borderTop: `1px solid ${
              colorScheme === 'dark' ? theme.colors.dark[4] : theme.colors.gray[2]
            }`,
          }}
        >
          <Button variant="default" onClick={handleClose}>
            Cancel
          </Button>
          <Button
            onClick={selected.length > 0 ? handleSubmitExisting : handleSubmitUploads}
            loading={loading}
          >
            Add
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

type Props = { collectionId: number };

export function SelectableImageCard({ data: image }: { data: ImageGetInfinite[number] }) {
  const toggleSelected = useStore((state) => state.toggleSelected);
  const selected = useStore(useCallback((state) => !!state.selected[image.id], [image.id]));

  return (
    <MasonryCard
      shadow="sm"
      onClick={() => toggleSelected(image.id)}
      className={clsx('cursor-pointer', { ['opacity-60']: selected })}
      withBorder
    >
      <div style={{ position: 'relative' }}>
        <ImageGuard2 image={image} explainLabel={guardLabelFor(image.type)}>
          {(safe) => (
            <>
              <ImageGuard2.BlurToggle className="absolute left-2 top-2 z-10" />
              {image.type === 'audio' ? (
                <AspectRatio ratio={1}>
                  <SongCardArt
                    songId={image.id}
                    showCover={safe}
                    width={225}
                    iconSize={48}
                    className="size-full"
                    gradient
                  />
                </AspectRatio>
              ) : !safe ? (
                <AspectRatio ratio={(image?.width ?? 1) / (image?.height ?? 1)}>
                  <MediaHash {...image} />
                </AspectRatio>
              ) : (
                <EdgeMedia
                  src={image.url}
                  name={image.name ?? image.id.toString()}
                  alt={image.name ?? undefined}
                  type={image.type}
                  width={450}
                  placeholder="empty"
                  style={{ width: '100%' }}
                />
              )}
            </>
          )}
        </ImageGuard2>

        <Checkbox
          size="lg"
          checked={selected}
          style={{ position: 'absolute', top: 5, right: 5 }}
          readOnly
        />
        {image.hasMeta && (
          <div className="absolute bottom-0.5 right-0.5 z-10">
            <ImageMetaPopover2 imageId={image.id} type={image.type}>
              <LegacyActionIcon component="div" variant="light" color="dark" size="lg">
                <IconInfoCircle color="white" strokeWidth={2.5} size={26} />
              </LegacyActionIcon>
            </ImageMetaPopover2>
          </div>
        )}
      </div>
    </MasonryCard>
  );
}

const SelectableImageCardMemoized = memo(SelectableImageCard);

type StoreState = {
  selected: Record<number, boolean>;
  getSelected: () => number[];
  toggleSelected: (value: number) => void;
  selectMany: (values: number[]) => void;
  deselectAll: () => void;
};

const useStore = create<StoreState>()(
  immer((set, get) => ({
    selected: {},
    getSelected: () => {
      const dict = get().selected;
      return Object.keys(dict).map(Number);
    },
    toggleSelected: (value) => {
      set((state) => {
        if (state.selected[value]) delete state.selected[value];
        else state.selected[value] = true;
      });
    },
    selectMany: (values) => {
      set((state) => {
        values.map((value) => {
          state.selected[value] = true;
        });
      });
    },
    deselectAll: () => {
      set((state) => {
        state.selected = {};
      });
    },
  }))
);
