import { Prisma } from '@prisma/client';
import { imageVisibilityConditions } from '~/server/services/image-visibility.service';

/**
 * Which songs the index holds, as SQL over `"Image" i` LEFT JOINed to `"Post" p`: a scanned song on
 * a published post that a signed-out `music` viewer may open by id (`imageVisibilityConditions`,
 * the rule Rising and the song readers use), whose owner is neither banned nor deleted. Who may
 * search songs at all is decided per viewer at query time (`searchSongs`), not here.
 */
export const songSearchEligibleWhere = [
  Prisma.sql`i."type" = 'audio'::"MediaType"`,
  Prisma.sql`i."ingestion" = 'Scanned'::"ImageIngestionStatus"`,
  Prisma.sql`i."postId" IS NOT NULL`,
  ...imageVisibilityConditions({}),
  Prisma.sql`EXISTS (
    SELECT 1 FROM "User" u
    WHERE u.id = i."userId" AND u."bannedAt" IS NULL AND u."deletedAt" IS NULL
  )`,
];

/** The songs among `ids` that belong in the index: the nightly cleanup's predicate over `"Image" i`. */
export const songSearchEligibleIdsSql = (ids: number[]) => Prisma.sql`
  i.id IN (
    SELECT i.id FROM "Image" i
    LEFT JOIN "Post" p ON p.id = i."postId"
    WHERE i.id IN (${Prisma.join(ids)}) AND ${Prisma.join(songSearchEligibleWhere, ' AND ')}
  )
`;
