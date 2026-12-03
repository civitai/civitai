import { ClickHouseClient, createClient } from '@clickhouse/client';
import { config, PrimarySwapConfig, SecondaryClickhouseConfig } from '@/config';
import { logger } from '@/utils/logger';
import {
  METRIC_BATCHER_MAX_QUEUE_SIZE,
  type PrimaryInsertTarget,
} from '@/services/metric-event-batcher';
import {
  createSecondaryMetricTee,
  MetricRowSink,
  SECONDARY_INSERT_TIMEOUT_MS,
  SecondaryMetricTee,
} from '@/services/secondary-metric-tee';

/** What the metric batcher is built with: where its primary insert goes, and its copy. */
export type MetricWriteRouting = {
  /** True when the primary insert goes to the secondary destination's store. */
  swapped: boolean;
  /** Client for the batcher's primary insert. The shared default client unless swapped. */
  primary: ClickHouseClient;
  /** Table and settings of the swapped primary insert; undefined means the batcher's default. */
  primaryInsert: PrimaryInsertTarget | undefined;
  /** Best-effort copy of every inserted batch, or null. */
  secondary: MetricRowSink | null;
  /** Closes the client this routing created for a swapped primary. Never the shared client. */
  close(): Promise<void>;
};

type ClientFactory = typeof createClient;

/**
 * Request timeout of the swapped primary write client. It MUST stay above the self-hosted
 * store's 120 s server-side insert quorum timeout: a client that gives up first can see an insert
 * fail that still commits, and then send it again.
 */
export const PRIMARY_SWAP_REQUEST_TIMEOUT_MS = 180_000;

/**
 * Rows the copy to the default store may hold. After a primary outage the batcher hands its whole
 * re-queued backlog to the copy in one flush: the queued events (up to the batcher cap) plus the
 * failed batch put back in front of them, so up to twice the cap after one failed flush. The copy
 * must take all of it while the default store is healthy, so this is derived from the batcher's
 * own cap. Several consecutive failed flushes, each slow enough for the queue to refill, can build
 * a bigger backlog still; the copy then drops its oldest rows, counted as overflow.
 */
export const REVERSE_COPY_MIN_QUEUE_ROWS = 2 * METRIC_BATCHER_MAX_QUEUE_SIZE;

/**
 * Routes the batcher's writes.
 *
 * Off (the default): the primary is the shared default client, inserting exactly as before, and
 * the copy is the optional secondary tee (createSecondaryMetricTee).
 *
 * Swapped (METRICS_PRIMARY_SWAP_ENABLED=true and CLICKHOUSE_SECONDARY_URL set): the primary is a
 * NEW write client built from the secondary destination's settings. The shared default client is
 * not repointed: handler reads, the excluded-users refresh and the drift monitor still use it, and
 * the secondary login is not assumed to be able to read. The default store becomes the
 * best-effort copy, through a tee with its own client and no insert_quorum setting. A primary
 * failure keeps the batcher's existing re-queue / no-commit / backpressure path. The forward tee
 * (METRICS_SECONDARY_TEE_ENABLED) is never built while swapped: the swap flag is the only switch.
 *
 * Any problem building the swapped primary leaves the routing exactly as it is when off.
 */
export function createMetricWriteRouting(
  shared: ClickHouseClient,
  swap: PrimarySwapConfig = config.clickhouse.primarySwap,
  secondaryCfg: SecondaryClickhouseConfig = config.clickhouse.secondary,
  table: string = config.clickhouse.metricEventsTable,
  defaultUrl: string = config.clickhouse.url,
  makeClient: ClientFactory = createClient
): MetricWriteRouting {
  const unswapped = (): MetricWriteRouting => ({
    swapped: false,
    primary: shared,
    primaryInsert: undefined,
    secondary: createSecondaryMetricTee(secondaryCfg, table, makeClient),
    close: async () => undefined,
  });

  if (!swap.enabled) return unswapped();

  if (!secondaryCfg.url) {
    logger.error(
      'METRICS_PRIMARY_SWAP_ENABLED is set but CLICKHOUSE_SECONDARY_URL is not; primary NOT swapped'
    );
    return unswapped();
  }

  let primary: ClickHouseClient;
  try {
    primary = makeClient({
      url: secondaryCfg.url,
      username: secondaryCfg.username,
      password: secondaryCfg.password,
      database: secondaryCfg.database,
      request_timeout: PRIMARY_SWAP_REQUEST_TIMEOUT_MS,
    });
  } catch (err) {
    logger.error(
      { err: err instanceof Error ? err.message : String(err) },
      'Could not create the swapped primary ClickHouse client (check CLICKHOUSE_SECONDARY_URL); primary NOT swapped'
    );
    return unswapped();
  }

  let secondary: SecondaryMetricTee | null = null;
  try {
    secondary = new SecondaryMetricTee(
      makeClient({
        url: defaultUrl,
        request_timeout: SECONDARY_INSERT_TIMEOUT_MS,
        // One send at a time; a second socket covers a stuck one being torn down.
        max_open_connections: 2,
      }),
      {
        // Unqualified, exactly as the default store was written to as the primary.
        table,
        maxQueueRows: Math.max(secondaryCfg.maxQueueRows, REVERSE_COPY_MIN_QUEUE_ROWS),
        insertQuorum: null,
      }
    );
  } catch (err) {
    logger.error(
      { err: err instanceof Error ? err.message : String(err) },
      'Swapped primary: could not create the copy to the default ClickHouse; it gets no rows'
    );
  }

  logger.info(
    {
      database: secondaryCfg.database,
      table,
      requestTimeoutMs: PRIMARY_SWAP_REQUEST_TIMEOUT_MS,
      copyToDefault: secondary !== null,
    },
    'Metric batcher primary SWAPPED to the secondary destination'
  );
  return {
    swapped: true,
    primary,
    primaryInsert: {
      table: `${secondaryCfg.database}.${table}`,
      clickhouse_settings: { insert_quorum: '2' },
    },
    secondary,
    close: async () => {
      try {
        await primary.close();
      } catch (err) {
        logger.warn({ err }, 'Swapped primary ClickHouse client close failed');
      }
    },
  };
}
