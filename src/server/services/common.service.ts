import { Prisma } from '@prisma/client';
import { Availability } from '~/shared/utils/prisma/enums';
import { isPaidAccessActive, isPermanentGate } from '@civitai/buzz';
import { EntityAccessPermission } from '~/server/common/enums';
import { dbRead, dbWrite } from '~/server/db/client';
import { REVOCATIONS_KEY } from '~/server/services/model-version-access.service';
import { getPaidAccess } from '~/server/services/paid-access.service';
import { asJsonbObjectSql } from '~/server/utils/jsonb-object';
import { hotReads13On, int4Only, runHotRead13 } from '~/server/services/hot-reads-13.reads';
import { lookupModelVersionAccess, modelVersionAccessCache } from '~/server/redis/caches';
import type { SupportedAvailabilityResources } from '../schema/base.schema';

type EntityAccessMeta = {
  buzzTransactionId?: string;
} & MixedObject;

type EntityAccessRaw = {
  entityId: number;
  hasAccess: boolean;
  permissions: number;
  meta?: EntityAccessMeta;
};

type UserEntityAccessStatus = EntityAccessRaw & {
  entityId: number;
  entityType: SupportedAvailabilityResources;
  hasAccess: boolean;
  availability: Availability;
};

const OPEN_ACCESS_AVAILABILITY = [Availability.Public, Availability.Unsearchable] as const;
export const isOpenAvailability = (availability: Availability) =>
  OPEN_ACCESS_AVAILABILITY.some((a) => a === availability);

export type EntityAccessDataType = {
  entityId: number;
  userId: number;
  availability: Availability;
};

/** The id, owner and availability of each of `entityIds` of `entityType`. */
export function entityAvailabilityStatement(
  entityType: Exclude<SupportedAvailabilityResources, 'ModelVersion'>,
  entityIds: number[]
): Prisma.Sql {
  return entityType === 'Article'
    ? Prisma.sql`
    SELECT
      a."id" as "entityId",
      a."userId" as "userId",
      a."availability" as "availability"
    FROM "Article" a
    WHERE id IN (${Prisma.join(entityIds, ',')})
  `
    : entityType === 'Post'
    ? Prisma.sql`
    SELECT
      p."id" as "entityId",
      p."userId" as "userId",
      p."availability" as "availability"
    FROM "Post" p
    WHERE id IN (${Prisma.join(entityIds, ',')})
  `
    : entityType === 'Model'
    ? Prisma.sql`
    SELECT
      m."id" as "entityId",
      m."userId" as "userId",
      m."availability" as "availability"
    FROM "Model" m
    WHERE id IN (${Prisma.join(entityIds, ',')})
  `
    : entityType === 'Collection'
    ? Prisma.sql`
    SELECT
      c."id" as "entityId",
      c."userId" as "userId",
      c."availability" as "availability"
    FROM "Collection" c
    WHERE id IN (${Prisma.join(entityIds, ',')})
  `
    : entityType === 'Bounty'
    ? Prisma.sql`
    SELECT
      b."id" as "entityId",
      b."userId" as "userId",
      b."availability" as "availability"
    FROM "Bounty" b
    WHERE id IN (${Prisma.join(entityIds, ',')})
  `
    : entityType === 'ComicChapter'
    ? Prisma.sql`
    SELECT
      cc."id" as "entityId",
      cp."userId" as "userId",
      cc."availability" as "availability"
    FROM "ComicChapter" cc
    JOIN "ComicProject" cp ON cc."projectId" = cp.id
    WHERE cc."id" IN (${Prisma.join(entityIds, ',')})
  `
    : Prisma.sql`SELECT NULL::int as "entityId", NULL::int as "userId", NULL::"Availability" as "availability" WHERE false`;
}

/**
 * An id past int4 names no entity, and on the kysely path Postgres would reject it as out of range,
 * so that path leaves it out: Prisma, binding it as int8, matched no row for it either.
 */
async function readEntityAvailability(
  entityType: Exclude<SupportedAvailabilityResources, 'ModelVersion'>,
  askedIds: number[]
): Promise<EntityAccessDataType[]> {
  const kyselyOn = hotReads13On();
  const entityIds = kyselyOn ? int4Only(askedIds) : askedIds;
  if (!entityIds.length) return [];
  return runHotRead13<EntityAccessDataType>(
    dbRead,
    entityAvailabilityStatement(entityType, entityIds),
    kyselyOn,
    'sql'
  );
}

/** `userId`'s EntityAccess rows to `entityIds` of `entityType`, with whether each grants access. */
export function userEntityAccessStatement({
  entityType,
  entityIds,
  userId,
  permissions,
}: {
  entityType: SupportedAvailabilityResources;
  entityIds: number[];
  userId: number;
  permissions?: number;
}): Prisma.Sql {
  return Prisma.sql`
    SELECT
      ea."accessToId" "entityId",
      ${
        !!permissions
          ? Prisma.sql`(${permissions} & ea."permissions") != 0`
          : entityType === 'ModelVersion'
          ? // A moderator's revoke keeps the row, with no permissions, as the purchase record. Only
            // such a row is refused: grants from before permissions existed hold 0 and still count.
            Prisma.sql`(ea."permissions" != 0 OR NOT (${asJsonbObjectSql(
              'ea."meta"'
            )} ? ${REVOCATIONS_KEY}::text))`
          : Prisma.sql`true`
      } as "hasAccess",
      ea."permissions",
      ea."meta"
    FROM "EntityAccess" ea
    WHERE ea."accessToId" IN (${Prisma.join(entityIds, ', ')})
      AND ea."accessToType" = ${entityType}
      AND ea."accessorType" = 'User' AND ea."accessorId" = ${userId}
  `;
}

/**
 * Read on the primary, so an unlock shows at once. An id past int4 names no entity, and on the
 * kysely path Postgres would reject it as out of range, so that path leaves it out: Prisma, binding
 * it as int8, matched no row for it either.
 */
async function readUserEntityAccess(
  args: Parameters<typeof userEntityAccessStatement>[0]
): Promise<EntityAccessRaw[]> {
  const kyselyOn = hotReads13On();
  const entityIds = kyselyOn ? int4Only(args.entityIds) : args.entityIds;
  if (!entityIds.length) return [];
  return runHotRead13<EntityAccessRaw>(
    dbWrite,
    userEntityAccessStatement({ ...args, entityIds }),
    kyselyOn,
    'tag'
  );
}

export const hasEntityAccess = async ({
  entityType,
  entityIds,
  isModerator,
  userId,
  permissions,
  ignorePaidAccess,
  ignorePermanentPaidAccess,
}: {
  entityType: SupportedAvailabilityResources;
  entityIds: number[];
  userId?: number;
  isModerator?: boolean;
  permissions?: number;
  /** Treat a paid version as open: for acts the purchase does not gate (reviews), never downloads. */
  ignorePaidAccess?: boolean;
  /** Gate only on a timed Early Access window: for comments, which a paid download does not gate. */
  ignorePermanentPaidAccess?: boolean;
}): Promise<UserEntityAccessStatus[]> => {
  if (!entityIds.length) {
    return [];
  }

  let data: EntityAccessDataType[];
  if (entityType === 'ModelVersion') {
    // ModelVersion is the only entity type whose availability comes from a cache rather than a live
    // query, and that cache is only ever allowed to hold open-access rows (`dontCacheFn` refuses
    // everything else). So a cached record can support a GRANT but never a DENIAL: an id it doesn't
    // resolve — or resolves to something that would deny — is "unknown", and letting that reach the
    // fail-closed default below reads as Private and blocks download and generation on a Public
    // model. Re-read those from the DB, which is the authority.
    const cacheData = await modelVersionAccessCache.fetch(entityIds);
    data = Object.values(cacheData).filter((x) => isOpenAvailability(x.availability));
    const resolved = new Set(data.map((x) => x.entityId));
    const unresolved = entityIds.filter((id) => !resolved.has(id));
    if (unresolved.length > 0)
      data = data.concat(Object.values(await lookupModelVersionAccess(unresolved)));
  } else {
    data = await readEntityAvailability(entityType, entityIds);
  }

  const matched = entityIds.map((entityId) => ({
    entityId,
    entityType,
    hasAccess: false,
    availability: Availability.Private,
    permissions: -1,
    ...data.find((x) => x.entityId === entityId),
  }));

  // The three "grant everyone full access" exits below all return this identical shape.
  const grantAll = () =>
    matched.map((d) => ({
      entityId: d.entityId,
      entityType,
      hasAccess: true,
      availability: d.availability,
      permissions: EntityAccessPermission.All,
    }));

  // Moderators bypass gating entirely → skip the PaidAccess fetch below.
  if (isModerator) return grantAll();

  // Gated-ness for model versions comes from PaidAccess, not `availability`. No model version carries
  // availability='EarlyAccess' any more, so the availability test below only ever excludes Private.
  const paidGatedIds = new Set<number>();
  if (entityType === 'ModelVersion' && !ignorePaidAccess) {
    const paid = await getPaidAccess('ModelVersion', entityIds);
    const now = new Date();
    for (const id of entityIds) {
      const row = paid[id];
      if (!row || !isPaidAccessActive(row, now)) continue;
      if (ignorePermanentPaidAccess && isPermanentGate(row)) continue;
      paidGatedIds.add(id);
    }
  }
  const isOpenAccess = (entityId: number, availability: Availability) =>
    OPEN_ACCESS_AVAILABILITY.some((a) => a === availability) && !paidGatedIds.has(entityId);

  // Private and any PaidAccess-gated version require a permission check.
  const privateRecords = matched.filter((d) => !isOpenAccess(d.entityId, d.availability));

  // All entities are public. Access granted to everyone.
  if (privateRecords.length === 0) return grantAll();

  const ownedRecords = matched.filter((d) => d.userId === userId);

  // Owners always have access.
  if (userId && ownedRecords.length === matched.length) return grantAll();

  if (!userId) {
    // Unauthenticated user. Only grant access to public items.
    return matched.map((d) => ({
      entityType,
      entityId: d.entityId,
      hasAccess: isOpenAccess(d.entityId, d.availability),
      availability: d.availability,
      permissions: EntityAccessPermission.All,
    }));
  }

  // Note, we use DB write because we don't wanna have the user experience lag after unlocks.
  const entityAccess = await readUserEntityAccess({ entityType, entityIds, userId, permissions });

  // Complex scenario - we have mixed entities with public/private access.
  return entityIds.map((entityId) => {
    const openAccess = data.find(
      (entity) => entity.entityId === entityId && isOpenAccess(entity.entityId, entity.availability)
    );
    // If the entity is public, we're ok to assume the user has access.
    if (openAccess) {
      return {
        entityId,
        entityType,
        hasAccess: true,
        availability: openAccess.availability,
        permissions: 0,
      };
    }

    const resource = data.find((d) => d.entityId === entityId);
    // Owners always have access to their own, whatever else is in the batch.
    if (resource?.userId === userId) {
      return {
        entityId,
        entityType,
        hasAccess: true,
        availability: resource.availability,
        permissions: EntityAccessPermission.All,
      };
    }

    const privateEntityAccess = entityAccess.find((entity) => entity.entityId === entityId);
    // If we could not find a privateEntityAccess record, means the user is guaranteed not to have
    // a link between the entity and himself.
    if (!privateEntityAccess) {
      return {
        entityId,
        entityType,
        hasAccess: false,
        availability: resource?.availability ?? Availability.Private,
        permissions: -1,
      };
    }

    const { hasAccess, permissions, meta } = privateEntityAccess;
    return {
      entityId,
      entityType,
      hasAccess,
      availability: resource?.availability ?? Availability.Private,
      permissions,
      meta,
    };
  });
};

export const entityOwnership = async ({
  entityType,
  entityIds,
  userId,
}: {
  entityType: SupportedAvailabilityResources;
  entityIds: number[];
  userId: number;
}): Promise<
  { entityId: number; entityType: SupportedAvailabilityResources; isOwner: boolean }[]
> => {
  if (entityIds.length === 0) {
    return [];
  }

  const entitiesOwnership = await dbWrite.$queryRaw<
    {
      entityId: number;
      isOwner: boolean;
    }[]
  >`
    SELECT
    ${
      entityType === 'ModelVersion'
        ? Prisma.raw(`
      mmv.id as "entityId",
      mmv."userId" = ${userId} as "isOwner"
    `)
        : entityType === 'Article'
        ? Prisma.raw(`
      a."id" as "entityId",
      a."userId" = ${userId} as "isOwner"
    `)
        : entityType === 'Post'
        ? Prisma.raw(`
      p."id" as "entityId",
      p."userId" = ${userId} as "isOwner"
    `)
        : ''
    }
    ${
      entityType === 'ModelVersion'
        ? Prisma.raw(`
        FROM "ModelVersion" mv
        JOIN "Model" mmv ON mv."modelId" = mmv.id
        WHERE mv.id IN (${entityIds.join(', ')})
    `)
        : entityType === 'Article'
        ? Prisma.raw(`
        FROM "Article" a
        WHERE id IN (${entityIds.join(', ')})
    `)
        : entityType === 'Post'
        ? Prisma.raw(`
        FROM "Post" p
        WHERE id IN (${entityIds.join(', ')})
    `)
        : ''
    }
  `;

  return entitiesOwnership.map((entity) => ({
    ...entity,
    entityType,
  }));
};

export type AvailabilityVersionChange = {
  id: number;
  modelId: number;
  name: string;
  from: Availability;
  to: Availability;
};

type VersionAvailabilityRow = Omit<AvailabilityVersionChange, 'from' | 'to'> & {
  availability: Availability;
};

/**
 * On a Model, the Model trigger carries a real change of availability on to its versions; returns
 * the versions it moved.
 */
export const entityAvailabilityUpdate = async ({
  entityType,
  entityIds,
  availability,
}: {
  entityType: SupportedAvailabilityResources;
  entityIds: number[];
  availability: Availability;
}): Promise<AvailabilityVersionChange[]> => {
  if (entityIds.length === 0) return [];

  const update = `
    UPDATE "${entityType}" t
    SET "availability" = '${availability}'::"Availability",
      "updatedAt" = NOW()
    WHERE t.id IN (${entityIds.join(', ')})`;
  if (entityType !== 'Model') {
    await dbWrite.$executeRawUnsafe(update);
    return [];
  }

  const { applyHeldVerdictLeavingPrivate, finishHeldVerdictApply } = await import(
    '~/server/services/text-scan/actions/model-nsfw'
  );
  const { changed, applied } = await dbWrite.$transaction(async (tx) => {
    // Locked so no other write moves a version between the two reads: the Model rows first, the
    // trigger's order. Writers that lock a version first (deleting one) can still deadlock with it.
    // NO KEY, as the other writers lock, so inserts referencing these rows are not blocked.
    await tx.$queryRaw`
      SELECT id FROM "Model" WHERE id IN (${Prisma.join(entityIds)}) ORDER BY id FOR NO KEY UPDATE`;
    const versionsNow = () => tx.$queryRaw<VersionAvailabilityRow[]>`
      SELECT id, "modelId", name, availability FROM "ModelVersion"
      WHERE "modelId" IN (${Prisma.join(entityIds)})
      ORDER BY id
      FOR NO KEY UPDATE`;
    const before = new Map((await versionsNow()).map((v) => [v.id, v.availability]));
    await tx.$executeRawUnsafe(update);
    const changed = (await versionsNow()).flatMap(({ availability: to, ...version }) => {
      const from = before.get(version.id);
      return from && from !== to ? [{ ...version, from, to }] : [];
    });

    const applied: number[] = [];
    if (availability !== Availability.Private)
      for (const id of entityIds)
        if (await applyHeldVerdictLeavingPrivate(tx, id)) applied.push(id);
    return { changed, applied };
  });
  for (const id of applied) await finishHeldVerdictApply(id);
  return changed;
};

export type EntityAccessWithKey = {
  entityId: number;
  entityType: SupportedAvailabilityResources;
  entityKey: string;
};

export const getUserEntityAccess = async ({ userId }: { userId: number }) => {
  const entities = await dbRead.$queryRaw<EntityAccessWithKey[]>`
    SELECT
      ea."accessToId" "entityId",
      ea."accessToType" "entityType",
      CONCAT(ea."accessToType", ':', ea."accessToId") "entityKey"
    FROM "EntityAccess" ea
    WHERE ea."accessorType" = 'User' AND ea."accessorId" = ${userId}
  `;

  return entities;
};
