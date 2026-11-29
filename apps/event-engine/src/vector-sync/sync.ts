import type { Pool } from 'pg';
import { config } from '@/config';
import { CONNECTOR_NAME } from '@/services/debezium-manager';
import { buildEmbedInput, type Embedder, type EmbedInput, type EmbedResult } from './embedder';
import { isEligible, type ImageRow } from './eligibility';
import type { VectorStore } from './qdrant';
import { getImageRows, getPayloads, type ImagePayload } from './source';

export type VectorStoreLike = Pick<
  VectorStore,
  'existing' | 'delete' | 'setPayloads' | 'upsert' | 'assertModel' | 'isStamped'
>;

export type SyncDeps = {
  pg: Pick<Pool, 'query'>;
  store: VectorStoreLike;
  /** Null when embedding is switched off: eligible images with no point are counted, not embedded. */
  embedder: Pick<Embedder, 'embed'> | null;
  dryRun?: boolean;
  /**
   * How long one sync waits on its embed workflows; what is still running then is left out
   * (SyncStats.unfinishedIds). Unset waits for every workflow.
   */
  embedWaitMs?: number;
};

export type SyncStats = {
  eligible: number;
  embedded: number;
  updated: number;
  deleted: number;
  failed: number;
  embedOff: number;
  skipped: Record<string, number>;
  /** Ids that needed embedding while it was off; the consumer retries them later. */
  deferredIds?: number[];
  /** Ids whose embed was still running at `embedWaitMs`: nothing stored, the caller retries them. */
  unfinishedIds?: number[];
};

export function emptyStats(): SyncStats {
  return { eligible: 0, embedded: 0, updated: 0, deleted: 0, failed: 0, embedOff: 0, skipped: {} };
}

export function addStats(into: SyncStats, from: SyncStats) {
  for (const key of ['eligible', 'embedded', 'updated', 'deleted', 'failed', 'embedOff'] as const)
    into[key] += from[key];
  for (const [reason, n] of Object.entries(from.skipped))
    into.skipped[reason] = (into.skipped[reason] ?? 0) + n;
}

/**
 * Why embedding may not run, or null if it may. Embedding is paid, and a vector is only safe to
 * create while Image changes stream: block, review and scan changes touch no other table this
 * consumer reads, so without them a blocked image would keep its vector until a reconcile.
 */
export async function embedBlockedReason({
  withoutImageCdc = false,
  fetchImpl = globalThis.fetch,
}: { withoutImageCdc?: boolean; fetchImpl?: typeof fetch } = {}): Promise<string | null> {
  return (
    staticEmbedBlock({ withoutImageCdc }) ?? (withoutImageCdc ? null : connectorBlock(fetchImpl))
  );
}

/** The conditions this process's own config decides. */
export function staticEmbedBlock({ withoutImageCdc = false } = {}): string | null {
  if (!config.vectorSync.embedEnabled) return 'VECTOR_SYNC_EMBED_ENABLED is off';
  if (!withoutImageCdc && !config.kafka.cdcOnlyTables.includes('public.Image')) {
    return 'CDC_IMAGE_ENABLED is off, so blocks would not reach the index';
  }
  return null;
}

/**
 * Whether the connector streams `needed` right now. This process's flag says nothing about the
 * connector, which is configured elsewhere (the metrics watcher or the deployment), so ask Kafka
 * Connect.
 */
export async function connectorBlock(
  fetchImpl: typeof fetch = globalThis.fetch,
  needed: string[] = ['public.Image']
): Promise<string | null> {
  const connectUrl = process.env.DEBEZIUM_CONNECT_URL;
  if (!connectUrl) return 'DEBEZIUM_CONNECT_URL is unset, so the stream cannot be verified';
  try {
    const base = `${connectUrl}/connectors/${CONNECTOR_NAME}`;
    const [configRes, statusRes] = await Promise.all([
      fetchImpl(`${base}/config`),
      fetchImpl(`${base}/status`),
    ]);
    if (!configRes.ok || !statusRes.ok) {
      return `the connector could not be read (${configRes.status}/${statusRes.status})`;
    }
    const conf = (await configRes.json()) as Record<string, unknown>;
    // Trimmed as Debezium does: a folded YAML list leaves a space before each line's first entry.
    const tables = String(conf['table.include.list'] ?? '')
      .split(',')
      .map((t) => t.trim());
    const missing = needed.find((t) => !tables.includes(t));
    if (missing) return `the connector does not stream ${missing}`;
    // Listed is not flowing: a failed task streams nothing.
    const status = (await statusRes.json()) as {
      connector?: { state?: string };
      tasks?: Array<{ state?: string }>;
    };
    const running =
      status.connector?.state === 'RUNNING' &&
      !!status.tasks?.length &&
      status.tasks.every((t) => t.state === 'RUNNING');
    if (!running) return 'the connector is not running';
  } catch (err) {
    return `the connector could not be read (${(err as Error).message})`;
  }
  return null;
}

/** Re-reads the images and makes Qdrant match their current state. */
export async function syncImageIds(ids: number[], deps: SyncDeps): Promise<SyncStats> {
  const unique = [...new Set(ids)];
  const rows = await getImageRows(deps.pg as Pool, unique);
  const found = new Set(rows.map((r) => r.id));
  return syncRows(
    rows,
    unique.filter((id) => !found.has(id)),
    deps
  );
}

/**
 * Eligible with a point: payload overwritten. Eligible without one: embedded. Everything else,
 * including ids with no row (`goneIds`): point deleted. Idempotent, so a redelivered event or a
 * resumed backfill page only repeats work it can afford.
 */
export async function syncRows(
  rows: ImageRow[],
  goneIds: number[],
  deps: SyncDeps
): Promise<SyncStats> {
  const { stats, inputs, payloads } = await prepareRows(rows, goneIds, deps);
  if (!inputs.length || !deps.embedder) return stats;

  // Each workflow's vectors are stored as it returns, so a process killed mid-call loses only
  // the workflows still in flight; a re-run finds the rest as existing points.
  const store = vectorWriter(payloads, stats, deps);
  // A few workflows the orchestrator never picks up would otherwise hold the whole sync (and the
  // consumer's offsets) until their 30-minute step timeout expires them.
  const wait = deps.embedWaitMs ? new AbortController() : null;
  const timer = wait && setTimeout(() => wait.abort(), deps.embedWaitMs);
  let result: EmbedResult;
  try {
    result = await deps.embedder.embed(inputs, {
      acceptStamp: (stamp) => deps.store.assertModel(stamp),
      onVectors: async (vectors) => void (await store(vectors)),
      signal: wait?.signal,
    });
  } finally {
    if (timer) clearTimeout(timer);
  }
  // Whatever was not stored as it came (an embedder without onVectors, or a failed early write).
  await store(result.vectors);
  stats.failed = result.failed.length;
  if (result.unfinished?.length) stats.unfinishedIds = result.unfinished;

  // Stored what was paid for; now surface the failure so the caller retries the rest.
  if (result.error) throw result.error;
  return stats;
}

/**
 * Applies the deletes and payload rewrites `rows` need and returns the inputs still to embed,
 * with their payloads. Writes nothing in a dry run; with embedding off the inputs are only counted.
 * `paceWrites` is given each group's write count before it is written.
 */
export async function prepareRows(
  rows: ImageRow[],
  goneIds: number[],
  deps: SyncDeps,
  paceWrites?: (writes: number) => Promise<void>
): Promise<{ stats: SyncStats; inputs: EmbedInput[]; payloads: Map<number, ImagePayload> }> {
  const stats = emptyStats();
  const eligible = rows.filter(isEligible);
  const remove = [...goneIds, ...rows.filter((r) => !isEligible(r)).map((r) => r.id)];
  stats.eligible = eligible.length;

  // Every new upload passes through here unscanned; only ids with a point cost a delete.
  const [existing, toDelete] = await Promise.all([
    deps.store.existing(eligible.map((r) => r.id)),
    deps.store.existing(remove),
  ]);
  const payloads = await getPayloads(deps.pg as Pool, eligible);
  const update = new Map([...payloads].filter(([id]) => existing.has(id)));

  const inputs: EmbedInput[] = [];
  for (const row of eligible) {
    if (existing.has(row.id)) continue;
    const built = buildEmbedInput(row);
    if ('skip' in built) stats.skipped[built.skip] = (stats.skipped[built.skip] ?? 0) + 1;
    else inputs.push(built.input);
  }

  stats.deleted = toDelete.size;
  stats.updated = update.size;
  if (deps.dryRun) {
    // Counts what a real run would embed.
    stats.embedded = inputs.length;
    return { stats, inputs: [], payloads };
  }

  await paceWrites?.(toDelete.size + update.size);
  await deps.store.delete([...toDelete]);
  await deps.store.setPayloads(update);
  if (!deps.embedder) {
    stats.embedOff = inputs.length;
    stats.deferredIds = inputs.map((i) => Number(i.id));
    return { stats, inputs: [], payloads };
  }
  return { stats, inputs, payloads };
}

/**
 * Stores vectors as points with their payloads, adding to `stats`, and returns the ids it stored
 * (including any deleted again because they lapsed meanwhile). Each id is stored once.
 */
export function vectorWriter(
  payloads: Map<number, ImagePayload>,
  stats: SyncStats,
  deps: SyncDeps,
  paceWrites?: (writes: number) => Promise<void>
) {
  const written = new Set<number>();
  return async (vectors: Iterable<[number, number[]]>): Promise<number[]> => {
    const points = [...vectors]
      .filter(([id]) => payloads.has(id) && !written.has(id))
      .map(([id, vector]) => ({ id, vector, payload: payloads.get(id)! }));
    if (!points.length) return [];
    await paceWrites?.(points.length);
    await deps.store.upsert(points);
    const ids = points.map((p) => p.id);
    for (const id of ids) written.add(id);
    stats.embedded += ids.length;

    // The rows were read before a slow embed. A change made meanwhile may already have been
    // applied by another worker, which this upsert would undo: a block (its delete) or an
    // nsfwLevel or tag change (its payload). Re-reading right after each write closes that
    // window; any change committed later arrives as its own event, and by then the point exists.
    const now = await getImageRows(deps.pg as Pool, ids);
    const stillEligible = now.filter(isEligible);
    const eligibleIds = new Set(stillEligible.map((r) => r.id));
    const lapsed = ids.filter((id) => !eligibleIds.has(id));
    await deps.store.delete(lapsed);
    const fresh = await getPayloads(deps.pg as Pool, stillEligible);
    const changed = new Map(
      [...fresh].filter(
        ([id, payload]) => JSON.stringify(payload) !== JSON.stringify(payloads.get(id))
      )
    );
    await deps.store.setPayloads(changed);
    stats.embedded -= lapsed.length;
    stats.deleted += lapsed.length;
    stats.updated += changed.size;
    // Charged after: a lapsed image's delete is not held back by the write rate.
    await paceWrites?.(lapsed.length + changed.size);
    return ids;
  };
}
