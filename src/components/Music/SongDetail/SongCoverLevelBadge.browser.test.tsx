import '@mantine/core/styles.layer.css';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithProviders } from '../../../../test/component-setup';
import { installTrpcWire, renderWithTrpcWire } from '../../../../test/trpcWireHarness';
import { SongCoverLevelBadge } from '~/components/Music/SongDetail/SongCoverLevelBadge';
import { NsfwLevel } from '~/server/common/enums';
import type { PlayerSongCover } from '~/server/services/post.service';
import { queryClient, trpc } from '~/utils/trpc';

const cover: PlayerSongCover = {
  songId: 1,
  id: 501,
  url: 'cover-501.jpeg',
  hash: null,
  nsfwLevel: NsfwLevel.PG,
};
const otherCover: PlayerSongCover = { ...cover, songId: 2, id: 502 };

const badge = (level: string) => page.getByRole('button', { name: `Set cover rating (${level})` });

/** The badge on the cover the player's own `getSongCovers` read returns, as the song page reads it. */
function CoverFromPlayerRead() {
  const { data } = trpc.image.getSongCovers.useQuery({ ids: [1, 2] });
  const read = data?.find((c) => c.songId === 1);
  return read ? <SongCoverLevelBadge cover={read} /> : null;
}

afterEach(() => {
  vi.restoreAllMocks();
  queryClient.clear();
});

describe('the song cover rating badge', () => {
  test("a moderator sets the cover's rating from it, and it reads back the new level", async () => {
    const wire = installTrpcWire({
      'image.getSongCovers': () => [cover, otherCover],
      'image.updateImageNsfwLevel': () => ({ applied: true }),
    });
    const moderator = { id: 1, username: 'mod', isModerator: true };
    await renderWithTrpcWire(<CoverFromPlayerRead />, { viewer: moderator, flags: {} });

    await badge('PG').click();
    const dialog = page.getByRole('dialog', { name: 'Cover ratings' });
    await expect.element(dialog.getByText(/Rates only the cover art/)).toBeVisible();
    await dialog.getByText('R', { exact: true }).click();
    await page.getByRole('button', { name: 'Not defined' }).click();

    await expect.element(badge('R')).toBeInTheDocument();
    const writes = wire.calls.filter((call) => call.type === 'mutation');
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({
      path: 'image.updateImageNsfwLevel',
      input: { id: cover.id, nsfwLevel: NsfwLevel.R },
    });
    const covers = queryClient
      .getQueriesData<PlayerSongCover[]>({ queryKey: [['image', 'getSongCovers']] })
      .flatMap(([, data]) => data ?? []);
    expect(covers.find((c) => c.id === otherCover.id)?.nsfwLevel).toBe(NsfwLevel.PG);
  });

  test('shows a member nothing', async () => {
    await renderWithProviders(<SongCoverLevelBadge cover={cover} />, { user: { id: 7 } });

    await expect.element(badge('PG')).not.toBeInTheDocument();
  });
});
