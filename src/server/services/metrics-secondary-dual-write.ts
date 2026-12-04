import type { CustomClickHouseClient } from '@civitai/clickhouse/client';
import {
  clickhouseMetricsWriter,
  clickhouseMetricsWriterDatabase,
} from '~/server/clickhouse/metrics-writer-client';
import { FLIPT_FEATURE_FLAGS, isFlipt } from '~/server/flipt/client';
import { logToAxiom, safeError } from '~/server/logging/client';
import { fetchTimeoutSignal } from '~/server/utils/fetch-timeout';

/**
 * Best-effort copies of metric writes into the secondary metrics ClickHouse.
 *
 * Some writes the app makes to the primary ClickHouse (the reaction repair's compensating events,
 * the reaction-abuse exclusion list) otherwise reach the secondary store only through a later
 * catch-up job. With the `metrics-secondary-dual-write` flag on and the writer login configured
 * (`~/server/clickhouse/metrics-writer-client`), the caller repeats the same rows there right after
 * its primary write lands.
 *
 * The primary write stays the source of truth: a secondary write that fails or hangs is logged and
 * dropped, never thrown, and the catch-up job still repairs it later.
 */

/** The writer client plus the database its tables live in (its login has no default database). */
export type MetricsSecondaryWriter = {
  client: Pick<CustomClickHouseClient, 'insert'>;
  database: string;
};

/** Bound on one secondary insert, so a hung secondary server cannot hold the caller's request. */
export const METRICS_SECONDARY_INSERT_TIMEOUT_MS = 5_000;

/**
 * The writer to dual-write through, or null when the dual write is off: no writer login
 * configured, the flag off, or the flag unreadable. Checked once per operation, so every row of
 * one operation takes the same path.
 */
export async function getMetricsSecondaryWriter(): Promise<MetricsSecondaryWriter | null> {
  if (!clickhouseMetricsWriter || !clickhouseMetricsWriterDatabase) return null;
  try {
    if (!(await isFlipt(FLIPT_FEATURE_FLAGS.METRICS_SECONDARY_DUAL_WRITE))) return null;
  } catch {
    return null;
  }
  return { client: clickhouseMetricsWriter, database: clickhouseMetricsWriterDatabase };
}

/**
 * Inserts `values` into `table`, qualified with the writer's database, on the secondary store.
 * Never throws: a failure is logged with the table and the row count only.
 *
 * Waits for the server to flush the insert (`wait_for_async_insert: 1`, overriding the shared
 * client's fire-and-forget 0), so a failure at flush time reaches the catch and is logged instead
 * of vanishing. If the abort fires first the row may still commit later; that is harmless, as the
 * rows are keyed identically to the primary's and the catch-up job deduplicates.
 */
export async function insertMetricsSecondary(
  writer: MetricsSecondaryWriter,
  { table, values, source }: { table: string; values: readonly object[]; source: string }
): Promise<boolean> {
  try {
    await writer.client.insert({
      table: `${writer.database}.${table}`,
      values: values as object[],
      format: 'JSONEachRow',
      clickhouse_settings: { wait_for_async_insert: 1 },
      abort_signal: fetchTimeoutSignal(METRICS_SECONDARY_INSERT_TIMEOUT_MS),
    });
    return true;
  } catch (err) {
    logToAxiom({
      type: 'warning',
      name: 'metrics-secondary-dual-write',
      message: 'secondary metrics insert failed; left to the catch-up job',
      error: safeError(err),
      payload: { table, rows: values.length, source },
    });
    return false;
  }
}
