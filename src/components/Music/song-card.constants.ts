export const UNTITLED_SONG = 'Untitled song';

/** Height over width. */
export const SONG_COVER_RATIO = 1;
/**
 * The Song Card's height below the cover; the feed adds it to the cover height. Its three rows
 * (title 20, creator 24, stats and genre 15), two 6px gaps and 12px padding above and below.
 */
export const SONG_CARD_TEXT_HEIGHT = 95;

/** The same text without the creator's row and its gap: a song in a gallery post's carousel. */
export const SONG_SLIDE_TEXT_HEIGHT = SONG_CARD_TEXT_HEIGHT - 30;

/** A Song Card's height at `width`: its cover at the cover ratio, then the text. */
export function songCardHeightForWidth(width: number) {
  return Math.round(width * SONG_COVER_RATIO) + SONG_CARD_TEXT_HEIGHT;
}
/** Pencil `xNZ0Z`. */
export const MUSIC_FEED_COLUMN_WIDTH = 213;

/**
 * Columns of about `column` across `width`, each widened or narrowed to fill it exactly. `toCount`
 * picks the count: `Math.round` for the nearest to `column`, `Math.floor` to never go below it.
 */
function fitColumns(width: number, column: number, gap: number, toCount: (n: number) => number) {
  if (width <= 0) return { count: 1, width: column };
  const count = Math.max(1, toCount((width + gap) / (column + gap)));
  return { count, width: Math.floor((width - (count - 1) * gap) / count) };
}

/**
 * The /music song columns across `width` (the /models page's width, so the two pages line up): the
 * count closest to the designed column, each column widened or narrowed to fill `width` exactly.
 */
export function musicFeedColumns(width: number, gap = 16) {
  return fitColumns(width, MUSIC_FEED_COLUMN_WIDTH, gap, Math.round);
}
/** Pencil `CaAoU`: 256 there, four across in a body with 24px sides. */
const PROFILE_SONG_MIN_COLUMN_WIDTH = 240;
export const PROFILE_SONG_SIDE_PADDING = 12;

/** The profile Music tab's columns widen from the minimum to fill `width`, flush with the toolbar. */
export function profileSongColumnWidth(width: number, gap = 16) {
  return fitColumns(width, PROFILE_SONG_MIN_COLUMN_WIDTH, gap, Math.floor).width;
}
