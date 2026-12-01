import { useEffect } from 'react';
import { Button, Modal, Stack, Text } from '@mantine/core';
import { IconSnowflake } from '@tabler/icons-react';
import { useDialogContext } from '~/components/Dialog/DialogProvider';
import { ImageStickerOverlay } from '~/components/Sticker/ImageStickerOverlay';
import { StickerPlacementBatchProvider } from '~/components/Sticker/StickerPlacementBatchProvider';
import { useStickerPlacementDraftStore } from '~/store/sticker-placement-draft.store';
import { useTreeFarmImagesStore } from './tree-farm.store';
import { useTreeFarmMine } from './tree-farm.data';
import { TreeFarmMeter } from './TreeFarmMeter';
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
  const ornament = nextOrnament(mine);
  const full = tree.status === 'full';

  const hang = () => {
    open(tree.imageId);
    if (ornament != null) begin(ornament, DEFAULT_SPOT);
  };

  return (
    <Modal {...dialog} title={`Tree ${tree.slot + 1}`} size="lg" radius="md" centered>
      <Stack gap="md">
        <StickerPlacementBatchProvider imageIds={[tree.imageId]}>
          <div className="relative mx-auto w-full max-w-[420px]">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={tree.image.url}
              alt={`Tree ${tree.slot + 1}`}
              width={tree.image.width}
              height={tree.image.height}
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
          disabled={full || ornament == null}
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
