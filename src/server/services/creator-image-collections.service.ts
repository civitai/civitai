import { readCreatorImageCollections } from '@civitai/db-queries/creator-image-collections';
import type { CreatorImageCollectionCursor } from '@civitai/db-queries/creator-image-collections';
import { Prisma } from '@prisma/client';
import { loadKyselyDb } from '~/server/db/kyselyDb.lazy';
import { fromPrismaSql } from '~/server/db/prisma-sql-kysely';
import { publicImageCollectionEligibility } from '~/server/services/image-collection-visibility';
import { imageVisibilityConditions } from '~/server/services/image-visibility.service';
import { listedToViewer } from '~/server/services/reaction-privacy.service';
import { viewerExcludedUserIds } from '~/server/services/semantic-search-client';
import { getAllHiddenForUser } from '~/server/services/user-preferences.service';

export async function getCreatorImageCollections({
  creatorId,
  browsingLevel,
  limit,
  cursor,
}: {
  creatorId: number;
  browsingLevel: number;
  limit: number;
  cursor?: CreatorImageCollectionCursor;
}) {
  const [{ kyselyWrite }, hidden] = await Promise.all([
    loadKyselyDb(),
    getAllHiddenForUser({ userId: creatorId }),
  ]);

  // primary: honor collection visibility and ownership changes on the next request.
  return readCreatorImageCollections(kyselyWrite, {
    creatorId,
    browsingLevel,
    limit,
    cursor,
    excludedOwners: viewerExcludedUserIds(hidden),
    collectionVisible: fromPrismaSql<boolean>(
      Prisma.sql`(${Prisma.raw(publicImageCollectionEligibility())}
        AND ${listedToViewer(Prisma.raw('c."userId"'), creatorId)})`
    ),
    imageVisible: fromPrismaSql<boolean>(
      Prisma.sql`(${Prisma.join(imageVisibilityConditions({ userId: creatorId }), ' AND ')})`
    ),
  });
}
