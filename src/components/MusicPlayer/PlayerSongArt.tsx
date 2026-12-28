import clsx from 'clsx';
import type { ComponentProps } from 'react';
import { CoverGuard } from '~/components/Music/CoverGuard';
import { SongArt } from '~/components/MusicPlayer/MusicPlayerParts';
import type { PlayerSongCover } from '~/server/services/post.service';

/** A song's cover in the player, blurred when the viewer blurs its level. */
export function PlayerSongArt({
  cover,
  explain,
  ...art
}: {
  cover?: PlayerSongCover;
  /** Draws the label and Show button, centred on the nearest positioned parent. */
  explain?: boolean;
} & Omit<ComponentProps<typeof SongArt>, 'url'>) {
  return (
    <CoverGuard cover={cover} compact={!explain}>
      {({ shown, blurredArt }) =>
        shown ? (
          <SongArt url={cover?.url} {...art} />
        ) : (
          <div
            data-testid="player-cover-blurred"
            className={clsx(
              'relative shrink-0 overflow-hidden bg-gray-2 dark:bg-dark-5',
              art.className
            )}
          >
            {blurredArt}
          </div>
        )
      }
    </CoverGuard>
  );
}
