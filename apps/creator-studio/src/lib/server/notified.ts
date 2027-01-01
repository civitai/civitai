import { error, json, type RequestHandler } from '@sveltejs/kit';
import { safeError } from '@civitai/axiom';
import { sql } from '@civitai/db/kysely';
import { parseInt4Id } from '$lib/analytics/reactors';
import { createCache } from '$lib/server/cache';
import { dbRead } from '$lib/server/db';
import { getLogger } from '$lib/server/logger';
import { notifiedCountsSql } from '$lib/server/notified-sql';
import { withTimeoutFallback } from '$lib/server/timeout';
import { PAGE_SIZE_OPTIONS } from '$lib/stores/analytics-page-size';

/** modelId → how many people a new version of it would notify right now. Published models only. */
export type NotifiedCounts = Record<number, number>;

const MAX_MODELS = Math.max(...PAGE_SIZE_OPTIONS);
const TIMEOUT_MS = 5000;
// Longer than the wait above, so a slow read can still finish and be cached for the next visit.
const QUERY_LIMIT = sql`set local statement_timeout = '10s'`;

const cache = createCache({
  name: 'analytics:notified:v1',
  // `modelIds` is a sorted, comma-separated list: cache args are the key, so they have to be scalars.
  fetch: async ({
    userId,
    modelIds,
  }: {
    userId: number;
    modelIds: string;
  }): Promise<NotifiedCounts> => {
    const ids = modelIds.split(',').map(Number);
    const { rows } = await dbRead.transaction().execute(async (trx) => {
      await QUERY_LIMIT.execute(trx);
      return notifiedCountsSql(Number(userId), ids).execute(trx);
    });
    return Object.fromEntries(rows.map((r) => [Number(r.modelId), Number(r.notified)]));
  },
  ttlSeconds: 3600,
});

/** GET `/analytics/engagement/notified?ids=1,2`: the viewer's own models only; others are left out. */
export const notifiedHandler: RequestHandler = async ({ locals, url }) => {
  const raw = (url.searchParams.get('ids') ?? '').split(',');
  if (raw.length > MAX_MODELS) throw error(400, 'Too many models');
  const ids = raw.map(parseInt4Id);
  if (ids.some((id) => id === null)) throw error(400, 'Invalid id');
  const modelIds = [...new Set(ids as number[])].sort((a, b) => a - b).join(',');

  const counts = await withTimeoutFallback(
    cache.get({ userId: locals.user.id, modelIds }).catch((e) => {
      getLogger().logToAxiom({ name: 'engagement-notified-unavailable', error: safeError(e) });
      return null;
    }),
    TIMEOUT_MS,
    undefined
  );
  if (counts === undefined) getLogger().logToAxiom({ name: 'engagement-notified-timeout' });
  if (!counts) throw error(503, 'Notified counts are unavailable right now.');
  return json(counts, { headers: { 'cache-control': 'private, no-store' } });
};
