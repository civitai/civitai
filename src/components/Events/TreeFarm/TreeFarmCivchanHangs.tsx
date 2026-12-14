import { Loader, Text, UnstyledButton } from '@mantine/core';
import { Popover } from '~/components/MantineOverlays';
import clsx from 'clsx';
import { useState } from 'react';
import { EdgeImage } from '~/components/EdgeMedia/EdgeImage';
import { NextLink } from '~/components/NextLink/NextLink';
import { imageWithStickersUrl } from '~/components/Placement/queue-routes';
import type { RouterOutput } from '~/types/router';
import { trpc } from '~/utils/trpc';
import type { TreeFarmMyOrnament } from './tree-farm.types';

type CivchanHang = RouterOutput['treeFarm']['getMyCivchanHangs'][number];

export type CivchanHangTree = {
  imageId: number;
  imageUrl: string | null;
  treeNumber: number | null;
  hangs: CivchanHang[];
  /** The hangs still on the tree, which its link rings. */
  liveIds: number[];
};

/** Today's hangs by tree, in the order she first reached each (newest first, as the server sends). */
export function groupCivchanHangs(hangs: CivchanHang[]): CivchanHangTree[] {
  const trees = new Map<number, CivchanHangTree>();
  for (const hang of hangs) {
    let tree = trees.get(hang.imageId);
    if (!tree) {
      tree = {
        imageId: hang.imageId,
        imageUrl: hang.imageUrl,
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

/** "I hung N of your M today", opening the list of where each went. */
export function TreeFarmCivchanHangs({
  label,
  ornaments,
}: {
  label: string;
  ornaments: TreeFarmMyOrnament[];
}) {
  const [opened, setOpened] = useState(false);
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
        {opened && <CivchanHangList ornaments={ornaments} />}
      </Popover.Dropdown>
    </Popover>
  );
}

function CivchanHangList({ ornaments }: { ornaments: TreeFarmMyOrnament[] }) {
  const { data, isLoading, isError } = trpc.treeFarm.getMyCivchanHangs.useQuery();
  if (isLoading) return <Loader size="sm" className="mx-auto block" />;
  if (isError)
    return <Text size="sm">I couldn&apos;t load where I hung them. Try again soon.</Text>;
  const trees = groupCivchanHangs(data ?? []);
  if (!trees.length) return <Text size="sm">I haven&apos;t hung any today yet.</Text>;
  const art = new Map(ornaments.map((o) => [o.cosmeticId, o]));
  return (
    <ul className="flex max-h-80 flex-col gap-1 overflow-y-auto" data-testid="civchan-hang-list">
      {trees.map((tree) => {
        const shown = tree.imageUrl !== null && tree.liveIds.length > 0;
        const body = (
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
              {!shown && (
                <Text size="xs" c="dimmed">
                  {tree.imageUrl ? 'Taken off the tree' : 'This tree is not shown'}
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
        return (
          <li key={tree.imageId}>
            {shown ? (
              <NextLink
                href={imageWithStickersUrl(tree.imageId, tree.liveIds)}
                className="flex items-center gap-2 rounded p-1 hover:bg-white/5"
                data-testid="civchan-hang-tree"
              >
                {body}
              </NextLink>
            ) : (
              <div className="flex items-center gap-2 p-1 opacity-70">{body}</div>
            )}
          </li>
        );
      })}
    </ul>
  );
}
