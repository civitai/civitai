import type { Pool } from 'pg';
import { assertVectorSyncConfig, domainEmbedEnabled } from '@/config';
import { logger } from '@/utils/logger';
import { vectorPgPool } from '../pg';
import { Embedder } from '../embedder';
import type { VectorStore } from '../qdrant';
import { andWhere } from './refresh';
import {
  emptyStats,
  syncIds,
  type RejectedMemo,
  type Domain,
  type DomainPayload,
  type DomainStore,
  type SyncStats,
} from './sync';

export type BackfillOptions = {
  from: number;
  to: number;
  page: number;
  limit?: number;
  /** Qdrant writes per second (embedded, updated, deleted), averaged over the run. */
  maxRate?: number;
  dryRun?: boolean;
};

/** Walks the domain's ids below `to` down to `from`, a page at a time. */
export async function backfillDomain<P extends DomainPayload>(
  domain: Pick<Domain<P>, 'name' | 'table' | 'getDocs' | 'embedInput' | 'where'>,
  opts: BackfillOptions,
  deps: {
    pg: Pick<Pool, 'query'>;
    store: DomainStore<P> & Pick<VectorStore<P>, 'idsInRange'>;
    embedder: Pick<Embedder, 'embed'> | null;
    rejected?: RejectedMemo;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
  }
): Promise<{ stats: SyncStats; next: number; complete: boolean }> {
  const stats = emptyStats();
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const started = now();
  let cursor = opts.to;
  while (cursor > opts.from) {
    if (opts.maxRate && !opts.dryRun) {
      const writes = stats.embedded + stats.updated + stats.deleted;
      const wait = started + (writes / opts.maxRate) * 1000 - now();
      if (wait > 0) await sleep(wait);
    }
    const { rows } = await deps.pg.query<{ id: number }>(
      `SELECT id FROM "${domain.table}" WHERE id >= $1 AND id < $2${andWhere(
        domain
      )} ORDER BY id DESC LIMIT $3`,
      [opts.from, cursor, opts.page]
    );
    // A short page is the last one: it covers the rest of the range.
    const lo = rows.length < opts.page ? opts.from : rows[rows.length - 1].id;
    const ids = rows.map((r) => r.id);
    // A hard-deleted row has no row left; only the collection still holds its id.
    const known = new Set(ids);
    ids.push(...(await deps.store.idsInRange(lo, cursor)).filter((id) => !known.has(id)));
    const page = await syncIds(domain.getDocs, ids, {
      ...deps,
      embedInput: domain.embedInput,
      dryRun: opts.dryRun,
    });
    for (const key of Object.keys(stats) as Array<keyof SyncStats>) stats[key] += page[key];
    cursor = lo;
    logger.info({ next: cursor, page, total: stats }, `${domain.name}-backfill: page done`);
    if (opts.limit !== undefined && stats.eligible - stats.failed >= opts.limit)
      return { stats, next: cursor, complete: false };
  }
  return { stats, next: opts.from, complete: true };
}

/** The store's methods as plain functions, so they survive a spread. */
function bind<P extends DomainPayload>(store: VectorStore<P>) {
  return {
    payloadFields: store.payloadFields.bind(store),
    idsInRange: store.idsInRange.bind(store),
    delete: store.delete.bind(store),
    setPayloads: store.setPayloads.bind(store),
    upsert: store.upsert.bind(store),
    assertModel: store.assertModel.bind(store),
  };
}

const VALUE_FLAGS = ['to', 'from', 'page', 'limit', 'max-rate', 'domain'];
const SWITCHES = ['dry-run', 'confirm', 'no-embed', 'stamp-catalog'];

export function parseBackfillArgs(args: string[]) {
  // A mistyped flag would otherwise be ignored, and a write run would go ahead without it.
  for (let i = 0; i < args.length; i++) {
    // `pnpm run <script> -- --to 10` passes the separator through.
    if (args[i] === '--') continue;
    const name = args[i].startsWith('--') ? args[i].slice(2) : undefined;
    if (name !== undefined && VALUE_FLAGS.includes(name)) {
      if (args[i + 1]?.startsWith('--')) throw new Error(`--${name} needs a value`);
      i++;
    } else if (name === undefined || !SWITCHES.includes(name))
      throw new Error(`Unknown argument: ${args[i]}`);
  }
  const flag = (name: string) => {
    const i = args.indexOf(`--${name}`);
    if (i === -1) return undefined;
    if (args[i + 1] === undefined) throw new Error(`--${name} needs a value`);
    return args[i + 1];
  };
  const int = (name: string, fallback?: number) => {
    const raw = flag(name);
    const value = raw === undefined ? fallback : Number(raw);
    if (value !== undefined && (!Number.isInteger(value) || value < 0))
      throw new Error(`--${name} must be a non-negative integer`);
    return value;
  };
  const to = int('to');
  const from = int('from', 0)!;
  const page = int('page', 500)!;
  const limit = int('limit');
  const maxRate = int('max-rate');
  if (to === undefined || to <= from || page < 1 || page > 5000 || limit === 0 || maxRate === 0)
    throw new Error(
      '--to <id> is required, above --from; --page is 1 to 5000; --limit and --max-rate are at least 1'
    );
  // A run that embeds nothing must not record the collection as a complete catalog.
  if (args.includes('--no-embed') && args.includes('--stamp-catalog'))
    throw new Error('--stamp-catalog cannot be combined with --no-embed');
  return {
    from,
    to,
    page,
    limit,
    maxRate,
    domain: flag('domain'),
    dryRun: args.includes('--dry-run'),
    confirm: args.includes('--confirm'),
    noEmbed: args.includes('--no-embed'),
    stampCatalog: args.includes('--stamp-catalog'),
  };
}

/**
 * None on a dry run or with --no-embed: a --no-embed write still deletes ineligible points and
 * rewrites payloads, and only counts what it would embed (embedOff).
 */
export function backfillEmbedder<E>(
  domain: { name: string; embedByDefault?: boolean },
  args: Pick<ReturnType<typeof parseBackfillArgs>, 'dryRun' | 'noEmbed'>,
  make: () => E
): E | null {
  if (args.dryRun || args.noEmbed) return null;
  if (!domainEmbedEnabled(domain.name, domain.embedByDefault))
    throw new Error(
      `VECTOR_SYNC_EMBED_ENABLED or VECTOR_${domain.name.toUpperCase()}_EMBED_ENABLED is off; ` +
        'embedding is a paid call (or pass --no-embed)'
    );
  return make();
}

/**
 * The backfill command for one domain: --to <id> [--from <id>] [--limit N] [--page 500]
 * [--max-rate <writes/s>] [--dry-run] [--confirm] [--no-embed] [--stamp-catalog]. Each page logs
 * `next`, the --to that resumes after it. --limit N counts eligible rows, not ids walked: it stops
 * after the first page by which N eligible rows were synced, for a first slice. --no-embed only
 * cleans an existing collection. --stamp-catalog records catalogBuiltAt and catalogPointsAtBuild
 * on the collection when the walk reaches --from.
 */
export async function runBackfill<P extends DomainPayload>(
  domain: Domain<P>,
  args: ReturnType<typeof parseBackfillArgs>
) {
  assertVectorSyncConfig();
  const log = `${domain.name}-backfill`;
  if (!args.dryRun && !args.confirm) throw new Error('Writing needs --confirm (or pass --dry-run)');
  const embedder = backfillEmbedder(domain, args, () => Embedder.fromConfig('low'));
  logger.info(
    { dryRun: args.dryRun, noEmbed: args.noEmbed, from: args.from, to: args.to },
    `${log}: start`
  );

  const pg = vectorPgPool(log, { batch: true });
  const store = domain.store();
  const rejected = args.dryRun ? undefined : await domain.rejected?.();
  try {
    // Bootstrapping would create the collection, and a run that embeds nothing would leave it empty.
    if (args.noEmbed && !args.dryRun && !(await store.exists()))
      throw new Error('--no-embed cleans an existing collection, and this one does not exist');
    if (!args.dryRun) await store.bootstrap({ alias: domain.alias() });
    // A dry run creates nothing, so before the first real run there is no collection to read.
    const exists = await store.exists();
    const empty = { payloadFields: async () => new Map(), idsInRange: async () => [] };
    const result = await backfillDomain(domain, args, {
      pg,
      store: exists ? store : { ...bind(store), ...empty },
      embedder,
      rejected,
    });
    logger.info(result, `${log}: done`);
    if (args.dryRun) {
      // One real document, to check its length against the embedder's limit before paying.
      const { rows } = await pg.query<{ id: number }>(
        `SELECT id FROM "${domain.table}" WHERE id < $1${andWhere(
          domain
        )} ORDER BY id DESC LIMIT 50`,
        [args.to]
      );
      const [sample] = (
        await domain.getDocs(
          pg,
          rows.map((r) => r.id)
        )
      ).entries();
      if (sample) {
        const [id, { search_text }] = sample;
        logger.info({ id, chars: search_text.length, search_text }, `${log}: sample`);
      }
    }
    if (args.stampCatalog && result.complete && !args.dryRun) {
      await store.setMetadata({
        catalogBuiltAt: new Date().toISOString(),
        catalogPointsAtBuild: await store.count(),
      });
    }
  } finally {
    await pg.end();
    await rejected?.close?.();
  }
}
