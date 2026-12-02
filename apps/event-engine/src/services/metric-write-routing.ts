import { ClickHouseClient, createClient } from '@clickhouse/client';
import { config, PrimarySwapConfig, SecondaryClickhouseConfig } from '@/config';
import { logger } from '@/utils/logger';
import type { PrimaryInsertTarget } from '@/services/metric-event-batcher';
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
 * failure keeps the batcher's existing re-queue / no-commit / backpressure path.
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
      request_timeout: swap.requestTimeoutMs,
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
        maxQueueRows: secondaryCfg.maxQueueRows,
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
      requestTimeoutMs: swap.requestTimeoutMs,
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
