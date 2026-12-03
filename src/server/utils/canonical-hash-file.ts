import type { Prisma } from '@prisma/client';

/**
 * The Published files a hash sits on, canonical first. A hash can sit on several (re-uploads; see
 * src/pages/moderator/duplicate-hashes.tsx), so the oldest version leads, with the lowest version
 * id as a stable tiebreaker. The by-hash API takes the first; model search takes the first the
 * viewer can see.
 */
export const canonicalHashFileArgs = (hash: string) =>
  ({
    where: {
      hashes: { some: { hash } },
      modelVersion: { model: { status: 'Published' }, status: 'Published' },
    },
    orderBy: [{ modelVersion: { publishedAt: 'asc' } }, { modelVersion: { id: 'asc' } }],
  } satisfies Prisma.ModelFileFindManyArgs);
