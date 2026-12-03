import type { ClickHouseClient } from '@clickhouse/client';

const HASH = /^[0-9a-f]{16}$/;
const PLACEHOLDER = '{hashes:Array(String)}';
export const HASH_BATCH = 1000;

/**
 * Runs `sql` once per batch of content hashes and returns every row. The client sends query_params
 * in the URL, and 1000 hashes there exceed the proxy's URL limit (414), so the hashes are validated
 * as 16 lowercase hex and inlined into the query text, which travels in the POST body.
 */
export async function queryByHashes<T>(
  ch: Pick<ClickHouseClient, 'query'>,
  sql: string,
  hashes: string[],
  params: Record<string, unknown> = {}
): Promise<T[]> {
  if (!sql.includes(PLACEHOLDER)) throw new Error(`query has no ${PLACEHOLDER}`);
  for (const h of hashes) if (!HASH.test(h)) throw new Error('not a 16-hex content hash');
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
      clickhouse_settings: { max_execution_time: 60, readonly: '1' },
    });
    rows.push(...(await result.json<T>()));
  }
  return rows;
}
