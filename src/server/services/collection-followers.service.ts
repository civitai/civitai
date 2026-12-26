import { Prisma } from '@prisma/client';
import type { NotNull } from 'kysely';
import { PG_INT4_MAX } from '~/server/common/constants';
import { loadKyselyDb } from '~/server/db/kyselyDb.lazy';
import { fromPrismaSql } from '~/server/db/prisma-sql-kysely';
import { listedToViewer } from '~/server/services/reaction-privacy.service';
import { throwNotFoundError } from '~/server/utils/errorHandling';

const PAGE_SIZE = 25;

export async function getCollectionFollowerReader(collectionId: number, ownerId: number) {
  // primary: revoking access or unfollowing must take effect on the next read.
  const { kyselyWrite } = await loadKyselyDb();
  const collection = await kyselyWrite
    .selectFrom('Collection')
    .select('id')
    .where('id', '=', collectionId)
    .where('userId', '=', ownerId)
    .where('mode', 'is', null)
    .where('read', '!=', 'Private')
    .executeTakeFirst();
  if (!collection) throw throwNotFoundError();

  const followers = kyselyWrite
    .selectFrom('CollectionContributor as cc')
    .innerJoin('Collection as c', 'c.id', 'cc.collectionId')
    .innerJoin('User as u', 'u.id', 'cc.userId')
    .where('c.id', '=', collectionId)
    .where('c.userId', '=', ownerId)
    .where('c.mode', 'is', null)
    .where('c.read', '!=', 'Private')
    .where('cc.userId', '>', 0)
    .where('cc.userId', '!=', ownerId)
    .where(
      (eb) => eb.val('VIEW'),
      '=',
      (eb) => eb.fn.any('cc.permissions')
    )
    .where('u.deletedAt', 'is', null)
    .where('u.bannedAt', 'is', null);

  return {
    async count() {
      const result = await followers
        .select((eb) => eb.fn.countAll<number>().as('count'))
        .executeTakeFirstOrThrow();
      return Number(result.count);
    },
    async list(cursor?: number) {
      const items = await followers
        .where('cc.userId', '<=', cursor ?? PG_INT4_MAX)
        .where('u.username', 'is not', null)
        .where(fromPrismaSql<boolean>(listedToViewer(Prisma.raw('u.id'), ownerId)))
        .where(({ not, exists, selectFrom, or, and, eb }) =>
          not(
            exists(
              selectFrom('UserEngagement as e')
                .select('e.userId')
                .where('e.type', '=', 'Block')
                .where(
                  or([
                    and([eb('e.userId', '=', ownerId), eb('e.targetUserId', '=', eb.ref('u.id'))]),
                    and([eb('e.targetUserId', '=', ownerId), eb('e.userId', '=', eb.ref('u.id'))]),
                  ])
                )
            )
          )
        )
        .select(['u.id', 'u.username'])
        .$narrowType<{ username: NotNull }>()
        .orderBy('cc.userId', 'desc')
        .limit(PAGE_SIZE + 1)
        .execute();
      const next = items.length > PAGE_SIZE ? items.pop() : undefined;
      return { items, nextCursor: next?.id };
    },
  };
}
