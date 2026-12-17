import { Button, Text } from '@mantine/core';
import { IconTruckDelivery } from '@tabler/icons-react';
import clsx from 'clsx';
import { EventSectionHeading } from '~/components/Events/ScoredEvent/EventSectionHeading';
import { memo, useEffect } from 'react';
import { ImageStickerOverlay } from '~/components/Sticker/ImageStickerOverlay';
import { StickerPlacementBatchProvider } from '~/components/Sticker/StickerPlacementBatchProvider';
import { SpotlightGlow, SpotlightSurface } from '~/components/SpotlightCard/SpotlightBorderCard';
import styles from './TreeFarm.module.scss';
import { TreeFarmMeter } from './TreeFarmMeter';
import { TreeFarmOrnamentTray } from './TreeFarmOrnamentTray';
import { IconTreeFarmPine } from './TreeFarmPineIcon';
import { TreeFarmTreeImage } from './TreeFarmTreeImage';
import { TreeFarmTreesPerHour } from './TreeFarmTreesPerHour';
import { useNow, useTreeFarmLine } from './tree-farm.data';
import { useTreeFarmLiveSurface, useTreeLeaving } from './tree-farm-live';
import { treeElementId, useRefreshAfterHang } from './tree-farm.hang';
import { useTreeFarmImagesStore } from './tree-farm.store';
import type { TreeFarmTree } from './tree-farm.types';
import { TREE_CAPACITY } from './tree-farm.types';
import { formatCountdown, secondsUntil, treeFill } from './tree-farm.utils';

export function TreeFarmLineSection() {
  const {
    data: { trees, ornamentScale },
  } = useTreeFarmLine();
  const surfaceRef = useTreeFarmLiveSurface<HTMLElement>();
  useRefreshAfterHang(trees);
  const { syncLine, setOrnamentScale } = useTreeFarmImagesStore.getState();
  // Trees are unpublished drafts, so the placement space only accepts them once the client says so.
  useEffect(() => syncLine(trees), [trees, syncLine]);
  useEffect(() => setOrnamentScale(ornamentScale), [ornamentScale, setOrnamentScale]);
  return (
    <section
      ref={surfaceRef}
      id="the-line"
      className="flex scroll-mt-20 flex-col gap-4"
      aria-label="The line"
    >
      <EventSectionHeading
        icon={IconTreeFarmPine}
        color="yellow"
        title="The line"
        subtitle="20 ornaments per tree. A full tree ships to the feed."
      >
        <Button
          onClick={() =>
            document.getElementById('shipped-trees')?.scrollIntoView({ behavior: 'smooth' })
          }
          variant="light"
          radius="xl"
          leftSection={<IconTruckDelivery size={16} />}
        >
          See shipped trees
        </Button>
      </EventSectionHeading>
      <StickerPlacementBatchProvider imageIds={trees.map((t) => t.imageId)} alwaysFetch>
        <div className="grid grid-cols-1 gap-4 @sm:grid-cols-3">
          {trees.map((tree) => (
            <TreeCard key={tree.treeId} tree={tree} />
          ))}
        </div>
      </StickerPlacementBatchProvider>
      <TreeFarmTreesPerHour />
    </section>
  );
}

// Memoized so a page re-render skips the trees. A push still redraws every tree's ornament overlay,
// because it rewrites the placement batch they all read.
export const TreeCard = memo(function TreeCard({
  tree,
  title = `Tree ${tree.number}`,
  byline,
  trayLabel,
  footer,
}: {
  tree: TreeFarmTree;
  title?: string;
  byline?: React.ReactNode;
  trayLabel?: string;
  footer?: React.ReactNode;
}) {
  const full = tree.status === 'full';
  const leaving = useTreeLeaving(tree.treeId);
  return (
    <SpotlightSurface
      id={treeElementId(tree)}
      className={clsx(
        styles.surface,
        leaving && styles.leaving,
        'flex flex-col gap-3 rounded-2xl p-3'
      )}
    >
      <div className={styles.treeImage}>
        <TreeFarmTreeImage
          tree={tree}
          width={450}
          alt={title}
          className="block h-auto w-full rounded-[inherit]"
        />
        <ImageStickerOverlay imageId={tree.imageId} alwaysShow revealOnce compactChrome />
        {full && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-1 rounded-[inherit] bg-black/60">
            <IconTruckDelivery size={32} />
            <ShipCountdown shipsAt={tree.shipsAt} />
          </div>
        )}
      </div>
      <div>
        <div className="mb-1 flex items-baseline justify-between">
          <Text size="sm" fw={700}>
            {title}
          </Text>
          <Text size="sm" fw={800} aria-label={`${tree.ornaments} of ${TREE_CAPACITY} ornaments`}>
            {tree.ornaments} / {TREE_CAPACITY}
          </Text>
        </div>
        <TreeFarmMeter fraction={treeFill(tree)} label={`${title} fill`} />
      </div>
      {byline}
      <TreeFarmOrnamentTray tree={tree} label={trayLabel} />
      {footer}
      <SpotlightGlow
        color="rgb(255 255 255 / 0.1)"
        size={360}
        fade={45}
        duration={300}
        className="inset-0 rounded-[inherit]"
      />
    </SpotlightSurface>
  );
});

// The 1 Hz clock lives here, so a tick redraws one line of text rather than every tree and its ornaments.
function ShipCountdown({ shipsAt }: { shipsAt: TreeFarmTree['shipsAt'] }) {
  const seconds = secondsUntil(shipsAt, useNow(true));
  return <Text fw={800}>Shipping {seconds != null ? formatCountdown(seconds) : ''}</Text>;
}
