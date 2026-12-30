import { isModelViewSource } from '@civitai/shared';
import { getClickhouse } from '$lib/server/clickhouse';
import { dbRead } from '$lib/server/db';
import { createCache } from '$lib/server/cache';
import { rangeTtlSeconds } from '$lib/date-range';
import { VIEW_ENTITY } from '$lib/server/view-entities';
import { withUnrecorded, type SourcePoint } from '$lib/analytics/model-view-sources';

type Args = { userId: number; modelId: number; from: string; to: string };

/** Page views of one model per day and source, or null for a model that isn't the caller's. */
async function fetchModelViewSources({
  userId,
  modelId,
  from,
  to,
}: Args): Promise<SourcePoint[] | null> {
  const id = Number(modelId);
  const model = await dbRead
    .selectFrom('Model')
    .where('id', '=', id)
    .select(['userId'])
    .executeTakeFirst();
  if (!model || Number(model.userId) !== Number(userId)) return null;

  const ch = getClickhouse();
  const [sources, totals] = await Promise.all([
    ch.$query<{ date: string; source: string; value: number | string }>(
      `SELECT day AS date, source, sum(views) AS value FROM modelViewSources WHERE modelId = ${id} AND day >= toDate('${from}') AND day <= toDate('${to}') GROUP BY date, source ORDER BY date`
    ),
    // The figure creators see as page views, so the sources have to add up to it.
    ch.$query<{ date: string; value: number | string }>(
      `SELECT createdDate AS date, sum(views) AS value FROM daily_views WHERE entityType = '${VIEW_ENTITY.model}' AND entityId = ${id} AND createdDate >= toDate('${from}') AND createdDate <= toDate('${to}') GROUP BY date`
    ),
  ]);

  const recorded: SourcePoint[] = [];
  for (const { date, source, value } of sources)
    if (isModelViewSource(source))
      recorded.push({ date: String(date), source, views: Number(value) });
  return withUnrecorded(
    recorded,
    totals.map((t) => ({ date: String(t.date), views: Number(t.value) }))
  );
}

export const getModelViewSources = createCache({
  name: 'analytics:model-view-sources',
  fetch: fetchModelViewSources,
  ttlSeconds: ({ from, to }) => rangeTtlSeconds({ from, to }),
}).get;
