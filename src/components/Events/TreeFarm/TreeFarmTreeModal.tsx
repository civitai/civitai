import { useEffect, useState } from 'react';
import { useQueryUserCosmetics } from '~/components/Cosmetics/cosmetics.util';
import { Button, Modal, Stack, Text } from '@mantine/core';
import { IconSnowflake } from '@tabler/icons-react';
import { useDialogContext } from '~/components/Dialog/DialogProvider';
import { ImageStickerOverlay } from '~/components/Sticker/ImageStickerOverlay';
import { StickerPlacementBatchProvider } from '~/components/Sticker/StickerPlacementBatchProvider';
import { resolveOwnedStickers, useOwnedSticker } from '~/components/Sticker/sticker.util';
import { showErrorNotification } from '~/utils/notifications';
import { useStickerPlacementDraftStore } from '~/store/sticker-placement-draft.store';
import { useTreeFarmImagesStore } from './tree-farm.store';
import { useTreeFarmAccess, useTreeFarmMine } from './tree-farm.data';
import { TreeFarmMeter } from './TreeFarmMeter';
import { TreeFarmTreeImage } from './TreeFarmTreeImage';
import type { TreeFarmTree } from './tree-farm.types';
import { TREE_CAPACITY } from './tree-farm.types';
import { DEFAULT_SPOT, nextOrnament, treeFill } from './tree-farm.utils';

/**
 * A line tree is an unpublished draft, so the image page will not serve it: it is drawn from the
 * line's own image and hung with the existing sticker placer.
 */
export default function TreeFarmTreeModal({ tree }: { tree: TreeFarmTree }) {
  const dialog = useDialogContext();
  const open = useStickerPlacementDraftStore((s) => s.open);
  const mark = useTreeFarmImagesStore((s) => s.mark);
  useEffect(() => mark(tree.imageId), [mark, tree.imageId]);
  const begin = useStickerPlacementDraftStore((s) => s.begin);
  const { data: mine } = useTreeFarmMine();
  const { canPlay } = useTreeFarmAccess();
  const ornament = nextOrnament(mine);
  const full = tree.status === 'full';

  const { sticker } = useOwnedSticker({ includeOrnaments: true });
  const { refetch: refetchCosmetics } = useQueryUserCosmetics();
  const [loadingArt, setLoadingArt] = useState(false);

  // The draft draws the ornament from the owned cosmetics; one claimed since they were read is not
  // in them yet, so read them again before drafting rather than drafting something invisible.
  const hang = async () => {
    if (ornament == null) return;
    let owned = sticker.some((s) => s.id === ornament);
    if (!owned) {
      setLoadingArt(true);
      const { data } = await refetchCosmetics();
      setLoadingArt(false);
      owned = resolveOwnedStickers(data?.sticker ?? [], true).some((s) => s.id === ornament);
    }
    if (!owned) {
      showErrorNotification({
        title: 'Ornament not ready',
        error: new Error('We could not load your ornament. Reload the page and try again.'),
      });
      return;
    }
    open(tree.imageId);
    begin(ornament, DEFAULT_SPOT);
  };

  return (
    <Modal {...dialog} title={`Tree ${tree.slot + 1}`} size="lg" radius="md" centered>
      <Stack gap="md">
        <StickerPlacementBatchProvider imageIds={[tree.imageId]}>
          <div className="relative mx-auto w-full max-w-[420px]">
            <TreeFarmTreeImage
              tree={tree}
              width={420}
              alt={`Tree ${tree.slot + 1}`}
              className="block h-auto w-full rounded-md"
            />
            <ImageStickerOverlay imageId={tree.imageId} />
          </div>
        </StickerPlacementBatchProvider>
        <div>
          <Text size="sm" fw={700} mb={4}>
            {tree.ornaments}/{TREE_CAPACITY} ornaments
          </Text>
          <TreeFarmMeter fraction={treeFill(tree)} label="Tree fill" />
        </div>
        <Button
          size="md"
          radius="xl"
          color="red"
          leftSection={<IconSnowflake size={18} />}
          disabled={full || ornament == null || !canPlay}
          loading={loadingArt}
          onClick={hang}
        >
          {full
            ? 'Loading onto the truck'
            : ornament == null
            ? 'All ornaments used today'
            : 'Hang an ornament'}
        </Button>
      </Stack>
    </Modal>
  );
}
