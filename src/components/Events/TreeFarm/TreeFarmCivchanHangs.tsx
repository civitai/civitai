import { Loader, Text, UnstyledButton } from '@mantine/core';
import clsx from 'clsx';
import { useEffect, useState, type ReactNode } from 'react';
import { EdgeImage } from '~/components/EdgeMedia/EdgeImage';
import { Popover } from '~/components/MantineOverlays';
import { NextLink } from '~/components/NextLink/NextLink';
import { imageWithStickersUrl } from '~/components/Placement/queue-routes';
import { useStickerHighlight } from '~/store/sticker-highlight.store';
import type { RouterOutput } from '~/types/router';
import { trpc } from '~/utils/trpc';
import { treeElementId } from './tree-farm.hang';
import type { TreeFarmMyOrnament } from './tree-farm.types';

type CivchanHang = RouterOutput['treeFarm']['getMyCivchanHangs'][number];

export type CivchanHangTree = {
  imageId: number;
  imageUrl: string | null;
  treeId: number | null;
  treeStatus: string | null;
  treeNumber: number | null;
  hangs: CivchanHang[];
  /** The hangs still on the tree, which its link rings. */
  liveIds: number[];
};

/** Where a tree in the list goes: its image page once shipped, its place on this page while on the line. */
export function civchanTreeTarget(tree: CivchanHangTree) {
  if (tree.imageUrl === null || !tree.liveIds.length) return null;
  if (tree.treeStatus === 'shipped')
    return { kind: 'image', href: imageWithStickersUrl(tree.imageId, tree.liveIds) } as const;
  // A line tree is a draft post, so its image page refuses everyone but the official account.
  if (tree.treeId !== null)
    return { kind: 'line', anchor: treeElementId({ treeId: tree.treeId }) } as const;
  return null;
}

/** Today's hangs by tree, in the order she first reached each (newest first, as the server sends). */
export function groupCivchanHangs(hangs: CivchanHang[]): CivchanHangTree[] {
  const trees = new Map<number, CivchanHangTree>();
  for (const hang of hangs) {
    let tree = trees.get(hang.imageId);
    if (!tree) {
      tree = {
        imageId: hang.imageId,
        imageUrl: hang.imageUrl,
        treeId: hang.treeId,
        treeStatus: hang.treeStatus,
        treeNumber: hang.treeNumber,
        hangs: [],
        liveIds: [],
      };
      trees.set(hang.imageId, tree);
    }
    tree.hangs.push(hang);
    if (!hang.removed) tree.liveIds.push(hang.placementId);
  }
  return [...trees.values()];
}

/** How long a tree reached from the list keeps its ornaments ringed. */
const RING_MS = 8000;

/** "I hung N of your M today", opening the list of where each went. */
export function TreeFarmCivchanHangs({
  label,
  total,
  ornaments,
}: {
  label: string;
  /** The N, so a list the server capped says so. */
  total: number;
  ornaments: TreeFarmMyOrnament[];
}) {
  const [opened, setOpened] = useState(false);
  // Held here, not in the list: the ring outlives the popover closing on the way to the tree.
  const [ringed, setRinged] = useState<number[]>([]);
  useStickerHighlight(ringed);
  useEffect(() => {
    if (!ringed.length) return;
    const timer = setTimeout(() => setRinged([]), RING_MS);
    return () => clearTimeout(timer);
  }, [ringed]);
  return (
    <Popover
      opened={opened}
      onChange={setOpened}
      width={320}
      position="bottom-start"
      shadow="md"
      withinPortal
    >
      <Popover.Target>
        <UnstyledButton
          onClick={() => setOpened((o) => !o)}
          className="text-xs text-white/70 underline decoration-dotted underline-offset-2 hover:text-white"
          data-testid="civchan-hung-today"
          aria-expanded={opened}
        >
          {label}
        </UnstyledButton>
      </Popover.Target>
      <Popover.Dropdown p="xs">
        {opened && (
          <CivchanHangList
            total={total}
            ornaments={ornaments}
            onGoToLineTree={(anchor, ids) => {
              setRinged(ids);
              setOpened(false);
              // The line on screen can be older than the list: a tree that moved on is not there.
              (
                document.getElementById(anchor) ?? document.getElementById('the-line')
              )?.scrollIntoView({
                behavior: 'smooth',
                block: 'center',
              });
            }}
          />
        )}
      </Popover.Dropdown>
    </Popover>
  );
}

function CivchanHangList({
  total,
  ornaments,
  onGoToLineTree,
}: {
  total: number;
  ornaments: TreeFarmMyOrnament[];
  onGoToLineTree: (anchor: string, ids: number[]) => void;
}) {
  // Read afresh on every open: the N above it moves with every tick, and the cache never stales.
  const { data, isLoading, isError } = trpc.treeFarm.getMyCivchanHangs.useQuery(undefined, {
    staleTime: 0,
  });
  // The N comes from getMine, which her ticks do not refresh; a list that disagrees re-reads it.
  const utils = trpc.useUtils();
  const listed = data?.length;
  useEffect(() => {
    if (listed !== undefined && listed !== total) void utils.treeFarm.getMine.invalidate();
  }, [listed, total, utils]);
  if (isLoading) return <Loader size="sm" className="mx-auto block" />;
  if (isError)
    return <Text size="sm">I couldn&apos;t load where I hung them. Try again soon.</Text>;
  const hangs = data ?? [];
  const trees = groupCivchanHangs(hangs);
  if (!trees.length) return <Text size="sm">I haven&apos;t hung any today yet.</Text>;
  const art = new Map(ornaments.map((o) => [o.cosmeticId, o]));
  return (
    <>
      <ul className="flex max-h-80 flex-col gap-1 overflow-y-auto" data-testid="civchan-hang-list">
        {trees.map((tree) => {
          const target = civchanTreeTarget(tree);
          const body = <CivchanHangRow tree={tree} art={art} reachable={!!target} />;
          const rowClass = 'flex w-full items-center gap-2 rounded p-1 text-left hover:bg-white/5';
          let row: ReactNode = <div className="flex items-center gap-2 p-1 opacity-70">{body}</div>;
          if (target?.kind === 'image')
            row = (
              <NextLink href={target.href} className={rowClass} data-testid="civchan-hang-tree">
                {body}
              </NextLink>
            );
          else if (target?.kind === 'line')
            row = (
              <UnstyledButton
                className={rowClass}
                data-testid="civchan-hang-tree"
                onClick={() => onGoToLineTree(target.anchor, tree.liveIds)}
              >
                {body}
              </UnstyledButton>
            );
          return <li key={tree.imageId}>{row}</li>;
        })}
      </ul>
      {total > hangs.length && (
        <Text size="xs" c="dimmed" mt={4}>
          And {total - hangs.length} more earlier today.
        </Text>
      )}
    </>
  );
}

function CivchanHangRow({
  tree,
  art,
  reachable,
}: {
  tree: CivchanHangTree;
  art: Map<number, TreeFarmMyOrnament>;
  reachable: boolean;
}) {
  const note = !tree.liveIds.length
    ? 'Taken off the tree'
    : tree.treeStatus === 'shipping'
    ? 'Shipping…'
    : !reachable
    ? 'This tree is not shown'
    : tree.treeStatus === 'shipped'
    ? 'Shipped'
    : null;
  return (
    <>
      {tree.imageUrl ? (
        <EdgeImage
          src={tree.imageUrl}
          alt=""
          options={{ width: 96, anim: false, optimized: true }}
          className="size-10 flex-none rounded object-cover"
        />
      ) : (
        <div className="size-10 flex-none rounded bg-dark-5" />
      )}
      <div className="flex min-w-0 flex-1 flex-col">
        <Text size="sm" fw={600} truncate>
          {tree.treeNumber ? `Tree ${tree.treeNumber}` : 'A tree'}
        </Text>
        {note && (
          <Text size="xs" c="dimmed">
            {note}
          </Text>
        )}
      </div>
      <div className="flex flex-none -space-x-2">
        {tree.hangs.slice(0, 4).map((hang) => {
          const o = art.get(hang.cosmeticId);
          return o?.url ? (
            <EdgeImage
              key={hang.placementId}
              src={o.url}
              alt={o.name}
              title={o.name}
              options={{ width: 64, anim: false, optimized: true }}
              className={clsx('size-7 object-contain', hang.removed && 'opacity-40')}
            />
          ) : null;
        })}
        {tree.hangs.length > 4 && (
          <Text size="xs" c="dimmed" className="self-center pl-3">
            +{tree.hangs.length - 4}
          </Text>
        )}
      </div>
    </>
  );
}
