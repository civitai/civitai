import { describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type * as NotificationsModule from '~/utils/notifications';
import type * as TrpcModule from '~/utils/trpc';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../test/component-setup';

/**
 * `onDone` carries how many placements did not go through. The crowded pending bar
 * advances only when that is 0, so a count reported as 0 on a partial failure would
 * move the owner past a sticker that was never answered.
 */

const settle = vi.hoisted(() => ({ result: { settled: 1, failed: [] as unknown[] } }));

vi.mock('~/utils/trpc', async (importOriginal) => ({
  ...(await importOriginal<typeof TrpcModule>()),
  trpc: (await import('../../../test/trpcProxyStub')).makeTrpcProxy({
    'placement.actOnStickers': {
      useMutation: (opts: { onSuccess: (result: unknown) => void }) => ({
        isPending: false,
        mutate: () => opts.onSuccess(settle.result),
      }),
    },
  }),
}));
vi.mock('~/utils/notifications', async (importOriginal) => ({
  ...(await importOriginal<typeof NotificationsModule>()),
  showSuccessNotification: vi.fn(),
  showErrorNotification: vi.fn(),
}));

const { StickerPlacementActions } = await import('~/components/Sticker/StickerPlacementActions');

describe('onDone', () => {
  test('reports the placements that did not go through, and 0 when all did', async () => {
    const onDone = vi.fn();
    renderWithProviders(<StickerPlacementActions placementIds={[5]} onDone={onDone} />);

    settle.result = { settled: 0, failed: [{ id: 5 }] };
    await userEvent.click(page.getByRole('button', { name: 'Approve' }));
    expect(onDone).toHaveBeenLastCalledWith(1);

    settle.result = { settled: 1, failed: [] };
    await userEvent.click(page.getByRole('button', { name: 'Approve' }));
    expect(onDone).toHaveBeenLastCalledWith(0);
  });
});
