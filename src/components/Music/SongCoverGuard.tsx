import clsx from 'clsx';
import type { ReactElement, ReactNode } from 'react';
import { useBrowsingLevelContext } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { ImageGuard2 } from '~/components/ImageGuard/ImageGuard2';
import { isBlurredLevel } from '~/components/ImageGuard/image-guard-level';
import { MediaHash } from '~/components/ImageHash/ImageHash';
import { useFeedSongCoverState } from '~/components/Music/FeedSongList';
import { useImageStore } from '~/store/image.store';

const NO_COVER = { id: 0, nsfwLevel: 0 };

type CoverGuard = {
  /** False while the cover is blurred. */
  shown: boolean;
  /** Fills the art's box over a blurred cover; null while it shows. */
  blurredArt: ReactNode;
  /** Shows or hides the cover; null when the viewer's settings don't blur it. */
  toggle: ReactNode;
};

/**
 * Blurs a song's cover by the cover's own level, not the song's: a song can be rated R for its
 * lyrics under a PG cover. Only the art is guarded, so the song still plays and opens.
 */
export function SongCoverGuard({
  songId,
  compact,
  children,
}: {
  songId: number;
  /** A thumbnail with no room for the label and Show button: `toggle` is a small round eye. */
  compact?: boolean;
  children: (guard: CoverGuard) => ReactElement;
}) {
  const { cover } = useFeedSongCoverState(songId);
  const { blurLevels } = useBrowsingLevelContext();
  // The live level: a moderator's rating, or its rollback, reaches the store and not always the covers read.
  const { nsfwLevel } = useImageStore(cover ?? NO_COVER);
  if (!cover || !isBlurredLevel(nsfwLevel, blurLevels))
    return children({ shown: true, blurredArt: null, toggle: null });

  return (
    <ImageGuard2
      image={{ id: cover.id, nsfwLevel }}
      explain={!compact}
      // A non-breaking space: the guard gives the label half the art's width, and it wrapped on narrow tiles.
      explainLabel={'Cover\u00a0rated'}
    >
      {(show) => {
        const label = show ? 'Hide cover' : 'Show cover';
        return children({
          shown: !!show,
          blurredArt: show ? null : (
            <MediaHash id={cover.id} hash={cover.hash} width={32} height={32} />
          ),
          toggle: (
            <ImageGuard2.BlurToggle
              radius="xl"
              aria-label={label}
              title={label}
              {...(compact
                ? {
                    h: show ? 20 : 24,
                    w: show ? 20 : 24,
                    px: 0,
                    // The target: 24px once shown, and all of a 48px thumbnail while blurred.
                    className: clsx(
                      'relative overflow-visible after:absolute',
                      show ? 'after:-inset-0.5' : 'after:-inset-3'
                    ),
                  }
                : { h: 24 })}
            />
          ),
        });
      }}
    </ImageGuard2>
  );
}
