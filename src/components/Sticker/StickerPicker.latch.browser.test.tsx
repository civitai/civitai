import '~/styles/globals.css';
import '@mantine/core/styles.layer.css';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithProviders } from '../../../test/component-setup';
import { makeTrpcProxy } from '../../../test/trpcProxyStub';

/**
 * The picker is mounted closed wherever there is a composer (every open chat, the rich-text
 * toolbar), and draws nothing it fetches until it opens. Its ownership and balance queries now wait
 * for the first open and stay on after it closes.
 */

const calls = vi.hoisted(() => ({ owned: [] as boolean[], balances: [] as boolean[] }));

vi.mock('~/providers/FeatureFlagsProvider', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useFeatureFlags: () => ({ stickers: true }),
}));
vi.mock('~/components/Sticker/sticker.util', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useOwnedSticker: (opts?: { enabled?: boolean }) => {
    calls.owned.push(opts?.enabled ?? true);
    return { sticker: [], isLoading: false };
  },
}));
vi.mock('~/utils/trpc', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  trpc: makeTrpcProxy({
    'cosmetic.getStickerBalances': {
      useQuery: (_input: unknown, opts?: { enabled?: boolean }) => {
        calls.balances.push(opts?.enabled ?? true);
        return { data: undefined, isLoading: false };
      },
    },
  }),
}));

const { StickerPicker } = await import('~/components/Sticker/StickerPicker');

const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const last = (xs: boolean[]) => xs[xs.length - 1];

beforeEach(() => {
  calls.owned.length = 0;
  calls.balances.length = 0;
});

describe('StickerPicker data', () => {
  test('waits for the first open, then stays on after closing', async () => {
    renderWithProviders(
      <div style={{ padding: '330px 8px 0' }}>
        <StickerPicker surface="comment" position="top-start" onSelect={vi.fn()} />
      </div>,
      { user: { id: 1, username: 'tester' } }
    );
    await settle(200);
    // Positive control: the hooks ran closed, held back.
    expect(calls.owned.length).toBeGreaterThan(0);
    expect(calls.balances.length).toBeGreaterThan(0);
    expect(calls.owned).not.toContain(true);
    expect(calls.balances).not.toContain(true);

    await page.getByLabelText('Insert sticker').click();
    await vi.waitFor(() => {
      expect(last(calls.owned)).toBe(true);
      expect(last(calls.balances)).toBe(true);
    });

    await page.getByLabelText('Insert sticker').click(); // closes
    await settle(200);
    expect(last(calls.owned)).toBe(true);
    expect(last(calls.balances)).toBe(true);
  });
});
