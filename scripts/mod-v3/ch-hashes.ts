import type { ClickHouseClient } from '@clickhouse/client';

const HASH = /^[0-9a-f]{16}$/;
const PLACEHOLDER = '{hashes:Array(String)}';
export const HASH_BATCH = 1000;

/**
 * Runs `sql` once per batch of content hashes and returns every row. The client sends query_params
 * in the URL, and 1000 hashes there exceed the proxy's URL limit (414), so the hashes are validated
 * as 16 lowercase hex and inlined into the query text, which travels in the POST body.
 *
 * Read-only is checked, not set: a user whose profile is readonly=2 (the desk's read user) refuses any
 * change to `readonly` with error 164, so sending readonly=1 breaks the run. The session's own setting
 * must already be >= 1, or nothing is sent.
 */
export async function queryByHashes<T>(
  ch: Pick<ClickHouseClient, 'query'>,
  sql: string,
  hashes: string[],
  params: Record<string, unknown> = {}
): Promise<T[]> {
  if (!sql.includes(PLACEHOLDER)) throw new Error(`query has no ${PLACEHOLDER}`);
  for (const h of hashes) if (!HASH.test(h)) throw new Error('not a 16-hex content hash');
  const mode = await ch.query({
    query: `SELECT getSetting('readonly') AS readonly`,
    format: 'JSONEachRow',
  });
  const [session] = await mode.json<{ readonly: string | number }>();
  if (!(Number(session?.readonly) >= 1))
    throw new Error('ClickHouse session is not read-only: use a read-only user');
  const rows: T[] = [];
  for (let i = 0; i < hashes.length; i += HASH_BATCH) {
    const list = `[${hashes
      .slice(i, i + HASH_BATCH)
      .map((h) => `'${h}'`)
      .join(',')}]`;
    const result = await ch.query({
      query: sql.replaceAll(PLACEHOLDER, list),
      query_params: params,
      format: 'JSONEachRow',
      clickhouse_settings: { max_execution_time: 60 },
    });
    rows.push(...(await result.json<T>()));
  }
  return rows;
}
