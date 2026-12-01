import { readFileSync, writeFileSync } from 'node:fs';
import { createKyselyClients } from '@civitai/db/kysely';
import type { DB } from '@civitai/db-schema/kysely';
import {
  runVerdictBatch,
  undoVerdictBatchSql,
  type VerdictBatchMode,
} from '../src/lib/server/conversion/verdict-batch';

/**
 * One Knights verdict label batch, run by hand. No localhost guard: it runs against whatever `DATABASE_URL` points at.
 * - `pnpm run verdict-label-batch --limit 500`: dry run, rolled back.
 * - `... --limit 500 --apply --ids-out <file>`: write it; the file (created, never overwritten) gets the ids it stamped.
 * - `... --limit 500 --rerun-check <file>`: re-run those items, rolled back; fails if any gets a label again.
 * - `... --print-undo <file>`: print the SQL that takes those labels back. Connects to nothing.
 */
function readIds(file: string): number[] {
  const lines = readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l !== '');
  if (!lines.every((l) => /^[1-9]\d{0,9}$/.test(l))) throw new Error(`${file}: not item ids`);
  return lines.map(Number);
}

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
  const idsOut = value('--ids-out');
  if (apply && !idsOut)
    throw new Error('--apply needs --ids-out, for the re-run check and the undo');
  return {
    mode,
    limit: Number(value('--limit')),
    itemIds: rerunFile ? readIds(rerunFile) : undefined,
    idsOut,
    undoFile: value('--print-undo'),
  };
}

async function main() {
  const { mode, limit, itemIds, idsOut, undoFile } = parseArgs(process.argv.slice(2));
  if (undoFile) {
    console.log(undoVerdictBatchSql(readIds(undoFile)));
    return;
  }
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error('DATABASE_URL is not set.');
  const { db } = createKyselyClients<DB>({
    connectionString,
    sslNoVerify: true,
    singleClient: true,
    max: 1,
  });
  try {
    const run = await runVerdictBatch(db, {
      mode,
      limit,
      itemIds,
      // Written before the commit, and never over an existing file.
      onStamped: (ids) =>
        writeFileSync(idsOut as string, ids.map((id) => `${id}\n`).join(''), { flag: 'wx' }),
    });
    console.log(JSON.stringify(run));
  } finally {
    await db.destroy();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
