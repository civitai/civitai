import { describe, expect, test, vi } from 'vitest';
import { renderHook } from 'vitest-browser-react';
import type * as Trpc from '~/utils/trpc';
import { songCovers } from './song-covers-trpc-stub';

vi.mock('~/utils/trpc', async (importOriginal) => {
  const actual = await importOriginal<typeof Trpc>();
  const { withSongCoversStub } = await import('./song-covers-trpc-stub');
  return { ...actual, trpc: withSongCoversStub(actual.trpc) };
});

const { useSongListReads } = await import('~/components/MusicPlayer/useSongListReads');

const ids = (count: number) => Array.from({ length: count }, (_, i) => i + 1);
const cover = (songId: number) => ({
  songId,
  id: 1000 + songId,
  url: `c-${songId}`,
  hash: null,
  nsfwLevel: 1,
});

describe('a song list read in chunks of 100', () => {
  test('growing past one chunk reads the second chunk too', async () => {
    songCovers.reset();
    songCovers.served = ids(150).map(cover);
    const { result, rerender } = await renderHook(
      ({ songIds }: { songIds: number[] }) => useSongListReads('getSongCovers', songIds),
      { initialProps: { songIds: ids(100) } }
    );
    expect(result.current).toHaveLength(1);

    await rerender({ songIds: ids(150) });
    expect(result.current).toHaveLength(2);
    expect(result.current[1]?.map((c) => c.songId)).toEqual(ids(150).slice(100));
  });

  test('a list that starts empty reads its songs once they arrive', async () => {
    songCovers.reset();
    songCovers.served = ids(3).map(cover);
    const { result, rerender } = await renderHook(
      ({ songIds }: { songIds: number[] }) => useSongListReads('getSongCovers', songIds),
      { initialProps: { songIds: [] as number[] } }
    );
    expect(result.current).toEqual([]);

    await rerender({ songIds: ids(3) });
    expect(result.current[0]?.map((c) => c.songId)).toEqual([1, 2, 3]);
  });

  test('keeps the same array while no chunk changes', async () => {
    songCovers.reset();
    songCovers.served = ids(3).map(cover);
    const { result, rerender } = await renderHook(
      ({ songIds }: { songIds: number[] }) => useSongListReads('getSongCovers', songIds),
      { initialProps: { songIds: ids(3) } }
    );
    const first = result.current;
    await rerender({ songIds: ids(3) });
    expect(result.current).toBe(first);
  });
});
