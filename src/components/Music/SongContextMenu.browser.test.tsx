import '@mantine/core/styles.layer.css';
import { describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { renderWithProviders } from '../../../test/component-setup';
import type * as Trpc from '~/utils/trpc';

vi.mock('~/utils/trpc', async (importOriginal) => ({
  ...(await importOriginal<typeof Trpc>()),
  trpc: (await import('../../../test/trpcProxyStub')).makeTrpcProxy({}),
}));

vi.mock('~/providers/FeatureFlagsProvider', async (o) => ({
  ...(await o<object>()),
  useFeatureFlags: () => ({ music: true }),
}));

const { SongContextMenu } = await import('~/components/Music/SongContextMenu');

const song = {
  id: 1,
  url: 'song-1.mp3',
  type: 'audio',
  nsfwLevel: 1,
  postId: 5,
  userId: 7,
  user: { id: 7, username: 'neonwave' },
  metadata: { title: 'Midnight Arcade', duration: 178 },
} as never;

// Inside a song's detail view (page or dialog) the menu leaves Open song out: see
// `ImageDetail2.song.browser.test.tsx`.
describe('a song card’s ⋯ menu in a feed', () => {
  test('offers Open song, linking to the song’s page', async () => {
    await renderWithProviders(<SongContextMenu image={song} />);
    await userEvent.click(page.getByRole('button', { name: 'Song options' }));
    await expect
      .element(page.getByRole('menuitem', { name: 'Open song' }))
      .toHaveAttribute('href', '/images/1');
  });
});
