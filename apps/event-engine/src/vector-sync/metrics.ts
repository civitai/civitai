import type { ServerResponse } from 'http';
import { Counter, Gauge, Histogram } from 'prom-client';
import { register } from '@/metrics';
import type { Embedder } from './embedder';

/** `domain` is image, model, article, ...: one series per index. */
export const vectorSyncMetrics = {
  points: new Counter({
    name: 'vector_sync_points_total',
    help: 'Points written to or removed from a vector index, by outcome (embedded, updated, deleted, failed)',
    labelNames: ['domain', 'outcome'],
    registers: [register],
  }),
  skipped: new Counter({
    name: 'vector_sync_points_skipped_total',
    help: 'Rows a vector sync left alone, by reason (unchanged, embed-off, video-disabled, ...)',
    labelNames: ['domain', 'reason'],
    registers: [register],
  }),
  /**
   * A flush that throws records no counts, like its log line. Vectors it stored before failing
   * count as updated or unchanged on the retry, so `embedded` undercounts paid embeds by that much.
   */
  flushErrors: new Counter({
    name: 'vector_sync_flush_errors_total',
    help: 'Flushes that threw and were put back for the next tick',
    labelNames: ['domain'],
    registers: [register],
  }),
  /** A topic created after start stays unsubscribed, and its events wait, until a restart. */
  missingTopics: new Gauge({
    name: 'vector_sync_missing_topics',
    help: 'Configured topics absent from Kafka when the consumer started (1) and so not subscribed',
    labelNames: ['topic'],
    registers: [register],
  }),
  orphanBrakes: new Counter({
    name: 'vector_sync_orphan_brakes_total',
    help: 'Refresh batches whose points with no row were too many to delete, so none were',
    labelNames: ['domain'],
    registers: [register],
  }),
  /** The review vector set's process (review-set/). Times are unix seconds, 0 before the first. */
  reviewSet: {
    proofTime: new Gauge({
      name: 'review_vector_set_proof_timestamp_seconds',
      help: 'When the review vector set last wrote a passing daily proof',
      registers: [register],
    }),
    proofFailures: new Gauge({
      name: 'review_vector_set_proof_failures',
      help: 'Asserts that failed in the newest daily proof',
      registers: [register],
    }),
    sweepTime: new Gauge({
      name: 'review_vector_set_sweep_timestamp_seconds',
      help: 'When the review vector set last completed a full sweep',
      registers: [register],
    }),
    lastEventTime: new Gauge({
      name: 'review_vector_set_last_event_timestamp_seconds',
      help: 'When the review vector set last consumed an Image CDC event',
      registers: [register],
    }),
    oldestPendingKeyAge: new Gauge({
      name: 'review_vector_set_oldest_pending_blob_seconds',
      help: 'Age of the oldest orchestrator blob key still queued for deletion; 0 when none is',
      registers: [register],
    }),
  },
  embedSeconds: new Histogram({
    name: 'vector_sync_embed_duration_seconds',
    help: 'Wall time of one embed call for a flush batch, including rate-limit waits',
    labelNames: ['domain'],
    buckets: [0.5, 1, 2.5, 5, 10, 30, 60, 120, 300],
    registers: [register],
  }),
};

type FlushCounts = {
  embedded: number;
  updated: number;
  deleted: number;
  failed: number;
  embedOff: number;
  unchanged?: number;
  skipped?: Record<string, number>;
};

/** Counts the same numbers a flush logs. */
export function recordFlush(domain: string, stats: FlushCounts) {
  for (const outcome of ['embedded', 'updated', 'deleted', 'failed'] as const)
    if (stats[outcome]) vectorSyncMetrics.points.inc({ domain, outcome }, stats[outcome]);
  const skipped: Record<string, number> = {
    ...stats.skipped,
    unchanged: stats.unchanged ?? 0,
    'embed-off': stats.embedOff,
  };
  for (const [reason, n] of Object.entries(skipped))
    if (n) vectorSyncMetrics.skipped.inc({ domain, reason }, n);
}

type Embed = Pick<Embedder, 'embed'>;

export function timeEmbeds(domain: string, embedder: Embed): Embed {
  return {
    embed: async (...args) => {
      const end = vectorSyncMetrics.embedSeconds.startTimer({ domain });
      try {
        return await embedder.embed(...args);
      } finally {
        end();
      }
    },
  };
}

/** The vector-sync processes answer /metrics on their health port with the shared registry. */
export async function serveMetrics(res: ServerResponse) {
  try {
    const body = await register.metrics();
    res.writeHead(200, { 'Content-Type': register.contentType });
    res.end(body);
  } catch {
    res.writeHead(500);
    res.end();
  }
}
