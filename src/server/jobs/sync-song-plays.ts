import { clickhouse } from '~/server/clickhouse/client';
import { isFlipt } from '~/server/flipt/client';
import { createJob } from './job';

/**
 * Song plays reach the metric rollups only through the event-engine, which copies them from the
 * tracker table on this event (`apps/event-engine/src/handlers/manual/sync-song-plays.ts`). The
 * engine works out what is missing itself, so a skipped or lost run is covered by the next one.
 */
export const syncSongPlaysJob = createJob('sync-song-plays', '*/5 * * * *', async () => {
  if (await isFlipt('disable-app-entity-metrics')) return { skipped: true };
  if (!clickhouse) return { skipped: true };
  // $exec, not $query: $query appends FORMAT JSONEachRow, and ClickHouse then accepts this
  // INSERT ... VALUES while writing 0 rows, so the event never reaches Kafka.
  await clickhouse.$exec`
    INSERT INTO kafka.manual_events VALUES (now(), 'sync-song-plays', '{}');
  `;
  return { queued: true };
});
