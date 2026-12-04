import { QueryClient, QueryClientProvider, useQueries } from '@tanstack/react-query';
import { describe, expect, test, vi } from 'vitest';
import { render } from 'vitest-browser-react';
import type * as TrpcModule from '~/utils/trpc';

/** Held open per request, so a test can look at the frame between asking and answering. */
const pending: Array<{ ids: number[]; resolve: () => void }> = [];

const t = {
  cosmetic: {
    getSticker: (input: { ids: number[] }, opts: object) => ({
      queryKey: ['cosmetic.getSticker', input],
      queryFn: () =>
        new Promise((resolve) =>
          pending.push({
            ids: input.ids,
            resolve: () =>
              resolve(input.ids.map((id) => ({ id, name: `s${id}`, slug: `s${id}`, url: '' }))),
          })
        ),
      ...opts,
    }),
  },
};

vi.mock('~/utils/trpc', async (importOriginal) => ({
  ...(await importOriginal<typeof TrpcModule>()),
  trpc: (await import('../../../test/trpcProxyStub')).makeTrpcProxy(
    {},
    { useQueries: (build: (builder: typeof t) => object[]) => useQueries({ queries: build(t) }) }
  ),
}));

const { useStickerCosmetics } = await import('~/components/Sticker/sticker.util');

function Probe({ ids }: { ids: number[] }) {
  const { sticker } = useStickerCosmetics(ids);
  return <output data-testid="resolved">{[...sticker.keys()].sort().join(',')}</output>;
}

describe('useStickerCosmetics', () => {
  // A tree gains an ornament: the id list grows, which is a new query key. Every
  // sticker already on the tree is drawn off this map and returns null without
  // its artwork, so a blank map for the length of the fetch is the whole tree
  // vanishing and replaying its reveal.
  test('keeps the artwork it already has while a longer list loads', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const screen = await render(
      <QueryClientProvider client={client}>
        <Probe ids={[9]} />
      </QueryClientProvider>
    );
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    pending[0].resolve();
    await expect.element(screen.getByTestId('resolved')).toHaveTextContent('9');

    await screen.rerender(
      <QueryClientProvider client={client}>
        <Probe ids={[9, 10]} />
      </QueryClientProvider>
    );
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    expect(screen.getByTestId('resolved').element().textContent).toBe('9');

    pending[1].resolve();
    await expect.element(screen.getByTestId('resolved')).toHaveTextContent('10,9');
  });
});
