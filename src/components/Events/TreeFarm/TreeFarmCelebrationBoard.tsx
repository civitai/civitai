import { SegmentedControl, Text } from '@mantine/core';
import clsx from 'clsx';
import { EventLeaderboard } from '~/components/Events/Leaderboard/EventLeaderboard';
import type { EventScoreUnit } from '~/components/Events/Leaderboard/EventScoreCards';
import {
  EventScorePodiumCard,
  EventScoreRow,
} from '~/components/Events/Leaderboard/EventScoreCards';
import { useTreeFarmLeaderboard, useTreeFarmMyRanks } from './tree-farm.data';
import type { TreeFarmBoard } from './tree-farm.types';
import styles from './TreeFarm.module.scss';

const BOARDS: Record<TreeFarmBoard, { label: string; unit: EventScoreUnit; empty: string }> = {
  ornaments: {
    label: 'Ornaments hung',
    unit: { one: 'ornament', other: 'ornaments' },
    empty: 'No ornaments hung yet. Hang the first one.',
  },
  trees: {
    label: 'Trees helped ship',
    unit: { one: 'tree', other: 'trees' },
    empty: 'No trees shipped yet. Every ornament brings one closer.',
  },
};
const FALLBACK_NAME = 'A tree farmer';

export function TreeFarmBoardTabs({
  board,
  onChange,
}: {
  board: TreeFarmBoard;
  onChange: (board: TreeFarmBoard) => void;
}) {
  return (
    <SegmentedControl
      fullWidth
      value={board}
      onChange={(v) => onChange(v as TreeFarmBoard)}
      data={(Object.keys(BOARDS) as TreeFarmBoard[]).map((b) => ({
        value: b,
        label: BOARDS[b].label,
      }))}
    />
  );
}

/** One Tree Farm board on the shared event board: the top three on a podium, then a list. */
export function TreeFarmCelebrationBoard({
  board,
  limit,
  signedIn,
}: {
  board: TreeFarmBoard;
  limit: number;
  signedIn: boolean;
}) {
  const { data } = useTreeFarmLeaderboard(board, limit);
  const { data: ranks } = useTreeFarmMyRanks();
  const { unit, empty } = BOARDS[board];
  const mine = signedIn ? ranks[board] : null;
  const rows = data.rows.map((r, i) => ({
    key: r.user?.id ?? `gone-${i}`,
    score: r.count,
    user: r.user,
  }));

  return (
    <div className="flex flex-col gap-3 @container">
      {rows.length === 0 ? (
        <Text size="sm" c="gray.4" ta="center" py="md">
          {empty}
        </Text>
      ) : (
        <EventLeaderboard
          items={rows}
          getKey={(r) => r.key}
          rest="list"
          testId="tree-farm-board"
          renderPodium={(entry, _i, className) => (
            <EventScorePodiumCard
              entry={entry}
              unit={unit}
              fallbackName={FALLBACK_NAME}
              className={clsx(styles.tile, className)}
            />
          )}
          renderRest={(entry) => (
            <EventScoreRow
              entry={entry}
              unit={unit}
              fallbackName={FALLBACK_NAME}
              className={styles.tile}
            />
          )}
        />
      )}
      {mine && mine.count > 0 && (
        <Text size="sm" c="gray.3" ta="center">
          You: {mine.count} {mine.count === 1 ? unit.one : unit.other}. Thank you!
        </Text>
      )}
    </div>
  );
}
