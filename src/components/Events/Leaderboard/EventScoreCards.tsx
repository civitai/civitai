import { Text } from '@mantine/core';
import clsx from 'clsx';
import type { ComponentProps } from 'react';
import { EdgeImage } from '~/components/EdgeMedia/EdgeImage';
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
  /** A piece of event art shown beside their name, e.g. an ornament: the player's pick or the event's default. */
  art?: { url: string; name: string } | null;
};

function Art({ art, size }: { art: NonNullable<EventScoreEntry['art']>; size: number }) {
  return (
    <EdgeImage
      src={art.url}
      alt={art.name}
      title={art.name}
      options={{ height: size * 2, optimized: true }}
      style={{ height: size, width: 'auto' }}
      className="shrink-0 object-contain drop-shadow-md"
      data-testid="leaderboard-art"
    />
  );
}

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
        {entry.art && (
          <div className="absolute bottom-0 left-1/2 ml-6">
            <Art art={entry.art} size={44} />
          </div>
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
      {entry.art && <Art art={entry.art} size={28} />}
      <Score score={entry.score} unit={unit} size="sm" />
    </li>
  );
}
