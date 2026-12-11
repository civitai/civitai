import client, { type Counter, type Registry } from 'prom-client';

export const SCAN_MINOR_REVIEWS = 'scan_minor_review_total';
export const MINOR_REINDEX_QUEUES = 'image_minor_reindex_queue_total';

// Seeded at 0 so the series exists before the first inc: an alert reads a real series, and a
// counter born on its first inc loses that count to increase().
function ensureCounter(reg: Registry, name: string, help: string) {
  const existing = reg.getSingleMetric(name) as Counter | undefined;
  if (existing) return existing;
  const counter = new client.Counter({ name, help, registers: [reg] });
  counter.inc(0);
  return counter;
}

export function ensureRegisterScanMinorMetrics(reg: Registry = client.register) {
  return {
    reviews: ensureCounter(
      reg,
      SCAN_MINOR_REVIEWS,
      'Image scans that sent the image to minor review'
    ),
    reindexQueues: ensureCounter(
      reg,
      MINOR_REINDEX_QUEUES,
      'Reindex fan-outs queued for images whose minor flag counts'
    ),
  };
}

export const countScanMinorReview = (reg: Registry = client.register) =>
  ensureRegisterScanMinorMetrics(reg).reviews.inc();

export const countMinorReindexQueue = (reg: Registry = client.register) =>
  ensureRegisterScanMinorMetrics(reg).reindexQueues.inc();
