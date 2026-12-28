import type { ReactElement, ReactNode } from 'react';
import { useBrowsingLevelContext } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { ImageGuard2 } from '~/components/ImageGuard/ImageGuard2';
import { isBlurredLevel } from '~/components/ImageGuard/image-guard-level';
import { MediaHash } from '~/components/ImageHash/ImageHash';
import type { PlayerSongCover } from '~/server/services/post.service';
import { useImageStore } from '~/store/image.store';

const NO_COVER = { id: 0, nsfwLevel: 0 };

type CoverGuardState = {
  /** False while the cover is blurred. */
  shown: boolean;
  /** Fills the art's box over a blurred cover; null while it shows. */
  blurredArt: ReactNode;
  /** Shows or hides the cover; null when there is nothing to toggle. */
  toggle: ReactNode;
};

/**
 * Blurs a song's cover by the cover's own level, not the song's: a song can be rated R for its
 * lyrics under a PG cover. Only the art is guarded, so the song still plays and opens. A cover shown
 * in one place is shown everywhere, and showing the whole song (its page) shows a
 * cover rated no higher than it.
 */
export function CoverGuard({
  cover,
  compact,
  children,
}: {
  cover?: PlayerSongCover;
  /**
   * A thumbnail with no room for the label and Show button: `toggle` is a round eye that covers all
   * of it, gone once the cover shows.
   */
  compact?: boolean;
  children: (guard: CoverGuardState) => ReactElement;
}) {
  const { blurLevels } = useBrowsingLevelContext();
  // The store, not `cover.nsfwLevel`: a moderator's rating, or its rollback, may reach only the store.
  const { nsfwLevel } = useImageStore(cover ?? NO_COVER);
  if (!cover || !isBlurredLevel(nsfwLevel, blurLevels))
    return children({ shown: true, blurredArt: null, toggle: null });

  return (
    <ImageGuard2
      image={{ id: cover.id, nsfwLevel, coverOfSongId: cover.songId }}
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
          toggle:
            compact && show ? null : (
              <ImageGuard2.BlurToggle
                radius="xl"
                aria-label={label}
                title={label}
                h={24}
                {...(compact && {
                  w: 24,
                  px: 0,
                  // The target reaches the edges of a 48px thumbnail.
                  className: 'relative overflow-visible after:absolute after:-inset-3',
                })}
              />
            ),
        });
      }}
    </ImageGuard2>
  );
}
