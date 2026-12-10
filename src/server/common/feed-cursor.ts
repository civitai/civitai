// A feed-served page continues with the feed's own keyset cursor. It carries no `|` on
// purpose: getAllImagesIndex splits the client cursor on `|` and reads numbers, so a
// feed cursor handed to the Meilisearch path parses as offset 0, a clean restart.
//
// A Hot cursor names its sort (`feed:hot:<key>:<id>`): its key is a score, so read under another
// sort it would land on an arbitrary page. Other sorts stay sortless so issued cursors keep working.
const FEED_CURSOR_RE = /^feed:(?:(hot):)?(\d{1,16}):(\d{1,12})$/;
export const HOT_FEED_SORT = 'hot';

export const encodeFeedCursor = (next: string, feedSort?: string) =>
  `feed:${feedSort === HOT_FEED_SORT ? `${HOT_FEED_SORT}:` : ''}${next.replace('|', ':')}`;

/** Whether the cursor is one the feed issued, under any sort. */
export const isFeedCursor = (cursor: unknown) =>
  typeof cursor === 'string' && FEED_CURSOR_RE.test(cursor);

/**
 * The feed's own cursor, or undefined when `cursor` is not one or was issued under the other
 * kind of sort (Hot vs the rest).
 */
export function parseFeedCursor(cursor: unknown, feedSort?: string): string | undefined {
  const m = typeof cursor === 'string' ? FEED_CURSOR_RE.exec(cursor) : null;
  if (!m) return undefined;
  if ((m[1] === HOT_FEED_SORT) !== (feedSort === HOT_FEED_SORT)) return undefined;
  return `${m[2]}|${m[3]}`;
}
