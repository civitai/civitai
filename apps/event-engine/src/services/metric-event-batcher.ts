import { ClickHouseClient } from '@clickhouse/client'
import { MetricEvent, KafkaOffsetMeta } from '../types/events'
import { logger } from '../utils/logger'
import { config } from '../config'
import { metricBatcherMetrics } from '@/metrics'
import type { MetricEventRow, MetricRowSink } from './secondary-metric-tee'

export type OffsetSnapshot = Map<string, string>

type FlushSubscriber = (snapshot: OffsetSnapshot) => void | Promise<void>

/**
 * Where the primary insert goes when it is not the default store: a fully qualified table. No
 * ClickHouse settings are sent with it: the store's server-side user profile owns insert_quorum,
 * as it does for the secondary tee. Absent, the batcher inserts exactly as it always has.
 */
export type PrimaryInsertTarget = {
  table: string
}

/**
 * Default cap on the batcher's queue (add() throws BatcherBackpressureError at it). The cap is on
 * the QUEUED events only: a flush in flight has already taken its batch, and a failed flush puts
 * that batch back in front of whatever arrived meanwhile, so one recovery flush can carry more.
 */
export const METRIC_BATCHER_MAX_QUEUE_SIZE = 500_000

const partitionKey = (topic: string, partition: number) => `${topic}:${partition}`

const INT32_MIN = -2_147_483_648
const INT32_MAX = 2_147_483_647

/** An Int32 column value, a digits-only string coerced to one, or undefined when it cannot be. */
function toInt32(value: unknown): number | undefined {
  const n = typeof value === 'string' && /^-?\d+$/.test(value) ? Number(value) : value
  return typeof n === 'number' && Number.isInteger(n) && n >= INT32_MIN && n <= INT32_MAX ? n : undefined
}

/**
 * The ClickHouse row for an event, or the name of the first field ClickHouse would refuse to
 * parse. entityId, userId and metricValue are Int32 columns: one string such as
 * "123-20260909150629757" fails the whole insert with code 27.
 */
export function toMetricEventRow(event: MetricEvent): MetricEventRow | { invalid: string } {
  const entityId = event.entityId == null ? event.entityId : toInt32(event.entityId)
  if (entityId === undefined && event.entityId !== undefined) return { invalid: 'entityId' }
  const userId = toInt32(event.userId ?? 0)
  if (userId === undefined) return { invalid: 'userId' }
  const metricValue = toInt32(event.metricValue)
  if (metricValue === undefined) return { invalid: 'metricValue' }
  if (typeof event.entityType !== 'string') return { invalid: 'entityType' }
  if (typeof event.metricType !== 'string') return { invalid: 'metricType' }
  return {
    entityId,
    entityType: event.entityType,
    metricType: event.metricType,
    metricValue,
    userId,
    createdAt: event.timestamp ?? new Date(),
  }
}

/**
 * ClickHouse error codes that mean the rows themselves could not be parsed, as opposed to the
 * server, network or table being unavailable. Only these are worth splitting a batch over.
 * Not TYPE_MISMATCH or CANNOT_CONVERT_TYPE: a changed column or a materialized view on the
 * table raises those for every row, and a bad row surfaces as a parse error anyway.
 */
const ROW_DATA_ERROR_CODES = new Set([
  '6', // CANNOT_PARSE_TEXT
  '25', // CANNOT_PARSE_ESCAPE_SEQUENCE
  '26', // CANNOT_PARSE_QUOTED_STRING
  '27', // CANNOT_PARSE_INPUT_ASSERTION_FAILED
  '38', // CANNOT_PARSE_DATE
  '41', // CANNOT_PARSE_DATETIME
  '72', // CANNOT_PARSE_NUMBER
  '117', // INCORRECT_DATA
])

export function isRowDataError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code
  return typeof code === 'string' && ROW_DATA_ERROR_CODES.has(code)
}

type Item = { event: MetricEvent; row: MetricEventRow }

/** An insert failed for a reason other than its rows; `unlanded` never reached ClickHouse. */
class UnlandedInsertError extends Error {
  constructor(
    readonly original: unknown,
    readonly unlanded: Item[],
  ) {
    super('metric insert failed')
  }
}

/**
 * Batches metric events for efficient insertion into ClickHouse.
 *
 * Tracks the highest Kafka offset per (topic, partition) that has entered the
 * queue. On a successful flush the snapshot of those offsets is emitted to
 * subscribers, so the consumer can commit "up to and including" that offset
 * to Kafka — events earlier than the snapshot are now durable in ClickHouse.
 *
 * On flush failure events are re-queued and the high-water marks are
 * restored so the next flush retries the same range.
 */
/**
 * Thrown by add() when the queue exceeds maxQueueSize. The Kafka consumer
 * uses this to apply backpressure: re-throwing out of eachBatch makes
 * KafkaJS back off until ClickHouse recovers and the queue drains.
 */
export class BatcherBackpressureError extends Error {
  constructor(queueSize: number, limit: number) {
    super(`MetricEventBatcher queue is full (${queueSize} >= ${limit})`)
    this.name = 'BatcherBackpressureError'
  }
}

export class MetricEventBatcher {
  private queue: MetricEvent[] = []
  private highWater: Map<string, string> = new Map()
  private flushSubscribers: FlushSubscriber[] = []
  private interval: NodeJS.Timeout | null = null
  private flushPromise: Promise<void> | null = null

  constructor(
    private chClient: ClickHouseClient,
    private batchIntervalMs: number = config.app.batchInsertIntervalMs,
    private maxBatchSize: number = 10000,
    // Hard cap on in-memory queue. Set high enough to absorb a transient
    // ClickHouse blip but low enough to fail before OOM. ~50× the normal
    // flush size.
    private maxQueueSize: number = METRIC_BATCHER_MAX_QUEUE_SIZE,
    // Optional copy of every inserted batch to a second destination: must never block or fail the flush.
    private secondary: MetricRowSink | null = null,
    // Rows ClickHouse refuses one at a time are dropped, at most this many per flush. Beyond it
    // nothing is dropped and the batch is re-queued: so many bad rows suggests the table changed.
    private maxRejectedRowsPerFlush: number = 10,
    // Set only when the primary is swapped to another store (see metric-write-routing.ts).
    private primaryInsert: PrimaryInsertTarget | undefined = undefined,
  ) {}

  isUnderPressure(): boolean {
    return this.queue.length >= this.maxQueueSize
  }

  async start(): Promise<void> {
    if (this.interval) return

    this.interval = setInterval(() => {
      this.flush().catch(err => {
        logger.error({ err }, 'Failed to flush metric events')
      })
    }, this.batchIntervalMs)

    logger.info(`Metric event batcher started (interval: ${this.batchIntervalMs}ms)`)
  }

  async stop(): Promise<void> {
    if (this.interval) {
      clearInterval(this.interval)
      this.interval = null
    }

    // Drain the queue completely. A single flush() may only handle the
    // snapshot it took at entry; events added during that flush (or marks
    // accumulated for empty-handler messages) require another pass.
    // Bounded by attempts so a permanent ClickHouse outage doesn't hang
    // shutdown forever.
    const maxAttempts = 10
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (this.queue.length === 0 && this.highWater.size === 0) break
      try {
        await this.flush()
      } catch (err) {
        logger.error({ err, attempt }, 'Final flush failed; bailing out')
        await this.stopSecondary()
        // Rethrow so the caller knows offsets aren't durable.
        throw err
      }
    }

    await this.stopSecondary()

    if (this.queue.length > 0 || this.highWater.size > 0) {
      logger.warn(
        { queue: this.queue.length, marks: this.highWater.size },
        'Batcher stopped with residual queue/marks after max drain attempts',
      )
    }

    logger.info('Metric event batcher stopped')
  }

  /**
   * Add an event to the batch queue.
   *
   * Crucially we do NOT update the high-water mark here. If we did, a
   * handler that emits an event and then throws (or another handler for
   * the same Kafka message fails) would still advance the commit cursor
   * past a failed message. The commit cursor is only advanced via
   * markOffset(), called by the event processor after every handler for
   * the message has succeeded.
   */
  add(event: MetricEvent): void {
    if (this.queue.length >= this.maxQueueSize) {
      throw new BatcherBackpressureError(this.queue.length, this.maxQueueSize)
    }

    this.queue.push(event)
    metricBatcherMetrics.queueSize.set(this.queue.length)

    // flush() joins one in flight, so each add() during a slow flush would log its failure again.
    if (this.queue.length >= this.maxBatchSize && !this.flushPromise) {
      this.flush().catch(err => {
        logger.error({ err }, 'Failed to flush at max batch size')
      })
    }
  }

  /**
   * Record a Kafka offset as durable-once-the-next-flush-succeeds. Called
   * by the event processor after every handler for a Kafka message has
   * resolved. This is the only path that advances the commit cursor.
   */
  markOffset(meta: KafkaOffsetMeta): void {
    this.recordOffset(meta)
  }

  private recordOffset(meta: KafkaOffsetMeta): void {
    const key = partitionKey(meta.topic, meta.partition)
    const prev = this.highWater.get(key)
    if (!prev || BigInt(meta.offset) > BigInt(prev)) {
      this.highWater.set(key, meta.offset)
    }
  }

  /**
   * Register a callback invoked after every successful flush with the
   * offset snapshot for that flush. The consumer uses this to commit
   * offsets only for events that are now durable in ClickHouse.
   */
  onFlushed(cb: FlushSubscriber): void {
    this.flushSubscribers.push(cb)
  }

  /**
   * Flush the current batch to ClickHouse. Single-flighted — concurrent
   * callers await the in-flight flush.
   */
  async flush(): Promise<void> {
    if (this.flushPromise) {
      await this.flushPromise
      return
    }

    if (this.queue.length === 0 && this.highWater.size === 0) return

    const batch = this.queue.splice(0)
    const snapshot: OffsetSnapshot = new Map(this.highWater)
    this.highWater.clear()

    this.flushPromise = this.processBatch(batch, snapshot)
    try {
      await this.flushPromise
    } finally {
      this.flushPromise = null
    }
  }

  private async processBatch(batch: MetricEvent[], snapshot: OffsetSnapshot): Promise<void> {
    const endTimer = metricBatcherMetrics.batchFlushDuration.startTimer()

    try {
      const items: Item[] = []
      for (const event of batch) {
        const row = toMetricEventRow(event)
        if ('invalid' in row) this.reject(event, `invalid ${row.invalid}`)
        else items.push({ event, row })
      }
      await this.insertIsolatingRejectedRows(items)

      endTimer()

      // Commit offsets AFTER the insert succeeds, so a committed offset always
      // implies durability in ClickHouse. A commit failure simply leaves the
      // offsets uncommitted: Kafka redelivers the batch, and the
      // entityMetricEvents_month ReplacingMergeTree collapses the re-insert when
      // it merges (until then a query sees both copies). The Redis
      // cache is applied inline + idempotently in the event processor, so it is
      // independent of this commit and needs no gating here.
      for (const cb of this.flushSubscribers) {
        try {
          await cb(snapshot)
        } catch (err) {
          logger.error({ err }, 'onFlushed subscriber threw; offsets stay uncommitted, batch will redeliver')
        }
      }

      metricBatcherMetrics.batchesFlushed.inc()
      metricBatcherMetrics.eventsInBatches.inc(batch.length)
      metricBatcherMetrics.queueSize.set(this.queue.length)

      logger.debug(`Flushed ${batch.length} metric events to ClickHouse`)
    } catch (err) {
      endTimer()
      metricBatcherMetrics.batchesFailed.inc()

      // Re-queue every event that did not land and restore the high-water marks so the
      // next flush retries the same range. concat, not unshift(...batch): spreading an
      // outage-sized batch into call arguments overflows the stack, and the throw would
      // skip restoring the marks below, so a later flush would commit past the lost batch.
      const requeue = err instanceof UnlandedInsertError ? err.unlanded.map(i => i.event) : batch
      this.queue = requeue.concat(this.queue)
      for (const [key, offset] of snapshot) {
        const cur = this.highWater.get(key)
        if (!cur || BigInt(offset) > BigInt(cur)) {
          this.highWater.set(key, offset)
        }
      }
      metricBatcherMetrics.queueSize.set(this.queue.length)

      const cause = err instanceof UnlandedInsertError ? err.original : err
      logger.error({ err: cause, batchSize: batch.length, requeued: requeue.length }, 'Failed to insert metric batch')
      throw cause
    }
  }

  /**
   * Insert the rows, and when ClickHouse refuses them as unparseable, split the batch until the
   * refused rows stand alone and drop those, so one bad row cannot wedge the pipeline (a re-queued
   * batch fails the same way forever and its offsets never commit). Any other failure throws an
   * UnlandedInsertError carrying the rows that did not land, for re-queueing.
   *
   * Refused rows are dropped only once the whole batch is through, and only when some other row in
   * it landed and no more than maxRejectedRowsPerFlush were refused. Otherwise they are re-queued
   * with the rest: a table that refuses every row loses nothing, it backs up as in an outage.
   */
  private async insertIsolatingRejectedRows(items: Item[]): Promise<void> {
    const pending: Item[][] = items.length > 0 ? [items] : []
    const refused: { item: Item; err: unknown }[] = []
    let landedAny = false
    while (pending.length > 0) {
      const chunk = pending.pop() as Item[]
      const rows = chunk.map(i => i.row)
      try {
        await this.chClient.insert({
          table: this.primaryInsert?.table ?? config.clickhouse.metricEventsTable,
          values: rows,
          format: 'JSONEachRow',
        })
        landedAny = true
        this.teeToSecondary(rows)
      } catch (err) {
        const capped = chunk.length === 1 && refused.length >= this.maxRejectedRowsPerFlush
        if (!isRowDataError(err) || capped) {
          throw new UnlandedInsertError(err, refused.map(r => r.item).concat(chunk, ...pending))
        }
        if (chunk.length === 1) {
          refused.push({ item: chunk[0], err })
        } else {
          const mid = Math.ceil(chunk.length / 2)
          pending.push(chunk.slice(mid), chunk.slice(0, mid))
        }
      }
    }
    if (refused.length > 0 && !landedAny) {
      throw new UnlandedInsertError(refused[0].err, refused.map(r => r.item))
    }
    for (const { item, err } of refused) {
      this.reject(item.event, `ClickHouse code ${(err as { code: string }).code}`, err)
    }
  }

  /** Drop an event ClickHouse cannot take. The log line is the dead letter: it carries the event. */
  private reject(event: MetricEvent, reason: string, err?: unknown): void {
    metricBatcherMetrics.eventsRejected.inc({ entityType: String(event.entityType), metricType: String(event.metricType) })
    const { _kafka, ...fields } = event
    logger.error({ err, reason, event: fields, kafka: _kafka }, 'Dropped a metric event ClickHouse cannot insert')
  }

  /** Hand rows to the secondary destination. Synchronous and never throws. */
  private teeToSecondary(rows: MetricEventRow[]): void {
    if (!this.secondary) return
    try {
      this.secondary.enqueue(rows)
    } catch (err) {
      logger.error({ err }, 'Secondary metric tee threw on enqueue; primary flush unaffected')
    }
  }

  /** Best-effort, time-bounded drain of the secondary destination. Never throws. */
  private async stopSecondary(): Promise<void> {
    if (!this.secondary) return
    try {
      await this.secondary.stop()
    } catch (err) {
      logger.warn({ err }, 'Secondary metric tee stop failed')
    }
  }

  getStats() {
    metricBatcherMetrics.queueSize.set(this.queue.length)
    return {
      currentQueueSize: this.queue.length,
      partitionsTracked: this.highWater.size,
    }
  }
}
