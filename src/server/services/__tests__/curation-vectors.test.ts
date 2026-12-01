import { describe, expect, it } from 'vitest';
import { VectorReadError } from '@civitai/shared/vector-read';
import { readCurationVectors } from '~/server/services/curation-vectors';

/**
 * Condition of the Moderation Lead's ruling on reusing the site's read-only key (it reads every
 * collection): retrieve by id only, no payload, the `images_semantic` alias only. If this goes red
 * because the call became a search, a scroll, a payload read or a named collection, that needs a
 * new ruling, not a test edit.
 */
describe('readCurationVectors: the ruled shape of every Qdrant call', () => {
  it('retrieves by id from the alias with no payload, and nothing else', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const got = await readCurationVectors([7, 8], {
      url: 'http://qdrant.test:6333',
      apiKey: 'test-key',
      fetch: async (url, init) => {
        calls.push({ url, init });
        return new Response(JSON.stringify({ result: [{ id: 7, vector: [0.1, 0.2] }] }));
      },
    });

    expect(got.get(7)).toEqual([0.1, 0.2]);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('http://qdrant.test:6333/collections/images_semantic/points');
    expect(calls[0].init.method).toBe('POST');
    expect(JSON.parse(String(calls[0].init.body))).toEqual({
      ids: [7, 8],
      with_payload: false,
      with_vector: true,
    });
  });

  it('refuses to run with no Qdrant configured, so the selector skips', async () => {
    await expect(
      readCurationVectors([7], { fetch: () => Promise.reject(new Error('called')) })
    ).rejects.toThrow(VectorReadError);
  });
});
