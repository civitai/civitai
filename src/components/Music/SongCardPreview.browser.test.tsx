import '@mantine/core/styles.layer.css';
import '~/styles/globals.css';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { LOADABLE_IMAGE_DATA_URI, renderWithProviders } from '../../../test/component-setup';
import { ScriptedTrpcNetwork } from '../../../test/scriptedTrpcNetwork';
import { PreviewCard } from '~/components/Modals/CardDecorationModal';
import type { ContentDecorationCosmetic } from '~/server/selectors/cosmetic.selector';

const song = {
  id: 1,
  url: 'song-1.mp3',
  type: 'audio' as const,
  name: null,
  width: null,
  height: null,
  metadata: { title: 'Midnight Arcade', duration: 178 },
  user: { id: 7, username: 'neonwave', image: null, deletedAt: null, cosmetics: [] },
};
const frame = {
  id: 3,
  data: { cssFrame: 'linear-gradient(135deg, #f5d36b, #b8860b)' },
} as unknown as ContentDecorationCosmetic;

// A cover that fails to load is swapped for the default art, so it must really load: a blob: URL.
let coverUrl = '';
beforeEach(async () => {
  coverUrl = URL.createObjectURL(await (await fetch(LOADABLE_IMAGE_DATA_URI)).blob());
  return () => URL.revokeObjectURL(coverUrl);
});

describe('the decoration picker’s preview of a song', () => {
  test('is the song’s music card, wearing the frame being picked', async () => {
    const covers = [{ songId: 1, id: 21, url: coverUrl, hash: null, nsfwLevel: 1 }];
    await renderWithProviders(
      <ScriptedTrpcNetwork answer={(path) => (path === 'image.getSongCovers' ? covers : undefined)}>
        <PreviewCard image={song as never} decoration={frame} />
      </ScriptedTrpcNetwork>,
      { flags: { music: true } }
    );

    const card = page.getByText('Midnight Arcade');
    await expect.element(card).toBeVisible();
    await expect.element(page.getByText('neonwave')).toBeVisible();
    const frameEl = document.querySelector('[data-padded-frame]');
    expect(frameEl?.contains(card.element())).toBe(true);
    // Its cover, never the audio file drawn as media.
    await vi.waitFor(() =>
      expect(frameEl?.querySelector(`img[src*="${coverUrl}"]`)).not.toBeNull()
    );
    expect(document.querySelector('[src*="song-1.mp3"]')).toBeNull();
  });
});
