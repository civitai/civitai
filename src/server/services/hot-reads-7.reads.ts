import type { Prisma, PrismaClient } from '@prisma/client';
import type { Kysely } from 'kysely';
import type { DB } from '@civitai/db-schema/kysely';
import {
  countHeldItemsByDefinitionId,
  listModelFaces,
  listPostModelVersionIds,
} from '@civitai/db-queries/hot-reads-7';
import { countHeldItemsByDefinition, USER_HOLDER } from '~/server/services/item.service';

/**
 * The reads behind `kysely-hot-reads-7`, each as a Prisma reader and its Kysely twin taking the
 * client, so the parity suite (__tests__/hot-reads-7.kysely-parity.test.ts) runs the very code the
 * services run. The Prisma readers are the original reads, moved here verbatim; each twin returns
 * the value its Prisma reader returns. An empty id or status list answers without a statement, as
 * Prisma does.
 */

// What decides the served face of a set of models (`getServedModelNames`, model-sfw-face.service.ts).

export function readModelFacesViaPrisma(db: PrismaClient, ids: number[]) {
  return db.model.findMany({
    where: { id: { in: ids }, OR: [{ sfwName: { not: null } }, { nsfw: true }] },
    select: {
      id: true,
      name: true,
      type: true,
      nsfw: true,
      nsfwLevel: true,
      sfwName: true,
      sfwCoverImageId: true,
      meta: true,
    },
  });
}

export async function readModelFacesViaKysely(
  db: Kysely<DB>,
  ids: number[]
): Promise<Awaited<ReturnType<typeof readModelFacesViaPrisma>>> {
  if (!ids.length) return [];
  const models = await listModelFaces(db, ids);
  return models.map((model) => ({ ...model, meta: model.meta as Prisma.JsonValue }));
}

// A set of posts' model versions (the post-version cache's lookup, model.service.ts).

export function readPostModelVersionIdsViaPrisma(db: PrismaClient, ids: number[]) {
  return db.post.findMany({
    where: { id: { in: ids } },
    select: { id: true, modelVersionId: true },
  });
}

export async function readPostModelVersionIdsViaKysely(
  db: Kysely<DB>,
  ids: number[]
): Promise<Awaited<ReturnType<typeof readPostModelVersionIdsViaPrisma>>> {
  if (!ids.length) return [];
  return listPostModelVersionIds(db, ids);
}

// A user's held items of one definition type and set of statuses, counted by definition
// (`readVisibleHeldKinds`, mystery-box-inventory.service.ts).

export type HeldItemCountsInput = { userId: number; type: string; statuses: string[] };

/** The Prisma read the service ran: `countHeldItemsByDefinition` with that definition filter. */
export function readHeldItemCountsViaPrisma(
  db: PrismaClient,
  { userId, type, statuses }: HeldItemCountsInput
) {
  return countHeldItemsByDefinition(db, { userId, definition: { type, status: { in: statuses } } });
}

export async function readHeldItemCountsViaKysely(
  db: Kysely<DB>,
  { userId, type, statuses }: HeldItemCountsInput
): Promise<Map<number, number>> {
  if (!statuses.length) return new Map();
  const rows = await countHeldItemsByDefinitionId(db, {
    holderType: USER_HOLDER,
    holderId: userId,
    type,
    statuses,
  });
  return new Map(rows.map((row) => [row.itemDefinitionId, row.count]));
}
