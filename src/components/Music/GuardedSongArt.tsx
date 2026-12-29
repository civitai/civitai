import clsx from 'clsx';
import type { ComponentProps } from 'react';
import { CoverGuard } from '~/components/Music/CoverGuard';
import { SongArt } from '~/components/MusicPlayer/MusicPlayerParts';
import type { PlayerSongCover } from '~/server/services/post.service';

/** A song's cover, blurred when the viewer blurs its level. */
export function GuardedSongArt({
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
            data-testid="song-cover-blurred"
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

/**
 * The eye over a blurred `GuardedSongArt`, gone once the cover shows. For art inside a link or a
 * button, which can't hold another button: render it beside that element, in a positioned parent,
 * with `className` giving it the art's place and size.
 */
export function SongArtEye({ cover, className }: { cover?: PlayerSongCover; className?: string }) {
  return (
    <CoverGuard cover={cover} compact>
      {({ toggle }) =>
        toggle ? (
          <div
            className={clsx('absolute flex items-center justify-center overflow-hidden', className)}
          >
            {toggle}
          </div>
        ) : (
          <></>
        )
      }
    </CoverGuard>
  );
}
