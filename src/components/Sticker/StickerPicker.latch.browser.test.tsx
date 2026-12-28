import '~/styles/globals.css';
import '@mantine/core/styles.layer.css';
import { beforeEach, describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { LOADABLE_IMAGE_DATA_URI, renderWithProviders } from '../../../test/component-setup';
import { ScriptedTrpcNetwork } from '../../../test/scriptedTrpcNetwork';
import { StickerPicker } from '~/components/Sticker/StickerPicker';

/**
 * The picker is mounted closed wherever there is a composer (every open chat, the rich-text
 * toolbar) and draws nothing it fetches until it opens, so its ownership and balance requests wait
 * for the first open. The real `useOwnedSticker` and tRPC hooks run; only the network is scripted.
 *
 * The scripted client's `staleTime` is 0, so a query that turned off on close and back on at the
 * next open would refetch: one request across two opens means the latch stays on.
 */

const sent: string[] = [];
const answer = (path: string): unknown => {
  sent.push(path);
  if (path === 'user.getCosmetics')
    return {
      sticker: [
        {
          id: 1,
          name: 'Happy Frog',
          data: { slug: 'happy_frog', url: LOADABLE_IMAGE_DATA_URI },
          obtainedAt: new Date(),
          createdById: null,
          flags: 0,
        },
      ],
    };
  if (path === 'cosmetic.getStickerBalances') return [{ cosmeticId: 1, remaining: 3 }];
  return undefined;
};
const reads = (path: string) => sent.filter((p) => p === path).length;
const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const tile = () => document.querySelector('button[aria-label^=":happy_frog:"]');

beforeEach(() => {
  sent.length = 0;
});

describe('StickerPicker data', () => {
  test('is requested on the first open only, and stays loaded after closing', async () => {
    renderWithProviders(
      <ScriptedTrpcNetwork answer={answer}>
        <div style={{ padding: '330px 8px 0' }}>
          <StickerPicker surface="comment" position="top-start" onSelect={() => undefined} />
        </div>
      </ScriptedTrpcNetwork>,
      { user: { id: 1, username: 'tester' }, flags: { stickers: true } }
    );
    await settle(300);
    expect(reads('user.getCosmetics')).toBe(0);
    expect(reads('cosmetic.getStickerBalances')).toBe(0);

    const toggle = page.getByLabelText('Insert sticker');
    await toggle.click();
    await expect.poll(() => reads('user.getCosmetics')).toBe(1);
    await expect.poll(() => reads('cosmetic.getStickerBalances')).toBe(1);
    await expect.poll(tile).not.toBeNull();

    await toggle.click(); // close
    await settle(200);
    await toggle.click(); // reopen
    await expect.poll(tile).not.toBeNull();
    await settle(300);
    expect(reads('user.getCosmetics')).toBe(1);
    expect(reads('cosmetic.getStickerBalances')).toBe(1);
  });
});
