import { describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { StickerPlacementActions } from '~/components/Sticker/StickerPlacementActions';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../test/component-setup';
import { ScriptedTrpcNetwork } from '../../../test/scriptedTrpcNetwork';

/**
 * The crowded pending bar advances only when `onDone` reports 0 placements that did not go
 * through, so the real component must hand on the server's failed count. Only the network is
 * scripted; the hooks are the app's own.
 */

const answering = (failed: number[]) => (path: string) =>
  path === 'placement.actOnStickers'
    ? { settled: 1 - failed.length, failed: failed.map((id) => ({ id, reason: 'not-pending' })) }
    : undefined;

const renderActions = (failed: number[], onDone: (failed: number) => void) =>
  renderWithProviders(
    <ScriptedTrpcNetwork answer={answering(failed)}>
      <StickerPlacementActions placementIds={[5]} onDone={onDone} />
    </ScriptedTrpcNetwork>
  );

describe('onDone', () => {
  test('reports the placements that did not go through', async () => {
    const onDone = vi.fn();
    renderActions([5], onDone);

    await userEvent.click(page.getByRole('button', { name: 'Approve' }));

    await expect.poll(() => onDone.mock.calls).toEqual([[1]]);
  });

  test('reports 0 when every placement went through', async () => {
    const onDone = vi.fn();
    renderActions([], onDone);

    await userEvent.click(page.getByRole('button', { name: 'Approve' }));

    await expect.poll(() => onDone.mock.calls).toEqual([[0]]);
  });
});
