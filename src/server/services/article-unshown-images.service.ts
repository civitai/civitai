import { dbRead } from '~/server/db/client';
import { contentUrlsWithoutRows, urlChunks } from '~/server/services/content-images.service';
import { keyIssuers, keysIn } from '~/server/services/image-url-ownership';
import { throwAuthorizationError, throwNotFoundError } from '~/server/utils/errorHandling';

/** At most this many rowless urls of one article are looked up; the rest are not reported. */
const MAX_URLS_CHECKED = 96;

/**
 * For the article's owner: the content image urls with no `Image` row whose upload keys have no
 * issue record, so they can be re-uploaded. A key issued to anyone, or a lookup that could not
 * read a store, reports nothing.
 */
export async function getUnshownContentImages({ id, userId }: { id: number; userId: number }) {
  const article = await dbRead.article.findUnique({
    where: { id },
    select: { userId: true, content: true },
  });
  if (!article) throw throwNotFoundError(`No article with id ${id}`);
  if (article.userId !== userId) throw throwAuthorizationError();
  if (!article.content) return [];

  const rowless = (await contentUrlsWithoutRows(article.content)).slice(0, MAX_URLS_CHECKED);
  const unshown: string[] = [];
  for (const urls of urlChunks(rowless)) {
    const issuers = await keyIssuers({ urls, userId });
    if (issuers.tooMany || issuers.recordReadFailed || issuers.requestLogReadFailed) return [];
    const unrecorded = new Set(issuers.unrecorded);
    const issued = new Set(issuers.issuedToOthers);
    for (const url of urls) {
      const keys = keysIn(url);
      if (keys.some((k) => unrecorded.has(k)) && !keys.some((k) => issued.has(k)))
        unshown.push(url);
    }
  }
  return unshown;
}
