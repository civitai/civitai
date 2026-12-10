import { sql, type Kysely, type Transaction } from 'kysely';
import type { DB } from '@civitai/db-schema/kysely';
import { isoWeekStart, utcDay } from '../daily/days';

type Executor = Kysely<DB> | Transaction<DB>;

/** The ISO week a shield purchase counts against; stored as `grant.week` and matched by `boughtShieldThisWeek`. */
export const shieldWeekOf = (now: Date) => isoWeekStart(utcDay(now));

/** One shield per ISO week; a failed purchase does not count. */
export async function boughtShieldThisWeek(
  db: Executor,
  playerId: number,
  now: Date
): Promise<boolean> {
  const row = await db
    .selectFrom('KnightsShopPurchase')
    .select('id')
    .where('playerId', '=', playerId)
    .where('kind', '=', 'shield')
    .where('status', '<>', 'failed')
    .where(sql<boolean>`"grant"->>'week' = ${shieldWeekOf(now)}`)
    .executeTakeFirst();
  return row !== undefined;
}
