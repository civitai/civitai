import { env } from '~/env/server';
import type { PlatformSourceRepo } from '~/server/schema/blocks/external-app.schema';
import {
  readListingSourceRepoUrl,
  type SourceRepoReadClient,
} from '~/server/services/blocks/app-listing-source-repo.service';
import type { PublishedSourceLink } from '~/server/services/blocks/app-listing-mapper';
import { FORGEJO_SOURCE_ORG } from '~/server/services/blocks/forgejo-orgs';

/** The app `slug`'s own source repo on the platform git host, as a source link may name it. */
export function platformSourceRepoFor(slug: string): PlatformSourceRepo {
  return { publicUrl: env.FORGEJO_PUBLIC_URL, org: FORGEJO_SOURCE_ORG, slug };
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
