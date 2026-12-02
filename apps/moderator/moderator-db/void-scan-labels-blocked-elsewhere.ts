/**
 * Void the open Scan Labels items whose image was blocked outside the queue, or deleted.
 *
 * Run from `apps/moderator`: the void imports `$lib`, which does not resolve from the repo root.
 *
 *   pnpm exec tsx --env-file=.env moderator-db/void-scan-labels-blocked-elsewhere.ts --readback
 *   pnpm exec tsx --env-file=.env moderator-db/void-scan-labels-blocked-elsewhere.ts
 *   pnpm exec tsx --env-file=.env moderator-db/void-scan-labels-blocked-elsewhere.ts --apply --expect=<n>
 *
 * `--readback` only counts, on `DATABASE_REPLICA_URL`: run it before and after the apply.
 * Without `--apply` the void runs on `DATABASE_URL` inside a transaction that is rolled back, so the
 * numbers it prints are the ones an apply would produce. `--apply` commits only when `--expect` equals
 * the in-scope count it finds, from a clean checkout, and when every check in `voidChecks` passes.
 * The run is one REPEATABLE READ transaction, so queue traffic during it cannot move the counts; a
 * moderator writing to an item it is voiding fails it with a serialization error (40001), nothing
 * written: re-run the dry run, then the apply. `ms` in the report is how long each pass held it.
 *
 * An item with a block majority the sweep has not acted on is left for the sweep (`pendingBlock`).
 * An item a moderator holds is left until the lease ends (`held` in the counts). Re-run the dry run
 * and the apply once `LEASE_MS` has passed and the block sweep has run. The work is done only when
 * inScope, held and pendingBlock are all 0 (`done` in the report).
 * The void is not undone if an image is later restored: that item leaves labelling for good.
 * The report is JSON on stdout.
 */
import { execSync } from 'node:child_process';
import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
// Type-only: tsx does not transpile `node_modules`; see migrate-legacy-strikes.ts.
import type { DB } from '@civitai/db-schema/kysely';
import {
  readVoidCounts,
  runBlockedElsewhereVoid,
  VoidAborted,
  type VoidReadback,
} from '../src/lib/server/scan-label-void';

const args = process.argv.slice(2);
const readback = args.includes('--readback');
const apply = args.includes('--apply');
const expectArg = args.find((a) => a.startsWith('--expect='))?.slice('--expect='.length);
const expected = expectArg === undefined ? undefined : Number(expectArg);

function connect(name: string): Kysely<DB> {
  const raw = process.env[name];
  if (!raw) throw new Error(`${name} is not configured`);
  // Set on the URL: node-postgres maps `sslmode=require` to full verification. See
  // remove-duplicate-legacy-strikes.ts.
  const url = new URL(raw);
  url.searchParams.set('sslmode', 'no-verify');
  return new Kysely<DB>({
    dialect: new PostgresDialect({
      pool: new pg.Pool({ connectionString: url.toString(), max: 1 }),
    }),
  });
}

/** Done only when nothing is left in scope, held on a card, or waiting for the block sweep. */
const isDone = (c: VoidReadback) => c.inScope === 0 && c.held === 0 && c.pendingBlock === 0;
const doneLine = (c: VoidReadback) =>
  isDone(c)
    ? 'DONE: inScope, held and pendingBlock are all 0'
    : `NOT DONE: inScope ${c.inScope}, held ${c.held}, pendingBlock ${c.pendingBlock}; re-run once the lease has passed and the block sweep has run`;

function head() {
  const sha = execSync('git rev-parse HEAD', { encoding: 'utf8' }).trim();
  const dirty = execSync('git status --porcelain --untracked-files=no', {
    encoding: 'utf8',
  }).trim();
  return { sha, dirty: dirty.length > 0 };
}

async function main() {
  const { sha, dirty } = head();
  console.error(`[void-blocked-elsewhere] HEAD ${sha}${dirty ? ' (tracked files differ)' : ''}`);

  if (readback) {
    const db = connect('DATABASE_REPLICA_URL');
    try {
      const counts = await readVoidCounts(db);
      const done = isDone(counts);
      console.log(
        JSON.stringify({ mode: 'readback', sha, at: new Date().toISOString(), counts, done })
      );
      console.error(`[void-blocked-elsewhere] ${doneLine(counts)}`);
    } finally {
      await db.destroy();
    }
    return;
  }

  if (apply) {
    if (expected === undefined || !Number.isInteger(expected) || expected < 0)
      throw new Error('--apply needs --expect=<the in-scope count from the dry run>');
    if (dirty) throw new Error('refusing --apply: tracked files differ from HEAD');
  }

  const db = connect('DATABASE_URL');
  const stamp = () => ({ sha, at: new Date().toISOString() });
  try {
    const run = await runBlockedElsewhereVoid(db, { apply, expected }).catch((e: Error) => {
      if (e instanceof VoidAborted && e.report)
        console.log(JSON.stringify({ ...stamp(), ...e.report, done: isDone(e.report.after) }));
      throw e;
    });
    console.log(JSON.stringify({ ...stamp(), ...run, done: isDone(run.after) }));
    console.error(`[void-blocked-elsewhere] ${apply ? 'COMMITTED' : 'DRY RUN, rolled back'}`);
    console.error(
      `[void-blocked-elsewhere] ${apply ? '' : 'after an apply, '}${doneLine(run.after)}`
    );
  } finally {
    await db.destroy();
  }
}

main().catch((e: Error & { code?: string }) => {
  const code = e.code
    ? ` (${e.code}${e.code === '40001' ? ': an item changed mid-run, nothing written' : ''})`
    : '';
  console.error(`[void-blocked-elsewhere] ${e.message}${code}`);
  process.exit(1);
});
