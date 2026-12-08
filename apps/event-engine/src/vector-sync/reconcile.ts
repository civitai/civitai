/**
 * Reconciler: per id bucket, compares the eligible ids in Postgres with the point ids in Qdrant
 * and re-syncs the difference (missing ids embed, extra ids are re-read and deleted if still
 * ineligible). Checks presence only, not payload freshness.
 *
 *   node dist/vector-sync/reconcile.js --from <id> --to <id> [--bucket 100000] [--dry-run] [--confirm]
 */
import type { Pool } from 'pg';
import { assertVectorSyncConfig } from '@/config';
import { vectorPgPool } from './pg';
import { logger } from '@/utils/logger';
import { eligibleSql, failedRule } from './eligibility';
import { getImageRows } from './source';
import { Embedder } from './embedder';
import { VectorStore } from './qdrant';
import { addStats, embedBlockedReason, emptyStats, syncImageIds, type SyncDeps } from './sync';

export type BucketDiff = {
  lo: number;
  hi: number;
  postgres: number;
  qdrant: number;
  missing: number[];
  extra: number[];
};

export async function eligibleIdsInRange(
  pg: Pick<Pool, 'query'>,
  lo: number,
  hi: number
): Promise<number[]> {
  const { rows } = await pg.query<{ id: number }>(
    `SELECT i.id FROM "Image" i WHERE i.id >= $1 AND i.id < $2 AND ${eligibleSql('i')}`,
    [lo, hi]
  );
  return rows.map((r) => r.id);
}

/** Extra rows a dry run reads per bucket to explain them; the rest are counted as `unread`. */
export const EXTRA_READ_CAP = 5000;
const EXTRA_SAMPLES = 3;

/**
 * Why each extra id is not eligible: the first rule its row fails, `no-row` when the row is gone,
 * `passes-rules` when it is eligible again by the time it is read. Ids and rule names only.
 */
export async function explainExtra(pg: Pick<Pool, 'query'>, extra: number[]) {
  const read = extra.slice(0, EXTRA_READ_CAP);
  const rows = await getImageRows(pg as Pool, read);
  const reasons = new Map(rows.map((row) => [row.id, failedRule(row) ?? 'passes-rules']));
  const byRule: Record<string, number> = {};
  for (const id of read) {
    const reason = reasons.get(id) ?? 'no-row';
    byRule[reason] = (byRule[reason] ?? 0) + 1;
  }
  if (extra.length > read.length) byRule.unread = extra.length - read.length;
  const sample = read.slice(0, EXTRA_SAMPLES).map((id) => [id, reasons.get(id) ?? 'no-row']);
  return { byRule, sample };
}

export function diffIds(postgres: number[], qdrant: number[]) {
  const inQdrant = new Set(qdrant);
  const inPostgres = new Set(postgres);
  return {
    missing: postgres.filter((id) => !inQdrant.has(id)),
    extra: qdrant.filter((id) => !inPostgres.has(id)),
  };
}

export async function reconcile(
  { from, to, bucket }: { from: number; to: number; bucket: number },
  deps: SyncDeps & { store: SyncDeps['store'] & Pick<VectorStore, 'idsInRange'> }
) {
  const total = {
    ...emptyStats(),
    buckets: 0,
    drifted: 0,
    missing: 0,
    extra: 0,
    extraByRule: {} as Record<string, number>,
  };
  // Newest first, like the backfill: recent drift matters most.
  for (let hi = to; hi > from; hi -= bucket) {
    const lo = Math.max(from, hi - bucket);
    const started = Date.now();
    const [pgIds, qdrantIds] = await Promise.all([
      eligibleIdsInRange(deps.pg, lo, hi),
      deps.store.idsInRange(lo, hi),
    ]);
    const { missing, extra } = diffIds(pgIds, qdrantIds);
    total.buckets++;
    total.missing += missing.length;
    total.extra += extra.length;
    if (missing.length || extra.length) {
      total.drifted++;
      if (!deps.dryRun) addStats(total, await syncImageIds([...missing, ...extra], deps));
    }
    // A dry run explains its extra ids; a write run re-reads them in syncImageIds instead.
    const why = deps.dryRun && extra.length ? await explainExtra(deps.pg, extra) : undefined;
    for (const [reason, n] of Object.entries(why?.byRule ?? {}))
      total.extraByRule[reason] = (total.extraByRule[reason] ?? 0) + n;
    logger.info(
      {
        lo,
        hi,
        postgres: pgIds.length,
        qdrant: qdrantIds.length,
        missing: missing.length,
        extra: extra.length,
        ...(why && { extraByRule: why.byRule, extraSample: why.sample }),
        ms: Date.now() - started,
      },
      'vector-reconcile: bucket'
    );
  }
  logger.info(total, 'vector-reconcile: done');
  return total;
}

async function reconcileEmbedder(store: VectorStore) {
  // A new collection's model is recorded by the backfill canary, not here (see the doc).
  const blocked =
    (await embedBlockedReason()) ??
    ((await store.isStamped()) ? null : 'the collection has no recorded model yet');
  if (!blocked) return Embedder.fromConfig('low');
  logger.warn({ reason: blocked }, 'vector-reconcile: not embedding; missing ids are only counted');
  return null;
}

async function main() {
  assertVectorSyncConfig();
  const args = process.argv.slice(2);
  const flag = (name: string) => {
    const i = args.indexOf(`--${name}`);
    return i === -1 ? undefined : args[i + 1];
  };
  const from = Number(flag('from') ?? 0);
  const to = Number(flag('to'));
  const bucket = Number(flag('bucket') ?? 100_000);
  if (![from, to, bucket].every(Number.isInteger) || bucket <= 0 || to <= from) {
    throw new Error('--to <id> is required; --from and --bucket must be integers with from < to');
  }
  const dryRun = args.includes('--dry-run');
  if (!dryRun && !args.includes('--confirm'))
    throw new Error('Writing needs --confirm (or pass --dry-run)');

  const pg = vectorPgPool('vector-reconcile', { batch: true });
  const store = VectorStore.fromConfig();
  try {
    await reconcile(
      { from, to, bucket },
      {
        pg,
        store,
        // With embedding off, drift is still deleted and the missing ids are counted.
        embedder: dryRun ? null : await reconcileEmbedder(store),
        dryRun,
      }
    );
  } finally {
    await pg.end();
  }
}

if (require.main === module) {
  main().catch((err) => {
    logger.error({ err }, 'vector-reconcile: failed');
    process.exit(1);
  });
}
