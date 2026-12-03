import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createClient, type ClickHouseClient } from '@clickhouse/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { imageAuditContentHash, SCANNER_HITS_SQL } from '@civitai/shared/media-signals';
import { HASH_BATCH, queryByHashes } from '../ch-hashes';

// nginx's default large_client_header_buffers (8k) caps the request line; the prod run hit 414 there.
const URL_LIMIT = 8192;

let server: Server;
let ch: ClickHouseClient;
const longestUrl = { n: 0 };
let refused = 0;

beforeAll(async () => {
  // Node's own 16 KB header cap would answer 431 first; lift it so the 8 KB rule is the one tested.
  server = createServer({ maxHeaderSize: 1 << 20 }, (req, res) => {
    longestUrl.n = Math.max(longestUrl.n, req.url!.length);
    if (req.url!.length > URL_LIMIT) {
      refused++;
      res.writeHead(414).end('414 Request-URI Too Large');
      return;
    }
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      // One row per hash the query names, wherever it travelled.
      const params = new URL(req.url!, 'http://x').searchParams.get('param_hashes') ?? '';
      const hashes = new Set((body + params).match(/\b[0-9a-f]{16}\b/g) ?? []);
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.end(
        [...hashes].map((h) => JSON.stringify({ contentHash: h, csamHit: 0 }) + '\n').join('')
      );
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  ch = createClient({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
});

afterAll(async () => {
  await ch.close();
  server.close();
});

const hashes = (n: number) => Array.from({ length: n }, (_, i) => imageAuditContentHash(i + 1));

describe('queryByHashes', () => {
  it('reads 2.5 batches of hashes without a URL over the proxy limit', async () => {
    const [before, want] = [refused, hashes(HASH_BATCH * 2 + HASH_BATCH / 2)];
    const rows = await queryByHashes<{ contentHash: string }>(ch, SCANNER_HITS_SQL, want);
    expect(rows.map((r) => r.contentHash).sort()).toEqual([...want].sort());
    expect(longestUrl.n).toBeLessThan(URL_LIMIT);
    expect(refused).toBe(before);
  });

  it('the old shape, a full batch in query_params, is refused by the same fake (control)', async () => {
    const before = refused;
    await expect(
      ch.query({
        query: SCANNER_HITS_SQL,
        query_params: { hashes: hashes(HASH_BATCH) },
        format: 'JSONEachRow',
      })
    ).rejects.toThrow();
    expect(refused).toBe(before + 1);
  });

  it('refuses a value that is not a 16-hex hash before sending anything', async () => {
    await expect(queryByHashes(ch, SCANNER_HITS_SQL, ["0123456789abcdef'); DROP"])).rejects.toThrow(
      /16-hex/
    );
  });
});
