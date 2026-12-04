import { readVectors, VectorReadError } from '@civitai/shared/vector-read';
import { env } from '~/env/server';
import { outboundFetch } from '~/server/utils/fetch-timeout';

/**
 * The alias, never a named collection: a re-embed swaps the alias, not this code. The site's key
 * reads every collection, so this reader is held to retrieve-by-id with no payload
 * (`curation-vectors.test.ts` pins it).
 */
export const CURATION_VECTOR_ALIAS = 'images_semantic';
const TIMEOUT_MS = 5_000;
export const MAX_CURATION_VECTOR_IDS = 20_000;

type Qdrant = {
  url?: string;
  apiKey?: string;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
};

const siteQdrant = (): Qdrant => ({
  url: env.QDRANT_URL,
  apiKey: env.QDRANT_API_KEY,
  fetch: (url, init) => outboundFetch(url, { ...init, timeoutMs: TIMEOUT_MS }),
});

/** Stored vectors for `ids`. Throws `VectorReadError` when Qdrant is unset or fails: skip the run. */
export async function readCurationVectors(ids: number[], qdrant: Qdrant = siteQdrant()) {
  if (!qdrant.url) throw new VectorReadError('QDRANT_URL is not set');
  return readVectors(ids, {
    url: qdrant.url,
    apiKey: qdrant.apiKey,
    collection: CURATION_VECTOR_ALIAS,
    timeoutMs: TIMEOUT_MS,
    maxIds: MAX_CURATION_VECTOR_IDS,
    fetch: qdrant.fetch,
  });
}
