import { sql } from 'kysely';
import type { PrismaClient } from '@prisma/client';
import { CacheTTL } from '~/server/common/constants';
import { kyselyRead, kyselyWrite } from '~/server/db/kyselyDb';
import { cosmeticCache } from '~/server/redis/caches';
import { REDIS_KEYS } from '~/server/redis/client';
import { bustFetchThroughCache, fetchThroughCache } from '~/server/utils/cache-helpers';
import { throwBadRequestError } from '~/server/utils/errorHandling';
import { CosmeticFlag } from '~/shared/constants/cosmetic-flags.constants';
import { Flags } from '~/shared/utils/flags';
import { CosmeticType } from '~/shared/utils/prisma/enums';

// Only sidebar backgrounds can be defaults until another type is wired through its picker and equip path.
// Creator-made cosmetics never are: they are sold in creator shops and can be withheld.
export const DEFAULT_COSMETIC_TYPE = CosmeticType.SidebarBackground;

type AvailabilityWindow = {
  availableStart: Date | string | null;
  availableEnd: Date | string | null;
};

/** Open-ended on either side when unset, unlike a claim window (`isCosmeticWindowOpen`). */
export function isDefaultCosmeticOffered(cosmetic: AvailabilityWindow, now = new Date()) {
  const start = cosmetic.availableStart ? new Date(cosmetic.availableStart) : null;
  const end = cosmetic.availableEnd ? new Date(cosmetic.availableEnd) : null;
  return (!start || start <= now) && (!end || end >= now);
}

async function loadDefaultCosmetics() {
  return fetchThroughCache(
    REDIS_KEYS.CACHES.DEFAULT_COSMETICS,
    () =>
      kyselyRead
        .selectFrom('Cosmetic')
        .select([
          'id',
          'name',
          'description',
          'type',
          'source',
          'data',
          'availableStart',
          'availableEnd',
        ])
        .where('type', '=', DEFAULT_COSMETIC_TYPE)
        .where('createdById', 'is', null)
        .where(sql<number>`flags & ${CosmeticFlag.Default}`, '!=', 0)
        .orderBy('id')
        .execute(),
    { ttl: CacheTTL.hour }
  );
}

/** The default sidebar backgrounds anyone may pick right now, owned or not. */
export async function getOfferedDefaultSidebarBackgrounds() {
  const now = new Date();
  return (await loadDefaultCosmetics())
    .filter((cosmetic) => isDefaultCosmeticOffered(cosmetic, now))
    .map(({ availableStart, availableEnd, ...cosmetic }) => cosmetic);
}

/**
 * Grants the user each of `cosmeticIds` that is an offered default, once, and returns those ids
 * (granted now or already owned); anything else is ignored.
 * Reads the flags fresh rather than from the picker cache, so clearing the flag stops grants at once.
 */
export async function grantDefaultCosmetics({
  db,
  userId,
  cosmeticIds,
}: {
  db: Pick<PrismaClient, 'cosmetic' | 'userCosmetic'>;
  userId: number;
  cosmeticIds: number[];
}) {
  if (!cosmeticIds.length) return [];

  const candidates = await db.cosmetic.findMany({
    where: { id: { in: cosmeticIds }, type: DEFAULT_COSMETIC_TYPE, createdById: null },
    select: { id: true, flags: true, availableStart: true, availableEnd: true },
  });
  const now = new Date();
  const grantIds = candidates
    .filter((c) => Flags.hasFlag(c.flags, CosmeticFlag.Default) && isDefaultCosmeticOffered(c, now))
    .map((c) => c.id);
  if (!grantIds.length) return [];

  await db.userCosmetic.createMany({
    data: grantIds.map((cosmeticId) => ({ userId, cosmeticId })),
    skipDuplicates: true,
  });
  return grantIds;
}

export async function setCosmeticDefault({ id, isDefault }: { id: number; isDefault: boolean }) {
  const row = await kyselyWrite
    .updateTable('Cosmetic')
    .set({
      flags: isDefault
        ? sql<number>`flags | ${CosmeticFlag.Default}`
        : sql<number>`flags & ~${CosmeticFlag.Default}::int`,
    })
    .where('id', '=', id)
    .where('type', '=', DEFAULT_COSMETIC_TYPE)
    .where('createdById', 'is', null)
    .returning('flags')
    .executeTakeFirst();
  if (!row) throw throwBadRequestError('Only staff-made sidebar backgrounds can be defaults');

  await Promise.all([cosmeticCache.refresh(id), bustDefaultCosmeticsCache()]);
  return { id, flags: row.flags };
}

/** The picker list carries each default's name, artwork and window, so any edit to one clears it. */
export function bustDefaultCosmeticsCache() {
  return bustFetchThroughCache(REDIS_KEYS.CACHES.DEFAULT_COSMETICS);
}
