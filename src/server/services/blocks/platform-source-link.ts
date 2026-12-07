import type { PlatformSourceRepo } from '~/server/schema/blocks/external-app.schema';
import {
  readListingSourceRepoUrl,
  type SourceRepoReadClient,
} from '~/server/services/blocks/app-listing-source-repo.service';
import type { PublishedSourceLink } from '~/server/services/blocks/app-listing-mapper';
import { getBaseUrl } from '~/server/utils/url-helpers';

/** The app `slug`'s source view on this site, as a source link may name it. */
export function platformSourceRepoFor(slug: string): PlatformSourceRepo {
  return { siteUrl: getBaseUrl(), slug };
}

/**
 * What an on-site listing sync passes as `publishedSource`: the listing's stored link, so a link the
 * source-publish service set survives a version whose manifest has no `repository`.
 */
export async function readPublishedSourceLink(
  listingId: string,
  slug: string,
  db: SourceRepoReadClient
): Promise<PublishedSourceLink> {
  const read = await readListingSourceRepoUrl(listingId, db);
  return { current: read.value, repo: platformSourceRepoFor(slug) };
}
