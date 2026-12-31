import { Prisma } from '@prisma/client';
import { dbRead } from '~/server/db/client';
import { ModelStatus } from '~/shared/utils/prisma/enums';

const ownedModelSelect = Prisma.validator<Prisma.ModelSelect>()({
  id: true,
  name: true,
  type: true,
  status: true,
  deletedAt: true,
  nsfwLevel: true,
  poi: true,
  minor: true,
  mode: true,
  availability: true,
  metrics: { select: { imageCount: true }, take: 1 },
});

export type OwnedModel = Prisma.ModelGetPayload<{ select: typeof ownedModelSelect }>;

/**
 * A creator's own published models for a picker, newest first. `term` matches names. `id` finds one
 * exact model and puts it first, so the page size can't cut it off; on its own it finds only that.
 */
export async function getOwnedModels({
  userId,
  term,
  id,
  take,
}: {
  userId: number;
  term?: string;
  id?: number;
  take: number;
}): Promise<OwnedModel[]> {
  const where = { userId, status: ModelStatus.Published, deletedAt: null };
  const [exact, listed] = await Promise.all([
    id ? dbRead.model.findMany({ where: { ...where, id }, select: ownedModelSelect }) : [],
    id && !term
      ? []
      : dbRead.model.findMany({
          where: {
            ...where,
            ...(term ? { name: { contains: term, mode: 'insensitive' as const } } : {}),
          },
          select: ownedModelSelect,
          orderBy: { createdAt: 'desc' },
          take,
        }),
  ]);
  return [...exact, ...listed.filter((model) => model.id !== id)].slice(0, take);
}
