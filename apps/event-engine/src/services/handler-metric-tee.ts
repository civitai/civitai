import type { MetricEventRow, MetricRowSink } from '@/services/secondary-metric-tee';
import { logger } from '@/utils/logger';

/**
 * Undefined unless the switch is on and the secondary tee exists. The returned function never
 * throws: a failed handler is redelivered and re-inserts its rows into the primary.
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
