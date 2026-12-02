import type { Prisma } from '@prisma/client';

/**
 * The one Published file a hash resolves to, for `modelFile.findFirst`. A hash can sit on several
 * Published files (re-uploads; see src/pages/moderator/duplicate-hashes.tsx), so the oldest
 * version wins, with the lowest version id as a stable tiebreaker. The by-hash API and model
 * search both resolve through this, so a pasted hash lands where the API points.
 */
export const canonicalHashFileArgs = (hash: string) =>
  ({
    where: {
      hashes: { some: { hash } },
      modelVersion: { model: { status: 'Published' }, status: 'Published' },
    },
    orderBy: [{ modelVersion: { publishedAt: 'asc' } }, { modelVersion: { id: 'asc' } }],
    take: 1,
  } satisfies Prisma.ModelFileFindFirstArgs);
