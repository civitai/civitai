/**
 * One Knights verdict label batch, run by hand. No localhost guard: it runs against whatever `DATABASE_URL` points at.
 * - `pnpm run verdict-label-batch --limit 500`: dry run, rolled back.
 * - `... --limit 500 --apply --ids-out <file>`: write it; the file (created, never overwritten) lists each item it stamped,
 *   its outcome, its label's ref and the id of the label it wrote. It holds production ids: keep it outside the repo.
 * - `... --rerun-check <file>`: re-run exactly those items, rolled back; fails if any gets a label again.
 * - `... --print-undo <file>`: print the SQL that deletes the labels the apply wrote, by their label ids. Connects to nothing.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { parse } from 'pg-connection-string';
import { createKyselyClients } from '@civitai/db/kysely';
import type { DB } from '@civitai/db-schema/kysely';
import {
  formatBatchFile,
  parseBatchFile,
  runVerdictBatch,
  type VerdictBatchMode,
} from '../src/lib/server/conversion/verdict-batch';
import { undoVerdictBatchSql } from '../src/lib/server/conversion/verdict-batch-undo';

const readBatchFile = (file: string) => parseBatchFile(readFileSync(file, 'utf8'));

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
  const limit = value('--limit');
  return {
    mode,
    limit: limit === undefined ? undefined : Number(limit),
    itemIds: rerunFile ? readBatchFile(rerunFile).map((i) => i.itemId) : undefined,
    idsOut,
    undoFile: value('--print-undo'),
  };
}

async function main() {
  const { mode, limit, itemIds, idsOut, undoFile } = parseArgs(process.argv.slice(2));
  if (undoFile) {
    console.log(undoVerdictBatchSql(readBatchFile(undoFile)));
    return;
  }
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error('DATABASE_URL is not set.');
  // Read from the shell, not a .env: say where it goes before it goes there.
  console.error(`${mode} against ${parse(connectionString).host ?? '(no host)'}`);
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
      // Before the commit: an apply whose file cannot be written is not kept.
      onStamped: (items) => writeFileSync(idsOut as string, formatBatchFile(items), { flag: 'wx' }),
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
