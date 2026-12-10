import type { dbRead } from '~/server/db/client';
import { keysInText } from '~/server/services/image-url-ownership';
import { getModelWithheldImageIds } from '~/server/services/collection-cover-visibility';
import {
  getReportListedHiddenImageIds,
  SIGNED_OUT_REPORT_LISTED,
  type ReportListedViewer,
} from '~/server/services/report-listed-visibility';

/**
 * An article's images a viewer may not be shown: `withheldByModel` among `coverIds` (unless
 * `skipModel`, as for a moderator), and `listedHidden` among `coverIds` and `bodyIds`.
 */
export async function getArticleImageHolds({
  coverIds,
  bodyIds = [],
  viewer = SIGNED_OUT_REPORT_LISTED,
  skipModel = false,
  db,
}: {
  coverIds: number[];
  bodyIds?: number[];
  viewer?: ReportListedViewer;
  skipModel?: boolean;
  db?: Pick<typeof dbRead, '$queryRaw'>;
}) {
  const [withheldByModel, listedHidden] = await Promise.all([
    skipModel ? new Set<number>() : getModelWithheldImageIds(coverIds, db),
    getReportListedHiddenImageIds([...coverIds, ...bodyIds], viewer, db),
  ]);
  return { withheldByModel, listedHidden };
}

/** Images no signed-out reader is shown: withheld by their model, or listed on a report. */
export async function getPublicWithheldImageIds(
  imageIds: number[],
  db?: Pick<typeof dbRead, '$queryRaw'>
) {
  const { withheldByModel, listedHidden } = await getArticleImageHolds({ coverIds: imageIds, db });
  return new Set([...withheldByModel, ...listedHidden]);
}

/** More unlinked keys than this in one body are all withheld, unlooked-up. */
export const MAX_BODY_KEY_LOOKUPS = 500;

/**
 * The keys `contents` name, other than `linkedUrls`, that have an `Image` row, lower-cased: for
 * `readerArticleBody`, which withholds media naming one of them that the article has no link to.
 * Keys are read as `namesBodyMedia` reads a source, so every spelling it withholds is looked up. A
 * body naming more than `MAX_BODY_KEY_LOOKUPS` unlinked keys has all of them returned.
 */
export async function getBodyUrlsWithRows(
  contents: (string | null | undefined)[],
  linkedUrls: string[],
  db: Pick<typeof dbRead, 'image'>
) {
  const linked = new Set(linkedUrls.map((url) => url.toLowerCase()));
  const withheld = new Set<string>();
  const lookup = new Set<string>();
  for (const content of contents) {
    if (!content) continue;
    const keys = keysInText(content).filter((key) => !linked.has(key));
    for (const key of keys) (keys.length > MAX_BODY_KEY_LOOKUPS ? withheld : lookup).add(key);
  }
  // A batch of bodies (the webhook) is looked up a bounded number of keys at a time.
  const keys = [...lookup];
  for (let i = 0; i < keys.length; i += MAX_BODY_KEY_LOOKUPS) {
    const slice = keys.slice(i, i + MAX_BODY_KEY_LOOKUPS);
    // A copied save names its upload key in `sourceKey`, not `url`.
    const rows = await db.image.findMany({
      where: { OR: [{ url: { in: slice } }, { sourceKey: { in: slice } }] },
      select: { url: true, sourceKey: true },
    });
    for (const row of rows)
      for (const key of [row.url, row.sourceKey])
        if (key && slice.includes(key)) withheld.add(key.toLowerCase());
  }
  return withheld;
}
