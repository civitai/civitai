import type { CustomClickHouseClient } from '@civitai/clickhouse/client';
import { clickhouseMetricsWriter } from '~/server/clickhouse/metrics-writer-client';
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

export type MetricsSecondaryWriter = Pick<CustomClickHouseClient, 'insert'>;

/** Bound on one secondary insert, so a hung secondary server cannot hold the caller's request. */
export const METRICS_SECONDARY_INSERT_TIMEOUT_MS = 5_000;

/**
 * The writer to dual-write through, or null when the dual write is off: no writer login
 * configured, the flag off, or the flag unreadable. Checked once per operation, so every row of
 * one operation takes the same path.
 */
export async function getMetricsSecondaryWriter(): Promise<MetricsSecondaryWriter | null> {
  if (!clickhouseMetricsWriter) return null;
  try {
    if (!(await isFlipt(FLIPT_FEATURE_FLAGS.METRICS_SECONDARY_DUAL_WRITE))) return null;
  } catch {
    return null;
  }
  return clickhouseMetricsWriter;
}

/**
 * Inserts `values` into `table` on the secondary store. Never throws: a failure is logged with the
 * table and the row count only.
 */
export async function insertMetricsSecondary(
  writer: MetricsSecondaryWriter,
  { table, values, source }: { table: string; values: readonly object[]; source: string }
): Promise<boolean> {
  try {
    await writer.insert({
      table,
      values: values as object[],
      format: 'JSONEachRow',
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
