import type { ReactNode } from 'react';
import { beforeEach, describe, expect, test } from 'vitest';
import { renderHook } from 'vitest-browser-react';
import { useSongListReads } from '~/components/MusicPlayer/useSongListReads';
import type { PlayerSongCover } from '~/server/services/post.service';
import { ScriptedTrpcNetwork } from '../../../../test/scriptedTrpcNetwork';

const ids = (count: number) => Array.from({ length: count }, (_, i) => i + 1);
const cover = (songId: number): PlayerSongCover => ({
  songId,
  id: 1000 + songId,
  url: `c-${songId}`,
  hash: null,
  nsfwLevel: 1,
});

/** The song ids of each `image.getSongCovers` read, in order. */
const reads: number[][] = [];
beforeEach(() => {
  reads.length = 0;
});

function answer(path: string, input: unknown) {
  if (path !== 'image.getSongCovers') return undefined;
  const { ids: songIds } = input as { ids: number[] };
  reads.push(songIds);
  return songIds.map(cover);
}

const wrapper = ({ children }: { children: ReactNode }) => (
  <ScriptedTrpcNetwork answer={answer} staleTime={Infinity}>
    {children}
  </ScriptedTrpcNetwork>
);

function renderReads(songIds: number[]) {
  return renderHook(
    // renderHook types its props as optional; they are always given here.
    (props?: { songIds: number[] }) => useSongListReads('getSongCovers', props?.songIds ?? []),
    { initialProps: { songIds }, wrapper }
  );
}

const coveredIds = (chunk: PlayerSongCover[] | undefined) => chunk?.map((c) => c.songId);

describe('a song list read in chunks of 100', () => {
  test('growing past one chunk reads the second chunk too', async () => {
    const { result, rerender } = await renderReads(ids(100));
    await expect.poll(() => coveredIds(result.current[0])?.length).toBe(100);

    await rerender({ songIds: ids(150) });
    await expect.poll(() => coveredIds(result.current[1])).toEqual(ids(150).slice(100));
    expect(result.current).toHaveLength(2);
    // The first chunk's read is kept, not asked for again.
    expect(reads).toEqual([ids(100), ids(150).slice(100)]);
  });

  test('a list that starts empty reads its songs once they arrive', async () => {
    const { result, rerender } = await renderReads([]);
    expect(result.current).toEqual([]);

    await rerender({ songIds: ids(3) });
    await expect.poll(() => coveredIds(result.current[0])).toEqual([1, 2, 3]);
  });

  test('keeps the same array while no chunk changes', async () => {
    const { result, rerender } = await renderReads(ids(3));
    await expect.poll(() => coveredIds(result.current[0])).toEqual([1, 2, 3]);
    const first = result.current;

    await rerender({ songIds: ids(3) });
    expect(result.current).toBe(first);
  });
});
