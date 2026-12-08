import { useMemo, useRef } from 'react';
import { chunkIds } from '~/utils/array-helpers';
import type { RouterOutput } from '~/types/router';
import { trpc } from '~/utils/trpc';

// The most ids `image.getSongCovers` and `image.getSongPlays` take in one read.
export const MAX_SONG_IDS_PER_READ = 100;
export const SONG_LIST_STALE_MS = 5 * 60 * 1000;

type SongListProcedure = 'getSongCovers' | 'getSongPlays';
type SongListData<P extends SongListProcedure> = RouterOutput['image'][P] | undefined;

/**
 * One `image[procedure]` read per 100 of `songIds`, chunked in arrival order so a page appended to
 * the list leaves the earlier chunks' reads alone; the growing last chunk keeps its data on screen
 * while its longer read loads. Each chunk's data, the array stable while none of it changes.
 */
export function useSongListReads<P extends SongListProcedure>(
  procedure: P,
  songIds: number[]
): SongListData<P>[] {
  return useSongListReadState(procedure, songIds).chunks;
}

/**
 * `useSongListReads`, plus the songs no read has answered for yet (`pending`): a chunk's first read
 * in flight, or the songs a growing chunk added while its longer read loads behind the previous
 * data. A read that failed counts as answered, with no data.
 */
export function useSongListReadState<P extends SongListProcedure>(procedure: P, songIds: number[]) {
  const chunkIdLists = useMemo(
    () => chunkIds(songIds, MAX_SONG_IDS_PER_READ),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- unstable array; its join is the key
    [songIds.join(',')]
  );
  // Each chunk's last answered read: its placeholder while a longer read of the chunk loads. Not
  // React Query's `previous`, which `useQueries` drops when a chunk's key changes (a new observer).
  const answered = useRef<{ ids: number[]; data: SongListData<P> }[]>([]);
  const queries = trpc.useQueries((t) =>
    chunkIdLists.map((ids, i) =>
      // Both procedures take `{ ids }`; the union call is the same read for either.
      (t.image[procedure] as (typeof t.image)['getSongPlays'])(
        { ids },
        {
          staleTime: SONG_LIST_STALE_MS,
          placeholderData: () => answered.current[i]?.data as RouterOutput['image']['getSongPlays'],
        }
      )
    )
  );
  const data = queries.map((query) => query.data as SongListData<P>);
  // Not `useMemo(..., data)`: React compares deps only up to the shorter length, so a list that
  // grew by a chunk kept the old array and the new chunk's songs got nothing.
  const stable = useRef(data);
  if (stable.current.length !== data.length || data.some((chunk, i) => chunk !== stable.current[i]))
    stable.current = data;
  const chunks = stable.current;

  const pendingKey = chunkIdLists
    .flatMap((ids, i) => {
      const query = queries[i];
      if (query.isError) return [];
      if (query.isPlaceholderData) {
        const read = new Set(answered.current[i]?.ids);
        return ids.filter((id) => !read.has(id));
      }
      if (query.data === undefined) return ids;
      answered.current[i] = { ids, data: query.data as SongListData<P> };
      return [];
    })
    .join(',');
  const pending = useMemo(
    () => new Set(pendingKey ? pendingKey.split(',').map(Number) : []),
    [pendingKey]
  );
  return useMemo(() => ({ chunks, pending }), [chunks, pending]);
}
