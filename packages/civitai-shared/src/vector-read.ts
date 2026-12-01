/**
 * Retrieve-only Qdrant reader: stored vectors by point id, nothing else (no search, no payload, no
 * writes). Any failure throws `VectorReadError`, so a caller skips its run rather than acting on a
 * partial read. Ids with no point are simply absent from the result.
 */
export type VectorReadOptions = {
  url: string;
  apiKey?: string;
  /** A collection or alias name. */
  collection: string;
  /** Per request. */
  timeoutMs: number;
  batchSize?: number;
  /** Requests in flight at once. */
  concurrency?: number;
  /** Refuse more ids than this: a caller bug, not something to page through. */
  maxIds: number;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
};

export class VectorReadError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'VectorReadError';
  }
}

export async function readVectors(
  ids: number[],
  {
    url,
    apiKey,
    collection,
    timeoutMs,
    batchSize = 256,
    concurrency = 2,
    maxIds,
    fetch: doFetch = (u, init) => fetch(u, { ...init, signal: AbortSignal.timeout(timeoutMs) }),
  }: VectorReadOptions
): Promise<Map<number, number[]>> {
  const unique = [...new Set(ids)];
  if (unique.length > maxIds)
    throw new VectorReadError(`asked for ${unique.length} vectors, cap is ${maxIds}`);
  const batches: number[][] = [];
  for (let i = 0; i < unique.length; i += batchSize) batches.push(unique.slice(i, i + batchSize));

  const endpoint = `${url.replace(/\/$/, '')}/collections/${encodeURIComponent(collection)}/points`;
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (apiKey) headers['api-key'] = apiKey;

  const out = new Map<number, number[]>();
  let next = 0;
  let failed = false;
  // The first failure stops every worker taking another batch; the run is skipped anyway.
  const readBatch = async (batch: number[]) => {
    let res: Response;
    try {
      res = await doFetch(endpoint, {
        method: 'POST',
        // The api-key header would follow a redirect to another origin.
        redirect: 'error',
        headers,
        body: JSON.stringify({ ids: batch, with_payload: false, with_vector: true }),
      });
    } catch (cause) {
      throw new VectorReadError('vector read failed', { cause });
    }
    if (!res.ok) throw new VectorReadError(`vector read answered ${res.status}`);
    const body = (await res.json().catch(() => null)) as {
      result?: Array<{ id: number | string; vector?: unknown }>;
    } | null;
    if (!Array.isArray(body?.result)) throw new VectorReadError('vector read: no result array');
    for (const p of body.result)
      if (Array.isArray(p.vector)) out.set(Number(p.id), p.vector as number[]);
  };
  const worker = async () => {
    while (!failed && next < batches.length) {
      try {
        await readBatch(batches[next++]);
      } catch (e) {
        failed = true;
        throw e;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, batches.length) }, worker));
  return out;
}
