import { Text } from '@mantine/core';
import clsx from 'clsx';
import type { ComponentProps } from 'react';
import { UserAvatar } from '~/components/UserAvatar/UserAvatar';
import { numberWithCommas } from '~/utils/number-helpers';

type UserAvatarProps = ComponentProps<typeof UserAvatar>;

/** What a board scores: one number and its unit, e.g. `{ one: 'ornament', other: 'ornaments' }`. */
export type EventScoreUnit = { one: string; other: string };

/** Cards carry no position number: these boards celebrate everyone on them. */
export type EventScoreEntry = {
  score: number;
  /** Null when the account is gone: the row stays, unnamed. */
  user: NonNullable<UserAvatarProps['user']> | null;
};

function Score({ score, unit, size }: { score: number; unit: EventScoreUnit; size: 'lg' | 'sm' }) {
  return (
    <div className="flex shrink-0 items-baseline gap-1">
      <span
        className={clsx(
          'font-extrabold tabular-nums',
          size === 'lg' ? 'text-2xl leading-7' : 'text-base'
        )}
      >
        {numberWithCommas(score)}
      </span>
      <Text size="xs" c="dimmed" fw={700}>
        {score === 1 ? unit.one : unit.other}
      </Text>
    </div>
  );
}

function Name({ user, fallback }: { user: EventScoreEntry['user']; fallback: string }) {
  return user ? (
    <UserAvatar user={user} withUsername linkToProfile withDecorations={false} />
  ) : (
    <Text size="sm" c="dimmed">
      {fallback}
    </Text>
  );
}

/** A top-three entry: a large avatar, name and score. */
export function EventScorePodiumCard({
  entry,
  unit,
  fallbackName,
  className,
}: {
  entry: EventScoreEntry;
  unit: EventScoreUnit;
  fallbackName: string;
  className?: string;
}) {
  return (
    <div
      className={clsx('flex flex-col items-center gap-2 rounded-xl p-3', className)}
      data-testid="leaderboard-podium-card"
    >
      <div className="relative flex w-full items-center justify-center py-2">
        {entry.user && (
          <UserAvatar user={entry.user} avatarSize={72} withDecorations={false} linkToProfile />
        )}
      </div>
      <div className="flex min-w-0 max-w-full flex-col items-center gap-1">
        <Text fw={800} truncate maw="100%" c={entry.user ? undefined : 'dimmed'}>
          {entry.user?.username ?? fallbackName}
        </Text>
        <Score score={entry.score} unit={unit} size="lg" />
      </div>
    </div>
  );
}

/** An entry after the podium, as one row of a list. */
export function EventScoreRow({
  entry,
  unit,
  fallbackName,
  className,
}: {
  entry: EventScoreEntry;
  unit: EventScoreUnit;
  fallbackName: string;
  className?: string;
}) {
  return (
    <li
      className={clsx('flex items-center gap-3 rounded-lg px-3 py-2', className)}
      data-testid="leaderboard-row"
    >
      <div className="min-w-0 flex-1">
        <Name user={entry.user} fallback={fallbackName} />
      </div>
      <Score score={entry.score} unit={unit} size="sm" />
    </li>
  );
}
