/**
 * One Knights verdict label batch, run by hand. No localhost guard: it runs against whatever `DATABASE_URL` points at.
 * - `pnpm run verdict-label-batch --limit 500`: dry run, rolled back.
 * - `... --limit 500 --apply --ids-out <file>`: write it; the file (created, never overwritten) lists each item it stamped
 *   and its outcome.
 * - `... --rerun-check <file>`: re-run exactly those items, rolled back; fails if any gets a label again.
 * - `... --print-undo <file>`: print the SQL that takes back the labels the apply wrote. Connects to nothing.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { createKyselyClients } from '@civitai/db/kysely';
import type { DB } from '@civitai/db-schema/kysely';
import {
  runVerdictBatch,
  undoVerdictBatchSql,
  type StampedItem,
  type VerdictBatchMode,
} from '../src/lib/server/conversion/verdict-batch';

const LINE = /^([1-9]\d{0,9})\t(written|excluded|noImage|labelled|gaveUp)$/;

function readBatchFile(file: string): StampedItem[] {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => {
      const m = LINE.exec(l);
      if (!m) throw new Error(`${file}: not a batch file line: ${l.slice(0, 40)}`);
      return { itemId: Number(m[1]), outcome: m[2] as StampedItem['outcome'] };
    });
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
      // Before the commit, so an apply whose file cannot be written is not kept.
      onStamped: (items) =>
        writeFileSync(idsOut as string, items.map((i) => `${i.itemId}\t${i.outcome}\n`).join(''), {
          flag: 'wx',
        }),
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
