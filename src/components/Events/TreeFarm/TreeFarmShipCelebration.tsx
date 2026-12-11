import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useBrowsingLevelDebounced } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import type { TreeFarmLinePush } from '~/shared/utils/tree-farm-live';
import { markTreesLeaving, shippedLineTrees } from './tree-farm-live';
import type { ShippedTreeLabel } from './tree-farm.ship-celebration';
import { createShipCelebrationQueue, shipBannerText } from './tree-farm.ship-celebration';
import styles from './TreeFarm.module.scss';

const SHOW_MS = 4_500;
const CONFETTI_PIECES = 70;
const CONFETTI_COLORS = ['yellow-4', 'red-6', 'blue-4', 'green-5', 'grape-6', 'gray-0'];

const shipListeners = new Set<(treeIds: number[]) => void>();

/** The line push handler for the event page: hands its shipped trees to the mounted celebration. */
export function celebrateShips(push: TreeFarmLinePush) {
  const treeIds = push.shipped;
  if (treeIds?.length) shipListeners.forEach((listener) => listener(treeIds));
}

/** Confetti across the page and a banner, when a line push ships trees. Mount once, on the event page. */
export function TreeFarmShipCelebration() {
  const queryClient = useQueryClient();
  // A ref, so a level change does not reset the queue's cooldown.
  const level = useBrowsingLevelDebounced();
  const browsingLevel = useRef(level);
  browsingLevel.current = level;
  const [shown, setShown] = useState<{ key: number; trees: ShippedTreeLabel[] } | null>(null);

  useEffect(() => {
    const queue = createShipCelebrationQueue((trees) => setShown({ key: Date.now(), trees }));
    // Synchronous with the push, before the line's re-read drops the trees from the cache.
    const listener = (treeIds: number[]) => {
      const trees = shippedLineTrees(queryClient, treeIds, browsingLevel.current);
      if (!trees.length) return;
      markTreesLeaving(trees.map((t) => t.treeId));
      queue.add(trees);
    };
    shipListeners.add(listener);
    return () => {
      shipListeners.delete(listener);
      queue.dispose();
    };
  }, [queryClient]);

  useEffect(() => {
    if (!shown) return;
    const timer = setTimeout(() => setShown(null), SHOW_MS);
    return () => clearTimeout(timer);
  }, [shown]);

  if (!shown) return null;
  return <Celebration key={shown.key} trees={shown.trees} />;
}

function Celebration({ trees }: { trees: ShippedTreeLabel[] }) {
  const pieces = useMemo(
    () =>
      Array.from({ length: CONFETTI_PIECES }, (_, i) => ({
        left: `${Math.random() * 100}%`,
        background: `var(--mantine-color-${CONFETTI_COLORS[i % CONFETTI_COLORS.length]})`,
        '--drift': `${Math.random() * 120 - 60}px`,
        '--spin': `${Math.random() * 720}deg`,
        animationDuration: `${2 + Math.random() * 1.4}s`,
        animationDelay: `${Math.random() * 0.8}s`,
      })),
    []
  );

  return (
    <>
      <div aria-hidden className={styles.shipConfetti}>
        {pieces.map((style, i) => (
          <i key={i} style={style as React.CSSProperties} />
        ))}
      </div>
      <div role="status" className={styles.shipBanner}>
        <span aria-hidden>🎄</span>
        {shipBannerText(trees)}
        <button
          type="button"
          onClick={() =>
            document.getElementById('shipped-trees')?.scrollIntoView({ behavior: 'smooth' })
          }
        >
          See it
        </button>
      </div>
    </>
  );
}
