import '@mantine/core/styles.layer.css';
import { describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { SongContextMenu } from '~/components/Music/SongContextMenu';
import { FeatureFlagsProvider } from '~/providers/FeatureFlagsProvider';
import type { FeatureAccess } from '~/server/services/feature-flags.service';
import { renderWithProviders } from '../../../test/component-setup';
import { ScriptedTrpcNetwork } from '../../../test/scriptedTrpcNetwork';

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
    // Nothing the menu reads needs an answer to show its items.
    await renderWithProviders(
      <ScriptedTrpcNetwork answer={() => undefined}>
        <FeatureFlagsProvider flags={{ music: true } as FeatureAccess}>
          <SongContextMenu image={song} />
        </FeatureFlagsProvider>
      </ScriptedTrpcNetwork>
    );
    await userEvent.click(page.getByRole('button', { name: 'Song options' }));
    await expect
      .element(page.getByRole('menuitem', { name: 'Open song' }))
      .toHaveAttribute('href', '/images/1');
  });
});
