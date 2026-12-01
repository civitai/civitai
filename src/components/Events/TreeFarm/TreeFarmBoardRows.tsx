import { Text } from '@mantine/core';
import clsx from 'clsx';
import { UserAvatar } from '~/components/UserAvatar/UserAvatar';
import styles from './TreeFarm.module.scss';
import type { TreeFarmBoard, TreeFarmLeaderboard } from './tree-farm.types';

export const BOARD_LABELS: Record<TreeFarmBoard, string> = {
  ornaments: 'Ornaments hung',
  trees: 'Trees helped',
};

export function TreeFarmBoardRows({ rows }: { rows: TreeFarmLeaderboard['rows'] }) {
  if (rows.length === 0)
    return (
      <Text size="sm" c="gray.4" ta="center" py="md">
        No one on the board yet. Hang the first ornament.
      </Text>
    );
  return (
    <ol className="m-0 flex list-none flex-col gap-1 p-0">
      {rows.map((r, i) => (
        <li
          key={r.user?.id ?? `gone-${i}`}
          className={clsx(styles.tile, 'flex items-center gap-3 rounded-lg px-3 py-2')}
        >
          <Text fw={800} w={28}>
            {r.rank}
          </Text>
          <div className="min-w-0 flex-1">
            {r.user ? (
              <UserAvatar userId={r.user.id} user={r.user} withUsername linkToProfile />
            ) : (
              <Text size="sm" c="gray.4">
                A tree farmer
              </Text>
            )}
          </div>
          <Text fw={800}>{r.count}</Text>
        </li>
      ))}
    </ol>
  );
}
