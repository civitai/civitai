/**
 * Vector-sync: keeps the semantic image collection in step with Postgres from CDC events.
 * Runs as its own process and consumer group (`node dist/vector-sync/consumer.js`), from the
 * same image as the metrics watcher, and never configures the Debezium connector.
 */
import http from 'http';
import { Kafka, type Consumer } from 'kafkajs';
import { assertVectorSyncConfig, config } from '@/config';
import { vectorPgPool } from './pg';
import { logger } from '@/utils/logger';
import { MixedStampError, Embedder } from './embedder';
import { recordFlush, serveMetrics, timeEmbeds, vectorSyncMetrics } from './metrics';
import { ModelMismatchError, VectorStore } from './qdrant';
import { memoryRetryKv, redisRetryStore, retryStore, type RetryStore } from './retries';
import { connectorBlock, staticEmbedBlock, syncImageIds, type SyncDeps } from './sync';

/** Image ids a CDC message touches. Deletes carry the key columns in `before`. */
export function imageIdFromEvent(topic: string, value: unknown): number | null {
  const event = value as {
    op?: string;
    before?: Record<string, unknown> | null;
    after?: Record<string, unknown> | null;
  };
  if (!event || event.op === 'r') return null;
  const row = event.after ?? event.before;
  if (!row) return null;
  const id = topic === 'postgres.Image' ? row.id : row.imageId;
  return typeof id === 'number' ? id : null;
}

export const VECTOR_SYNC_TOPICS = ['postgres.TagsOnImageNew', 'postgres.ImageResourceNew'];
const IMAGE_TOPIC = 'postgres.Image';
/** Above this many pending ids, consumption waits for a flush. */
const MAX_PENDING = 5_000;
const WEDGED_AFTER_MS = 45 * 60_000;
/**
 * Retry-set ids taken into one flush. Flushes are serial, so one huge catch-up flush would hold
 * back every block's delete behind it, and a pause would not take effect until it ended.
 */
const DEFERRED_PER_FLUSH = 512;

type Offset = { topic: string; partition: number; offset: string };

/**
 * Collects image ids from messages and syncs them every `debounceMs`, committing offsets only
 * once the Qdrant writes for everything before them have succeeded. A crash redelivers from the
 * last commit, which the idempotent sync absorbs.
 */
export class VectorSyncQueue {
  private pending = new Set<number>();
  private offsets = new Map<string, Offset>();
  private flushing: Promise<void> | null = null;
  /** When the flush now running began; null between flushes. */
  flushStartedAt: number | null = null;
  lastFlushOk = Date.now();
  /** An embed workflow returning vectors, or a flush succeeding. */
  lastProgress = Date.now();
  /** Failed flushes in a row that made no progress. */
  consecutiveFailures = 0;
  private progressCount = 0;
  /** Why embedding stopped for good (until restart), if it did. */
  embedStopped: string | null = null;
  /** Why embedding is paused right now, if it is; cleared when the check passes again. */
  gateBlocked: string | null = null;
  /**
   * Ids in the retry set as of the last read or write; null until known, so a new process drains
   * what an earlier one left there without waiting for an event.
   */
  retryCount: number | null = null;

  /**
   * `retries`: images that needed embedding while it was paused, and images whose workflow
   * expired, retried by later flushes. Redis in production (see main); in memory by default.
   */
  constructor(
    private readonly deps: SyncDeps,
    private readonly commit: (offsets: Offset[]) => Promise<void>,
    private readonly retries: RetryStore = retryStore(memoryRetryKv(), 'memory')
  ) {}

  add(id: number | null, offset: Offset) {
    if (id !== null) this.pending.add(id);
    this.offsets.set(`${offset.topic}:${offset.partition}`, offset);
  }

  get size() {
    return this.pending.size;
  }

  get isFull() {
    return this.pending.size >= MAX_PENDING;
  }

  flush(): Promise<void> {
    if (!this.flushing) {
      this.flushStartedAt = Date.now();
      this.flushing = this.doFlush().finally(() => {
        this.flushing = null;
        this.flushStartedAt = null;
      });
    }
    return this.flushing;
  }

  private async doFlush() {
    // Retry-set ids go again without waiting for an event to arrive, unless embedding is off.
    const retryDue = this.retryCount !== 0 && !!this.deps.embedder && !this.gateBlocked;
    if (!this.pending.size && !this.offsets.size && !retryDue) {
      this.lastFlushOk = Date.now();
      return;
    }
    const progressAtStart = this.progressCount;
    const ids = [...this.pending];
    const pendingIds = [...ids];
    const offsets = [...this.offsets.values()];
    this.pending = new Set();
    this.offsets = new Map();
    try {
      const started = Date.now();
      // A new collection's model is recorded by one process first (the backfill canary); until
      // then this consumer does not embed into it, so two writers cannot stamp it differently.
      const stamped =
        !!this.deps.embedder && !this.gateBlocked && (await this.deps.store.isStamped());
      if (this.deps.embedder && !this.gateBlocked && !stamped) {
        logger.warn('vector-sync: collection has no recorded model yet; deferring embeds');
      }
      // Taken, not removed: they leave the set only in the settle below, so a failed flush or a
      // crash before it leaves them queued.
      let drained: number[] = [];
      if (stamped) {
        try {
          drained = await this.retries.take(DEFERRED_PER_FLUSH);
          if (!drained.length) this.retryCount = 0;
        } catch (err) {
          // Still queued; the next flush tries again. Nothing new needs Redis to commit.
          logger.warn({ err }, 'vector-sync: retry set unreadable; draining it next flush');
        }
        const have = new Set(ids);
        for (const id of drained) if (!have.has(id)) ids.push(id);
      }
      const { embedder } = this.deps;
      const stats = await syncImageIds(ids, {
        ...this.deps,
        embedder: stamped && embedder ? timeEmbeds('image', embedder) : null,
      });
      const { deferredIds = [], unfinishedIds = [], ...counts } = stats;
      recordFlush('image', counts);
      // Durable before the commit below: an id the settle could not write fails the flush, so its
      // offset is not committed and it comes back. Paused, not stopped: parked for when embedding
      // resumes. Stopped for good, they wait for a reconcile like everything else that is missing.
      const settled = await this.retries.settle({
        done: drained,
        parked: this.deps.embedder ? deferredIds : [],
        expired: unfinishedIds,
      });
      if (settled.size !== undefined) this.retryCount = settled.size;
      const dropped = settled.dropped.length;
      if (dropped) {
        const reasons: Record<string, number> = {};
        for (const [, reason] of settled.dropped) reasons[reason] = (reasons[reason] ?? 0) + 1;
        logger.warn(
          { dropped, reasons, ids: settled.dropped.slice(0, 20).map(([id]) => id) },
          'vector-sync: ids moved to the dropped retry set; reconcile will find them'
        );
      }
      logger.info(
        {
          ids: ids.length,
          ms: Date.now() - started,
          retrying: this.retryCount,
          requeued: unfinishedIds.length,
          dropped,
          ...counts,
        },
        'vector-sync: flushed'
      );
    } catch (err) {
      vectorSyncMetrics.flushErrors.inc({ domain: 'image' });
      // Put the work back; newer offsets taken meanwhile stay, older ones are re-covered by them.
      // Retry-set ids are still in the set.
      for (const id of pendingIds) this.pending.add(id);
      for (const o of offsets) {
        const key = `${o.topic}:${o.partition}`;
        if (!this.offsets.has(key)) this.offsets.set(key, o);
      }
      // A flush that stored some vectors before one batch failed is slow, not stuck.
      if (this.progressCount === progressAtStart) this.consecutiveFailures++;
      else this.consecutiveFailures = 0;
      if (err instanceof ModelMismatchError || err instanceof MixedStampError) {
        // Retrying would pay for the same rejected vectors every tick.
        this.stopEmbedding((err as Error).message);
      }
      throw err;
    }
    try {
      if (offsets.length)
        await this.commit(
          offsets.map((o) => ({ ...o, offset: (BigInt(o.offset) + 1n).toString() }))
        );
    } catch (err) {
      // The writes landed; an uncommitted offset only means a redelivery, which is idempotent.
      logger.warn({ err }, 'vector-sync: offset commit failed');
    }
    this.lastFlushOk = Date.now();
    this.lastProgress = this.lastFlushOk;
    this.consecutiveFailures = 0;
  }

  /** Pauses embedding while `reason` is set, resumes when it is cleared. */
  setGate(reason: string | null) {
    if (reason !== this.gateBlocked) {
      if (reason) logger.warn({ reason }, 'vector-sync: embedding paused');
      else logger.info('vector-sync: embedding resumed');
    }
    this.gateBlocked = reason;
  }

  noteProgress() {
    this.progressCount++;
    this.lastProgress = Date.now();
  }

  /** Embedding stays off until the process restarts; deletes and payload updates carry on. */
  stopEmbedding(reason: string) {
    if (!this.deps.embedder) return;
    logger.error({ reason }, 'vector-sync: embedding stopped');
    this.deps.embedder = null;
    this.embedStopped = reason;
  }

  /**
   * Healthy within 10 minutes of a successful flush. Past that, a flush still finishing
   * workflows stays healthy (killing it would lose paid work), but not one whose flushes keep
   * failing without progress. 45 minutes outlasts a batch's rate-limit backoff plus the
   * 30-minute workflow timeout.
   */
  isHealthy(now = Date.now()) {
    if (now - this.lastFlushOk < 10 * 60_000) return true;
    return this.consecutiveFailures < 3 && now - this.lastProgress < 45 * 60_000;
  }

  /**
   * A flush has run WEDGED_AFTER_MS with no progress: no workflow returned vectors, nothing stored.
   * Every later flush waits on it. A failing flush ends and retries, so it does not count. The same
   * allowance as isHealthy's, so a flush still waiting on paid work is not killed; /live, unlike
   * readiness, restarts the pod for this alone.
   */
  isWedged(now = Date.now()) {
    if (this.flushStartedAt === null) return false;
    const since = Math.max(this.flushStartedAt, this.lastProgress);
    return now - since >= WEDGED_AFTER_MS;
  }
}

/** The /live answer: 503 only for a wedged flush, which a restart clears. */
export function liveness(
  queue: Pick<VectorSyncQueue, 'isWedged' | 'flushStartedAt'>,
  now = Date.now()
) {
  const wedged = queue.isWedged(now);
  return { status: wedged ? 503 : 200, body: { wedged, flushStartedAt: queue.flushStartedAt } };
}

/**
 * The live-sync embedder, or null when this process's config rules embedding out. Whether the
 * connector streams Image is checked by the queue's gate instead, which can pause and resume.
 */
export function consumerEmbedder(): Embedder | null {
  const blocked = staticEmbedBlock();
  if (blocked) {
    logger.warn(
      { reason: blocked },
      'vector-sync: not embedding; only deletes and payload updates run'
    );
    return null;
  }
  // A short step timeout and no outage re-submit: a workflow the orchestrator never picks up
  // expires, its images are re-queued, and the flush commits instead of waiting 30 minutes.
  const timeout = config.vectorSync.embedStepTimeoutSeconds;
  return Embedder.fromConfig(
    'normal',
    timeout ? { stepTimeoutSeconds: timeout, requeueOutages: true } : {}
  );
}

async function main() {
  assertVectorSyncConfig();
  const vs = config.vectorSync;
  const pg = vectorPgPool('vector-sync');
  const store = VectorStore.fromConfig();
  await store.bootstrap();
  const embedder = consumerEmbedder();

  const topics = [
    ...VECTOR_SYNC_TOPICS,
    ...(config.kafka.cdcOnlyTables.includes('public.Image') ? [IMAGE_TOPIC] : []),
  ];
  const kafka = new Kafka({ clientId: 'image-vector-sync', brokers: config.kafka.brokers });
  const consumer: Consumer = kafka.consumer({
    groupId: vs.consumerGroup,
    sessionTimeout: 30000,
    retry: { restartOnFailure: async () => true },
  });
  // With embedding on, fails startup without Redis: committed offsets would otherwise strand
  // re-queued images. With it off nothing is ever re-queued, so deletes and payload updates
  // must not wait on Redis.
  const retries = embedder
    ? await redisRetryStore()
    : { ...retryStore(memoryRetryKv(), vs.collection), close: async () => undefined };
  const queue = new VectorSyncQueue(
    { pg, store, embedder },
    (offsets) => consumer.commitOffsets(offsets),
    retries
  );
  if (embedder) embedder.onProgress = () => queue.noteProgress();
  // Embedding is paused while the connector does not stream Image (blocks would not arrive),
  // and resumes when it does again; a Kafka Connect blip only pauses it.
  const checkGate = () =>
    connectorBlock()
      .then((reason) => queue.setGate(reason))
      .catch((err) => queue.setGate(`gate check failed: ${(err as Error).message}`));
  if (embedder) await checkGate();
  const gate = setInterval(() => {
    if (embedder) void checkGate();
  }, 60_000);

  let stopping = false;
  const timer = setInterval(() => {
    queue
      .flush()
      .catch((err) => logger.error({ err }, 'vector-sync: flush failed; retrying next tick'));
  }, vs.debounceMs);

  http
    .createServer(async (req, res) => {
      if (req.url === '/metrics') return serveMetrics(res);
      if (req.url === '/live') {
        const live = liveness(queue);
        if (live.status !== 200) logger.error(live.body, 'vector-sync: flush wedged');
        res.writeHead(live.status, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(live.body));
      }
      const healthy = queue.isHealthy();
      res.writeHead(healthy ? 200 : 503, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          healthy,
          pending: queue.size,
          embedding: !!embedder && !queue.embedStopped && !queue.gateBlocked,
          embedStopped: queue.embedStopped,
          embedPaused: queue.gateBlocked,
          retrying: queue.retryCount,
        })
      );
    })
    .listen(config.app.healthCheckPort);

  await consumer.connect();
  await consumer.subscribe({ topics, fromBeginning: false });
  logger.info({ topics, group: vs.consumerGroup }, 'vector-sync: consuming');
  await consumer.run({
    autoCommit: false,
    eachBatchAutoResolve: false,
    eachBatch: async ({ batch, resolveOffset, heartbeat, isRunning, isStale }) => {
      // A flush under backpressure can outlast the session timeout.
      const beat = setInterval(() => heartbeat().catch(() => undefined), 5000);
      try {
        for (const message of batch.messages) {
          if (!isRunning() || isStale() || stopping) break;
          let id: number | null = null;
          try {
            id = imageIdFromEvent(batch.topic, JSON.parse(message.value?.toString() ?? 'null'));
          } catch (err) {
            logger.error(
              { err, topic: batch.topic, offset: message.offset },
              'vector-sync: unparseable message; skipping'
            );
          }
          queue.add(id, { topic: batch.topic, partition: batch.partition, offset: message.offset });
          resolveOffset(message.offset);
          while (queue.isFull) {
            await queue.flush().catch(async (err) => {
              logger.error({ err }, 'vector-sync: flush failed under backpressure');
              await new Promise((r) => setTimeout(r, 5000));
            });
            await heartbeat();
          }
        }
        await heartbeat();
      } finally {
        clearInterval(beat);
      }
    },
  });

  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    logger.info({ signal }, 'vector-sync: shutting down');
    clearInterval(timer);
    clearInterval(gate);
    try {
      consumer.pause(topics.map((topic) => ({ topic })));
      await queue.flush();
    } catch (err) {
      logger.error({ err }, 'vector-sync: final flush failed; uncommitted events will redeliver');
    }
    await consumer.disconnect().catch(() => undefined);
    await pg.end().catch(() => undefined);
    await retries.close();
    process.exit(0);
  };
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => void shutdown(signal));
}

if (require.main === module) {
  main().catch((err) => {
    logger.error({ err }, 'vector-sync: failed to start');
    process.exit(1);
  });
}
