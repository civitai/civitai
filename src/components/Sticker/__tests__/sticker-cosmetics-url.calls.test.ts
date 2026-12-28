// @vitest-environment happy-dom
import { act, createElement } from 'react';
import type { ComponentType } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stickerCosmeticChunks, useStickerCosmetics } from '~/components/Sticker/sticker.util';
import { queryClient, trpc } from '~/utils/trpc';

/**
 * 🔴 ONE SET OF STICKER IDS IS ONE URL, for a signed-in viewer too.
 *
 * `cosmetic.getSticker` is edge-cached and shared across viewers, so its hit rate is decided by
 * how many distinct URLs ask for the same artwork. The REAL tRPC client runs (nothing in
 * `~/utils/trpc` is mocked) with only `fetch` stubbed, so what is asserted is the URL the browser
 * would send: ids deduped and ascending whatever order the surface collected them in, and no
 * `authed` marker on a signed-in request (which would keep it off the shared entry).
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const urls: string[] = [];

function stubFetch() {
  urls.length = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('cosmetic.getSticker')) urls.push(url);
      return new Response(JSON.stringify({ result: { data: { json: [] } } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    })
  );
}

let root: Root | undefined;

async function render(ids: number[]) {
  queryClient.clear();
  function Surface() {
    useStickerCosmetics(ids);
    return null;
  }
  const Wrapped = trpc.withTRPC(Surface as never) as unknown as ComponentType<{
    pageProps: object;
  }>;
  root = createRoot(document.createElement('div'));
  await act(async () => {
    root?.render(createElement(Wrapped, { pageProps: {} }));
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
  const sent = [...urls];
  await act(async () => root?.unmount());
  root = undefined;
  urls.length = 0;
  return sent;
}

const inputOf = (url: string) =>
  JSON.parse(new URL(url, 'http://test').searchParams.get('input') ?? 'null');

describe('cosmetic.getSticker on the wire', () => {
  beforeEach(() => {
    stubFetch();
    (window as unknown as { isAuthed?: boolean }).isAuthed = true;
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    delete (window as unknown as { isAuthed?: boolean }).isAuthed;
  });

  it('sends a signed-in set deduped, ascending and unmarked', async () => {
    const sent = await render([9, 3, 9, 7]);
    expect(sent).toHaveLength(1);
    expect(inputOf(sent[0])).toEqual({ json: { ids: [3, 7, 9] } });
  });

  it('sends the same URL for the same set in another order', async () => {
    const [a] = await render([9, 3, 7]);
    const [b] = await render([7, 9, 3, 3]);
    expect(a).toBeDefined();
    expect(b).toBe(a);
  });
});

describe('stickerCosmeticChunks', () => {
  it('sorts before chunking, so every chunk of a set is the same whatever the order', () => {
    // Deliberately not monotonic in either direction, so neither the insertion order nor a
    // reverse sort can coincide with the expected chunks.
    expect(stickerCosmeticChunks([5, 9, 3, 7, 1, 8, 2], 3)).toEqual([[1, 2, 3], [5, 7, 8], [9]]);
    expect(stickerCosmeticChunks([8, 1, 9, 2, 7, 3, 5, 5], 3)).toEqual([[1, 2, 3], [5, 7, 8], [9]]);
  });

  it('sorts numerically, not as strings', () => {
    expect(stickerCosmeticChunks([100, 20, 3], 100)).toEqual([[3, 20, 100]]);
  });

  it('keeps every id at the endpoint cap and asks nothing for none', () => {
    const ids = Array.from({ length: 250 }, (_, i) => 1000 - i);
    const chunks = stickerCosmeticChunks(ids);
    expect(chunks.map((c) => c.length)).toEqual([100, 100, 50]);
    expect(chunks.flat()).toEqual(Array.from({ length: 250 }, (_, i) => 751 + i));
    expect(stickerCosmeticChunks([])).toEqual([]);
  });
});
