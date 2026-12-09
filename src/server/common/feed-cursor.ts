// A feed-served page continues with the feed's own keyset cursor. It carries no `|` on
// purpose: getAllImagesIndex splits the client cursor on `|` and reads numbers, so a
// feed cursor handed to the Meilisearch path parses as offset 0, a clean restart.
//
// A Hot cursor names its sort (`feed:hot:<key>:<id>`). Its key is a score, not a count or a
// time, so read under another sort it would land somewhere arbitrary: a repeated page or an
// empty one. The other sorts keep the sortless form they have always had.
const FEED_CURSOR_RE = /^feed:(?:(hot):)?(\d{1,16}):(\d{1,12})$/;
export const HOT_FEED_SORT = 'hot';

export const encodeFeedCursor = (next: string, feedSort?: string) =>
  `feed:${feedSort === HOT_FEED_SORT ? `${HOT_FEED_SORT}:` : ''}${next.replace('|', ':')}`;

/** Whether the cursor is one the feed issued, under any sort. */
export const isFeedCursor = (cursor: unknown) =>
  typeof cursor === 'string' && FEED_CURSOR_RE.test(cursor);

/**
 * The feed's own cursor, or undefined when `cursor` is not one, or is one issued under a
 * different sort than `feedSort` (the request then starts again from the first page).
 */
export function parseFeedCursor(cursor: unknown, feedSort?: string): string | undefined {
  const m = typeof cursor === 'string' ? FEED_CURSOR_RE.exec(cursor) : null;
  if (!m) return undefined;
  if ((m[1] === HOT_FEED_SORT) !== (feedSort === HOT_FEED_SORT)) return undefined;
  return `${m[2]}|${m[3]}`;
}
