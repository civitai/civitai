/**
 * Void open Scan Labels items, by scope. Run from `apps/moderator`: the void imports `$lib`, which
 * does not resolve from the repo root.
 *
 *   --scope=blocked-elsewhere   items whose image was blocked outside the queue, or deleted
 *   --scope=pre-cutoff --cutoff=<ISO time with Z>
 *                               flagged-lane items first flagged before the cutoff, less those it keeps
 *
 *   pnpm exec tsx --env-file=.env moderator-db/void-scan-labels.ts --scope=<s> [--cutoff=…] --readback
 *   pnpm exec tsx --env-file=.env moderator-db/void-scan-labels.ts --scope=<s> [--cutoff=…]
 *   pnpm exec tsx --env-file=.env moderator-db/void-scan-labels.ts --scope=<s> [--cutoff=…] --apply --expect=<n>
 *   pnpm exec tsx --env-file=.env moderator-db/void-scan-labels.ts --scope=pre-cutoff --cutoff=… --reopen-from=<file>
 *
 * `--readback` only counts, on `DATABASE_REPLICA_URL`: run it before and after the apply.
 * Without `--apply` the void runs on `DATABASE_URL` inside a transaction that is rolled back, so the
 * numbers it prints are the ones an apply would produce. `--apply` commits only when `--expect` equals
 * the in-scope count it finds, from a clean checkout, and when every check in `voidChecks` passes.
 * The run is one REPEATABLE READ transaction, so queue traffic during it cannot move the counts; a
 * moderator writing to an item it is voiding fails it with a serialization error (40001), nothing
 * written: re-run the dry run, then the apply. `ms` in the report is how long each pass held it.
 *
 * Every scope leaves an item with a block majority the sweep has not acted on (`pendingBlock`) and
 * an item a moderator holds (`held`). Re-run the dry run and the apply once `LEASE_MS` has passed and
 * the block sweep has run. The work is done only when inScope, held and pendingBlock are all 0
 * (`done` in the report). The `kept*` counts are what the scope leaves open, each non-exclusive.
 *
 * blocked-elsewhere: the void is not undone if an image is later restored; that item leaves
 * labelling for good.
 * pre-cutoff: single-use, for the 2026-12-01T19:54Z cutoff. Its minor leg's vote reasons are its own
 * copy of the Knights gate's list; run it with another cutoff only once both read one shared list.
 * `inScopeDetail` counts what it would take that has votes, and that a scan flag reports as a minor,
 * per flag source; `voteReasons` splits every vote reason on the candidates into minorKept, keptOther
 * and voided. A new flag on an item it took reopens the item, sorted as new
 * (`recordScanLabelFlag` in the main app); the item's votes stay and count toward its decision, and
 * whoever voted before cannot vote again. The web release carrying that reopen must be live before
 * an apply. Its cutoff may not be in the future.
 * After a pre-cutoff apply commits, `reopenAfterVoid` puts back, outside the run's snapshot, what the
 * run voided but could not see: a card served mid-run (`reopenedServed`) and an item whose image met a
 * keep mid-run (`reopenedKept`, by keep). Status and reason only; `firstFlaggedAt` stays. A later run
 * leaves a reopened served card while its claim is live and takes it once the claim is released or
 * expired, unless a keep holds by then. If that pass fails, the void stays committed, the script exits
 * 1 and writes the ids it did not finish to a file: re-run just that step with `--reopen-from=<file>`.
 * A run, the dry run too, locks every row it voids until it ends: a vote or a new flag on one of them
 * waits for it. Run it when the queue is quiet.
 * The report is JSON on stdout.
 */
import { execSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
// Type-only: tsx does not transpile `node_modules`; see migrate-legacy-strikes.ts.
import type { DB } from '@civitai/db-schema/kysely';
import {
  BLOCKED_ELSEWHERE_SCOPE,
  preCutoffScope,
  readInScopeDetail,
  readScopeCounts,
  readVoteReasons,
  ReopenFailed,
  reopenAfterVoid,
  runScopeVoid,
  VoidAborted,
  type VoidReadback,
  type VoidScope,
} from '../src/lib/server/scan-label-void';

const args = process.argv.slice(2);
const arg = (name: string) =>
  args.find((a) => a.startsWith(`--${name}=`))?.slice(`--${name}=`.length);
const readback = args.includes('--readback');
const apply = args.includes('--apply');
const expectArg = arg('expect');
const expected = expectArg === undefined ? undefined : Number(expectArg);
const reopenFrom = arg('reopen-from');
const reopenAsked = args.some((a) => a === '--reopen-from' || a.startsWith('--reopen-from='));
const scopeName = arg('scope');
const LOG = `[void-scan-labels:${scopeName}]`;

function scopeOf(): VoidScope<string> {
  if (scopeName === 'blocked-elsewhere') return BLOCKED_ELSEWHERE_SCOPE;
  if (scopeName === 'pre-cutoff') {
    const cutoff = arg('cutoff');
    // A full UTC time, so a run reads the same instant wherever it is started.
    if (!cutoff || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?Z$/.test(cutoff))
      throw new Error('--scope=pre-cutoff needs --cutoff=<ISO time ending in Z>');
    return preCutoffScope(new Date(cutoff));
  }
  throw new Error('--scope must be blocked-elsewhere or pre-cutoff');
}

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
  const scope = scopeOf();
  const cutoff = scopeName === 'pre-cutoff' ? arg('cutoff') : undefined;
  const { sha, dirty } = head();
  console.error(`${LOG} HEAD ${sha}${dirty ? ' (tracked files differ)' : ''}`);
  const detail = async (db: Kysely<DB>) =>
    scopeName === 'pre-cutoff'
      ? { ...(await readInScopeDetail(db, scope)), voteReasons: await readVoteReasons(db, scope) }
      : undefined;

  if (reopenAsked) {
    if (!reopenFrom) throw new Error('--reopen-from needs =<the file the failed run wrote>');
    if (scopeName !== 'pre-cutoff') throw new Error('--reopen-from is for --scope=pre-cutoff');
    if (apply || readback || expectArg !== undefined)
      throw new Error('--reopen-from runs alone: no --apply, --expect or --readback');
  }

  if (readback) {
    const db = connect('DATABASE_REPLICA_URL');
    try {
      const counts = await readScopeCounts(db, scope);
      const inScopeDetail = await detail(db);
      const done = isDone(counts);
      const at = new Date().toISOString();
      console.log(
        JSON.stringify({
          mode: 'readback',
          scope: scopeName,
          cutoff,
          sha,
          at,
          counts,
          inScopeDetail,
          done,
        })
      );
      console.error(`${LOG} ${doneLine(counts)}`);
    } finally {
      await db.destroy();
    }
    return;
  }

  if (reopenFrom) {
    const { runStart, ids } = JSON.parse(readFileSync(reopenFrom, 'utf8')) as {
      runStart: unknown;
      ids: unknown;
    };
    if (
      typeof runStart !== 'string' ||
      Number.isNaN(Date.parse(runStart)) ||
      !runStart.endsWith('Z')
    )
      throw new Error(`${reopenFrom}: runStart must be the ISO time (Z) the failed run wrote`);
    // A run starts after its cutoff and before now; an earlier runStart would count stale claims as served.
    if (Date.parse(runStart) < Date.parse(cutoff!) || Date.parse(runStart) > Date.now())
      throw new Error(`${reopenFrom}: runStart must lie between --cutoff and now`);
    if (
      !Array.isArray(ids) ||
      ids.length === 0 ||
      !ids.every((id) => Number.isInteger(id) && id > 0)
    )
      throw new Error(`${reopenFrom}: ids must be a non-empty list of positive integers`);
    const db = connect('DATABASE_URL');
    try {
      const reopened = await reopenAfterVoid(db, scope, ids, runStart);
      console.log(
        JSON.stringify({ mode: 'reopen', scope: scopeName, cutoff, sha, runStart, reopened })
      );
      console.error(`${LOG} reopen pass done over ${ids.length} ids`);
    } finally {
      await db.destroy();
    }
    return;
  }

  if (apply) {
    if (expectArg === '' || expected === undefined || !Number.isInteger(expected) || expected < 0)
      throw new Error('--apply needs --expect=<the in-scope count from the dry run>');
    if (dirty) throw new Error('refusing --apply: tracked files differ from HEAD');
  }

  const db = connect('DATABASE_URL');
  const stamp = () => ({ scope: scopeName, cutoff, sha, at: new Date().toISOString() });
  try {
    // Before the void, outside its transaction: a count to read, not a check.
    const inScopeDetail = await detail(db);
    const run = await runScopeVoid(db, scope, { apply, expected }).catch((e: Error) => {
      if (e instanceof VoidAborted && e.report)
        console.log(
          JSON.stringify({ ...stamp(), ...e.report, inScopeDetail, done: isDone(e.report.after) })
        );
      if (e instanceof ReopenFailed) {
        // Printed before the file is written, so a failed write still leaves them on screen.
        if (e.report) console.log(JSON.stringify({ ...stamp(), ...e.report, inScopeDetail }));
        console.error(`${LOG} COMMITTED, but the reopen pass did not finish ${e.ids.length} ids:`);
        console.error(`${LOG} runStart ${e.runStart} ids ${e.ids.join(',')}`);
        const file = `void-scan-labels-reopen-${Date.now()}.json`;
        writeFileSync(file, JSON.stringify({ runStart: e.runStart, ids: e.ids }));
        console.error(`${LOG} re-run just that step with --reopen-from=${file}`);
      }
      throw e;
    });
    console.log(JSON.stringify({ ...stamp(), ...run, inScopeDetail, done: isDone(run.after) }));
    console.error(`${LOG} ${apply ? 'COMMITTED' : 'DRY RUN, rolled back'}`);
    console.error(`${LOG} ${apply ? '' : 'after an apply, '}${doneLine(run.after)}`);
  } finally {
    await db.destroy();
  }
}

main().catch((e: Error & { code?: string }) => {
  const code = e.code
    ? ` (${e.code}${e.code === '40001' ? ': an item changed mid-run, nothing written' : ''})`
    : '';
  console.error(`${LOG} ${e.message}${code}`);
  process.exit(1);
});
