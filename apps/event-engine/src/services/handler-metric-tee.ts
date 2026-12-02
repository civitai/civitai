import type { MetricEventRow, MetricRowSink } from '@/services/secondary-metric-tee';
import { logger } from '@/utils/logger';

/**
 * The `teeMetricRows` a handler context carries, or undefined when handler rows are not teed.
 *
 * Undefined unless BOTH the METRICS_TEE_HANDLER_INSERTS switch is on AND the secondary tee
 * exists: a handler that finds it undefined keeps its original primary write path unchanged.
 * The returned function never throws: the rows are already in the primary, so a secondary
 * failure must not fail the handler (a failed handler is redelivered and re-inserts its rows).
 */
export function createHandlerMetricTee(
  enabled: boolean,
  sink: Pick<MetricRowSink, 'enqueue'> | null | undefined
): ((rows: MetricEventRow[]) => void) | undefined {
  if (!enabled || !sink) return undefined;
  return (rows) => {
    try {
      sink.enqueue(rows);
    } catch (err) {
      logger.error(
        { err },
        'Secondary metric tee threw on handler rows; primary insert unaffected'
      );
    }
  };
}
