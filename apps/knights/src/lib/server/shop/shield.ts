import { sql, type Kysely, type Transaction } from 'kysely';
import type { DB } from '@civitai/db-schema/kysely';
import { isoWeekStart, utcDay } from '../daily/days';

type Executor = Kysely<DB> | Transaction<DB>;

/** The ISO week (its Monday, UTC) a shield purchase made at `now` counts against; stored in the purchase's grant. */
export const shieldWeekOf = (now: Date) => isoWeekStart(utcDay(now));

/** The shop sells each player one shield per ISO week (Monday UTC); a failed purchase does not count. */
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
