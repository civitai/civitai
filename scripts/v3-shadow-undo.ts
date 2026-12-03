// Undo one V3 shadow producer run on one surface: deletes every prediction it recorded under one sourceRef, from label_store (in
// batches of 5000, through label_store.delete_predictions) and from the V3 ClickHouse table, then reads both back
// until they hold none of its rows. Exits 1 if either still does after 10 minutes (a ClickHouse DELETE completes
// asynchronously).
//
// Usage (dry run: counts only, deletes nothing):
//   V3_UNDO_DATABASE_URL=postgres://...primary... \
//   CLICKHOUSE_HOST=... CLICKHOUSE_USERNAME=... CLICKHOUSE_PASSWORD=... \
//   pnpm exec tsx scripts/v3-shadow-undo.ts --source-ref '<head>@<sha>/<surface>'
// Add --confirm to delete.

import { setTimeout as sleep } from 'timers/promises';
import { createClient } from '@clickhouse/client';
import { Kysely, PostgresDialect, sql } from 'kysely';
import { Pool } from 'pg';
import type { DB } from '@civitai/db-schema/kysely';
import {
  V3_CLICKHOUSE_TABLE,
  V3_DELETE_BATCH,
  V3_SOURCE_REF_PATTERN,
} from '@civitai/db-queries/v3-shadow';

const READ_BACK_TIMEOUT_MS = 10 * 60 * 1000;
const POLL_MS = 10_000;

function arg(name: string) {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
}

async function main() {
  const sourceRef = arg('--source-ref');
  const confirm = process.argv.includes('--confirm');
  const databaseUrl = process.env.V3_UNDO_DATABASE_URL;
  if (!sourceRef || !V3_SOURCE_REF_PATTERN.test(sourceRef))
    throw new Error('--source-ref <head>@<sha>/<surface> is required');
  if (!databaseUrl) throw new Error('V3_UNDO_DATABASE_URL is required');

  const db = new Kysely<DB>({
    dialect: new PostgresDialect({ pool: new Pool({ connectionString: databaseUrl, max: 1 }) }),
  });
  const ch = createClient({
    url: process.env.CLICKHOUSE_HOST,
    username: process.env.CLICKHOUSE_USERNAME,
    password: process.env.CLICKHOUSE_PASSWORD,
  });

  // Run as the label_store owner: the migration leaves label_store.delete_predictions granted to no other role.
  const deleteBatch = async () => {
    const { rows } = await sql<{ n: number }>`
      SELECT label_store.delete_predictions(${sourceRef}, ${V3_DELETE_BATCH}::int) AS n
    `.execute(db);
    return rows[0].n;
  };

  const counts = async () => {
    const { rows } = await sql<{ n: number }>`
      SELECT count(*)::int AS n FROM label_store.prediction
      WHERE "sourceRef" = ${'pipeline:' + sourceRef} AND "question" LIKE 'v3.%'
    `.execute(db);
    const result = await ch.query({
      query: `SELECT count() AS n FROM ${V3_CLICKHOUSE_TABLE} FINAL WHERE sourceRef = {sourceRef:String}`,
      query_params: { sourceRef },
      format: 'JSONEachRow',
    });
    const [row] = await result.json<{ n: string }>();
    return { labelStore: rows[0].n, clickhouse: Number(row?.n ?? 0) };
  };

  try {
    console.log(`before: ${JSON.stringify(await counts())}`);
    if (!confirm) {
      console.log('dry run: add --confirm to delete');
      return;
    }

    let deleted = 0;
    for (let n = await deleteBatch(); n > 0; n = await deleteBatch()) deleted += n;
    console.log(`label_store: deleted ${deleted}`);
    await ch.command({
      query: `DELETE FROM ${V3_CLICKHOUSE_TABLE} WHERE sourceRef = {sourceRef:String}`,
      query_params: { sourceRef },
    });

    const deadline = Date.now() + READ_BACK_TIMEOUT_MS;
    for (;;) {
      const now = await counts();
      console.log(`read-back: ${JSON.stringify(now)}`);
      if (now.labelStore === 0 && now.clickhouse === 0) return;
      if (Date.now() > deadline) {
        process.exitCode = 1;
        console.error('read-back timed out with rows remaining');
        return;
      }
      await sleep(POLL_MS);
    }
  } finally {
    await db.destroy();
    await ch.close();
  }
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
