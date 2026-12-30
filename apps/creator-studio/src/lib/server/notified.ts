import { dbRead } from '$lib/server/db';
import { createCache } from '$lib/server/cache';
import { notifiedCountsSql } from '$lib/server/notified-sql';

/** modelId → how many people a new version of it would notify right now. Published models only. */
export type NotifiedCounts = Record<number, number>;

async function fetchNotifiedCounts({ userId }: { userId: number }): Promise<NotifiedCounts> {
  const { rows } = await notifiedCountsSql(Number(userId)).execute(dbRead);
  return Object.fromEntries(rows.map((r) => [Number(r.modelId), Number(r.notified)]));
}

export const getNotifiedCounts = createCache({
  name: 'analytics:notified:v1',
  fetch: fetchNotifiedCounts,
  ttlSeconds: 3600,
}).get;
