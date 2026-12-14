/**
 * The moderation review vector set's process (`node dist/vector-sync/review-set/process.js`): its own
 * consumer group on the Image CDC topic, and one daily pass (sweep, blob deletes, embed, proof).
 * Off unless REVIEW_VECTOR_SET_ENABLED; embedding is a second flag.
 */
import http from 'http';
import { Kafka } from 'kafkajs';
import { assertVectorSyncConfig, config } from '@/config';
import { logger } from '@/utils/logger';
import { subscribeExisting } from '../domain/consumer';
import { serveMetrics } from '../metrics';
import { vectorPgPool } from '../pg';
import { connectorBlock } from '../sync';
import { IMAGE_TOPIC, handleImageEvents } from './handler';
import { bumpDay, poolDb, type TxDb } from './set';
import { deleteQueuedBlobs, refreshGauges, sweep, writeProof, type BlobStore } from './sweep';
import { drain, type DrainDeps } from './drain';

const LOG = 'review-set';

/** Each step runs even when one before it failed; the proof reports what did not complete. */
async function dailyPass(opts: {
  db: TxDb;
  blobs: BlobStore | null;
  embed: Omit<DrainDeps, 'db'> | null;
  topicOffset: () => Promise<number | null>;
}) {
  const { db } = opts;
  const step = async (name: string, fn: () => Promise<unknown>) => {
    try {
      logger.info({ result: await fn() }, `${LOG}: ${name} done`);
    } catch (err) {
      logger.error({ err }, `${LOG}: ${name} failed`);
    }
  };
  await step('sweep', () => sweep(db));
  if (opts.blobs) await step('blob deletes', () => deleteQueuedBlobs(db, opts.blobs!));
  if (opts.embed) await step('embed', () => drain({ db, ...opts.embed! }));
  await step('proof', () =>
    writeProof({ db, cdcBlock: () => connectorBlock(), topicOffset: opts.topicOffset })
  );
  await step('gauges', () => refreshGauges(db));
}

async function main() {
  assertVectorSyncConfig();
  const rs = config.reviewSet;
  if (!rs.enabled) throw new Error('REVIEW_VECTOR_SET_ENABLED is off');
  // Embedding needs both: a key to delete each stored vector's orchestrator copy by, and a store to
  // delete and read it back through. Neither is wired yet, so embedding cannot be turned on.
  if (rs.embedEnabled)
    throw new Error(`${LOG}: embedding needs a blob key source and a blob store`);
  const blobs: BlobStore | null = null;
  const embed: Omit<DrainDeps, 'db'> | null = null;

  const pool = vectorPgPool(LOG);
  const db = poolDb(pool);
  const kafka = new Kafka({ clientId: 'review-vector-set', brokers: config.kafka.brokers });
  const admin = kafka.admin();
  await admin.connect();
  const topicOffset = async () => {
    try {
      const parts = await admin.fetchTopicOffsets(IMAGE_TOPIC);
      return parts.reduce((n, p) => n + Number(p.high), 0);
    } catch (err) {
      logger.error({ err }, `${LOG}: topic offsets unreadable`);
      return null;
    }
  };

  await refreshGauges(db);
  let running = false;
  const tick = () => {
    if (running) return;
    running = true;
    dailyPass({ db, blobs, embed, topicOffset }).finally(() => {
      running = false;
    });
  };
  const timer = setInterval(tick, rs.everyMs);
  setTimeout(tick, 60_000);

  http
    .createServer(async (req, res) => {
      if (req.url === '/metrics') return serveMetrics(res);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ healthy: true, passRunning: running }));
    })
    .listen(config.app.healthCheckPort);

  const consumer = kafka.consumer({
    groupId: rs.consumerGroup,
    sessionTimeout: 30000,
    retry: { restartOnFailure: async () => true },
  });
  await consumer.connect();
  await subscribeExisting(consumer, async () => admin.listTopics(), [IMAGE_TOPIC], LOG);
  await consumer.run({
    // A batch that throws is not resolved, so it is delivered again.
    eachBatch: async ({ batch, heartbeat }) => {
      const values: unknown[] = [];
      for (const message of batch.messages) {
        try {
          values.push(JSON.parse(message.value?.toString() ?? 'null'));
        } catch {
          logger.error({ offset: message.offset }, `${LOG}: unparseable message; skipping`);
        }
      }
      const { events, ...counts } = await handleImageEvents(db, batch.topic, values);
      await bumpDay(db, { events }, events ? new Date() : undefined);
      if (Object.keys(counts).length) logger.info({ counts }, `${LOG}: events applied`);
      await heartbeat();
    },
  });

  const shutdown = async () => {
    clearInterval(timer);
    await consumer.disconnect().catch(() => undefined);
    await admin.disconnect().catch(() => undefined);
    await pool.end().catch(() => undefined);
    process.exit(0);
  };
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => void shutdown());
}

if (require.main === module) {
  main().catch((err) => {
    logger.error({ err }, `${LOG}: failed to start`);
    process.exit(1);
  });
}
