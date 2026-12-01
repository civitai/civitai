import { readFileSync, writeFileSync } from 'node:fs';
import { createKyselyClients } from '@civitai/db/kysely';
import type { DB } from '@civitai/db-schema/kysely';
import { runVerdictBatch, type VerdictBatchMode } from '../src/lib/server/conversion/verdict-batch';

/**
 * One Knights verdict label batch, run by hand against `DATABASE_URL` (no localhost guard: it is for the backfill's
 * first batch, run under the hub gate). Prints the counts as JSON.
 * - `pnpm run verdict-label-batch --limit 500 [--ids-out <file>]`: dry run, rolled back.
 * - `... --apply --ids-out <file>`: write it; the file gets the item ids it took, one per line.
 * - `... --rerun-check <file>`: run the same items again, rolled back; `written` must be 0.
 */
function parseArgs(argv: string[]) {
  const value = (flag: string) => {
    const i = argv.indexOf(flag);
    if (i === -1) return undefined;
    const v = argv[i + 1];
    if (!v || v.startsWith('--')) throw new Error(`${flag} needs a value`);
    return v;
  };
  const apply = argv.includes('--apply');
  const rerunFile = value('--rerun-check');
  if (apply && rerunFile) throw new Error('--apply and --rerun-check are exclusive');
  const mode: VerdictBatchMode = apply ? 'apply' : rerunFile ? 'rerun-check' : 'dry-run';
  const itemIds = rerunFile
    ? readFileSync(rerunFile, 'utf8')
        .split('\n')
        .filter((l) => l.trim())
        .map((l) => Number(l))
    : undefined;
  if (itemIds?.some((id) => !Number.isInteger(id))) throw new Error(`${rerunFile}: not item ids`);
  const idsOut = value('--ids-out');
  if (apply && !idsOut) throw new Error('--apply needs --ids-out, for the re-run check');
  return { mode, limit: Number(value('--limit')), itemIds, idsOut };
}

async function main() {
  const { mode, limit, itemIds, idsOut } = parseArgs(process.argv.slice(2));
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error('DATABASE_URL is not set.');
  const { db } = createKyselyClients<DB>({
    connectionString,
    sslNoVerify: true,
    singleClient: true,
    max: 1,
  });
  try {
    const { itemIds: taken, ...run } = await runVerdictBatch(db, { mode, limit, itemIds });
    if (idsOut) writeFileSync(idsOut, taken.map((id) => `${id}\n`).join(''));
    console.log(
      JSON.stringify({ ...run, taken: taken.length, first: taken[0], last: taken.at(-1) })
    );
  } finally {
    await db.destroy();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
