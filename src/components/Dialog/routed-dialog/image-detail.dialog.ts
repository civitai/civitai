import type { ComponentProps } from 'react';
import type ImageDetailModal from '~/components/Image/Detail/ImageDetailModal';
import type { RoutedDialog } from '~/components/Dialog/routed-dialog/utils';
import {
  parseIdListParam,
  STORYLINE_CHAPTER_PARAM,
  STORYLINE_VIA_PARAM,
  storylineReadHref,
} from '~/components/Storyline/storyline-mode.utils';

// A history entry inherits the previous entry's state, so a detail opened from inside another
// one (the remix card) would otherwise arrive with the first one's feed. Cleared unless named.
const FEED_STATE_RESET = {
  images: undefined,
  postTail: undefined,
  filters: undefined,
  collectionId: undefined,
  hideReactionCount: undefined,
  hideReactions: undefined,
};

/**
 * Marks the filters a song detail adds while stepping through its creator's songs
 * (`ImageDetailProvider`'s `navigate`), so a detail opened from inside it leaves them behind.
 */
export const CREATOR_SONGS_PARAM = 'creatorSongs';
const CREATOR_SONGS_KEYS = ['userId', 'types', 'sort', CREATOR_SONGS_PARAM];

type ImageDetailDialogState = ComponentProps<typeof ImageDetailModal> & {
  /** Opens on the Discussion (the phone player's comments button). A URL param, not a modal prop. */
  comments?: boolean;
};

export const imageDetailDialog: RoutedDialog<ImageDetailDialogState> = {
  target: '#main',
  resolve: (
    query,
    { imageId, storylineChapterId, storylineVia, highlight, comments, ...state }
  ) => {
    // An image opened from inside the reader (a remix, say) is not in the storyline: drop the
    // reader's params rather than carry them into a URL that no longer names them.
    // `active` is the opener's expanded info sheet; collapsing it is a history `back()`, so
    // inheriting it would make that pop the new image instead. `highlight` is the opener's linked
    // comment, and it opens the new image's info sheet as well; a link names its own instead.
    const {
      [STORYLINE_CHAPTER_PARAM]: _chapter,
      [STORYLINE_VIA_PARAM]: _via,
      active: _active,
      highlight: _highlight,
      comments: _comments,
      ...inherited
    } = query as Record<string, unknown>;
    const rest = inherited[CREATOR_SONGS_PARAM]
      ? Object.fromEntries(
          Object.entries(inherited).filter(([key]) => !CREATOR_SONGS_KEYS.includes(key))
        )
      : inherited;
    // Props come back from the query on a reload, where the list is a comma string.
    const via = parseIdListParam(
      Array.isArray(storylineVia) ? storylineVia.join(',') : storylineVia
    );
    return {
      query: {
        ...rest,
        imageId,
        ...(storylineChapterId ? { [STORYLINE_CHAPTER_PARAM]: storylineChapterId } : {}),
        ...(storylineChapterId && via.length ? { [STORYLINE_VIA_PARAM]: via.join(',') } : {}),
        ...(highlight ? { highlight } : comments ? { comments: 1 } : {}),
      },
      asPath: storylineChapterId
        ? storylineReadHref({ imageId, chapterId: storylineChapterId, via })
        : highlight
        ? `/images/${imageId}?highlight=${highlight}`
        : comments
        ? `/images/${imageId}?comments=1`
        : `/images/${imageId}`,
      state: { ...FEED_STATE_RESET, ...state },
    };
  },
};
