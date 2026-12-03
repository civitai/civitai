import { clickhouse } from '~/server/clickhouse/client';
import {
  CAPTURE_OFF,
  createSampledRowBuffer,
  type CaptureConfig,
  type SampledRowBufferDeps,
} from '~/server/clickhouse/sampled-row-buffer';
import { ensureFliptInitialized, getFliptVariantDetailSync } from '~/server/flipt/client';
import { registerCounterWithLabels } from '~/server/prom/client';
import type { TrackFeedInput } from '~/server/schema/track.schema';
import { createTtlMemo } from '~/server/utils/ttl-memoize';
import {
  buildFeedEventRow,
  type FeedEventRow,
  type FeedEventViewer,
} from '~/server/services/feed-events-row';

export { allowedFilters, buildFeedEventRow } from '~/server/services/feed-events-row';
export type { FeedEventRow, FeedEventViewer } from '~/server/services/feed-events-row';

export const FEED_EVENTS_TABLE = 'feedEvents';
// The share of browser sessions recorded. A Flipt variant whose key is the rate ("0.1"), so the
// dial moves without a deploy; no match, an unknown key or Flipt down all read as 0 (off).
export const FEED_EVENTS_SAMPLE_RATE_FLAG = 'feed-events-sample-rate';
const CONFIG_TTL_MS = 15_000;

const batchCounter = registerCounterWithLabels({
  name: 'feed_events_batches_total',
  help: 'Feed event ClickHouse inserts by outcome',
  labelNames: ['outcome'] as const,
});
const rowCounter = registerCounterWithLabels({
  name: 'feed_events_rows_total',
  help: 'Feed event rows sampled (buffered) or shed while an insert was in flight (dropped)',
  labelNames: ['outcome'] as const,
});

export function parseSampleRate(variantKey: string | undefined): number {
  const rate = Number(variantKey);
  return Number.isFinite(rate) && rate > 0 ? Math.min(rate, 1) : 0;
}

export type FeedEventsRecorder = {
  /**
   * `getViewer` runs only for a sampled session; a null viewer drops the event. `onRow`, when given,
   * sees the row as it is buffered (the beacon-go shadow sampler compares it); it must not throw.
   */
  record: (
    input: TrackFeedInput,
    getViewer: () => Promise<FeedEventViewer | null>,
    onRow?: (row: FeedEventRow) => void
  ) => Promise<void>;
  flush: () => Promise<void>;
};

export function createFeedEventsRecorder(
  deps: Omit<SampledRowBufferDeps<FeedEventRow>, 'table' | 'counters'>
): FeedEventsRecorder {
  const rows = createSampledRowBuffer<FeedEventRow>({
    ...deps,
    table: FEED_EVENTS_TABLE,
    counters: { batches: batchCounter, rows: rowCounter },
  });
  return {
    // Sampled per browser session, so a session's loads, seen rows and clicks are kept together.
    record: async (input, getViewer, onRow) => {
      if (!(await rows.keeps(input.sessionKey))) return;
      const viewer = await getViewer();
      if (!viewer) return;
      await rows.push(
        (at) => {
          const row = buildFeedEventRow(input, viewer, at);
          onRow?.(row);
          return row;
        },
        { sampleKey: input.sessionKey }
      );
    },
    flush: rows.flush,
  };
}

const disabledRecorder: FeedEventsRecorder = {
  record: async () => undefined,
  flush: async () => undefined,
};

let instance: FeedEventsRecorder | undefined;

export function feedEventsRecorder(): FeedEventsRecorder {
  if (instance) return instance;
  const client = clickhouse;
  if (!client) return (instance = disabledRecorder);
  return (instance = createFeedEventsRecorder({
    getConfig: createTtlMemo(async (): Promise<CaptureConfig> => {
      try {
        await ensureFliptInitialized();
        const detail = getFliptVariantDetailSync(FEED_EVENTS_SAMPLE_RATE_FLAG);
        const sampleRate = detail?.match ? parseSampleRate(detail.variantKey ?? undefined) : 0;
        return { sampleRate, until: Number.POSITIVE_INFINITY };
      } catch {
        return CAPTURE_OFF;
      }
    }, CONFIG_TTL_MS),
    insert: async (rows) => {
      // Skipping unknown fields lets rows land, untagged, on a table the cohort DDL has not reached.
      await client.insert({
        table: FEED_EVENTS_TABLE,
        values: rows,
        format: 'JSONEachRow',
        clickhouse_settings: { input_format_skip_unknown_fields: 1 },
      });
    },
  }));
}
