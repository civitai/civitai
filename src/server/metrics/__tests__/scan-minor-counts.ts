import client, { type Counter } from 'prom-client';
import {
  MINOR_REINDEX_QUEUES,
  SCAN_MINOR_REVIEWS,
  ensureRegisterScanMinorMetrics,
} from '~/server/metrics/scan-minor.metrics';

/** The two scan-minor counters' current values on the default registry. */
export async function scanMinorCounts() {
  ensureRegisterScanMinorMetrics();
  const read = async (name: string) =>
    (await (client.register.getSingleMetric(name) as Counter).get()).values[0]?.value ?? 0;
  return { reviews: await read(SCAN_MINOR_REVIEWS), reindex: await read(MINOR_REINDEX_QUEUES) };
}
