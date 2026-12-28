import type { QueryClient } from '@tanstack/react-query';
import { useQueryClient } from '@tanstack/react-query';
import { getQueryKey } from '@trpc/react-query';
import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react';
import { useBrowsingLevelDebounced } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { musicAccentFromHash } from '~/components/MusicPlayer/music-accent';
import type { PlayerSongCover } from '~/server/services/post.service';
import {
  MAX_SONG_IDS_PER_READ,
  SONG_LIST_STALE_MS,
  useSongListReadState,
} from '~/components/MusicPlayer/useSongListReads';
import { Flags } from '~/shared/utils/flags';
import { chunkIds } from '~/utils/array-helpers';
import { queryClient, trpc } from '~/utils/trpc';
import { scheduleBatcherFlush } from '~/utils/trpc-batch-window';

/**
 * The covers the player may show for `songIds`, by song id. The server returns only clean covers the
 * viewer may see; one shows here only inside the viewer's browsing level, else the song has none
 * (the placeholder and the Civitai primary).
 */
export function useMusicPlayerCovers(songIds: number[]) {
  const browsingLevel = useBrowsingLevelDebounced();
  const ids = songIds.slice(0, MAX_SONG_IDS_PER_READ);
  const { data } = trpc.image.getSongCovers.useQuery(
    { ids },
    { staleTime: SONG_LIST_STALE_MS, enabled: ids.length > 0 }
  );
  return useMemo(() => shownCovers(data ?? [], browsingLevel), [data, browsingLevel]);
}

/** Every read of `coverId` now says `nsfwLevel`, the level a moderator just set on it. */
export function setSongCoverLevel(coverId: number, nsfwLevel: number) {
  queryClient.setQueriesData<PlayerSongCover[]>(
    { queryKey: getQueryKey(trpc.image.getSongCovers), exact: false },
    (covers) => covers?.map((cover) => (cover.id === coverId ? { ...cover, nsfwLevel } : cover))
  );
}

export function shownCovers(covers: PlayerSongCover[], browsingLevel: number) {
  const shown = new Map<number, PlayerSongCover>();
  for (const cover of covers)
    if (Flags.intersects(browsingLevel, cover.nsfwLevel)) shown.set(cover.songId, cover);
  return shown;
}

/**
 * `useMusicPlayerCovers` for a list of any length (a feed), read in chunks, and the songs no read
 * has answered for yet (`pending`).
 */
export function useSongListCovers(songIds: number[]) {
  const browsingLevel = useBrowsingLevelDebounced();
  const { chunks, pending } = useSongListReadState('getSongCovers', songIds);
  const covers = useMemo(
    () =>
      shownCovers(
        chunks.flatMap((data) => data ?? []),
        browsingLevel
      ),
    [chunks, browsingLevel]
  );
  return useMemo(() => ({ covers, pending }), [covers, pending]);
}

// The engaged-models batcher's window: long enough for one render's cards to mount together.
const LOOSE_SONG_READ_DELAY_MS = 80;

/**
 * The cover reads of songs shown outside any song list, per query client. Ids only ever join: each
 * read batch is the ids first seen within one 80ms window, so a batch's key never changes and a card
 * scrolled back into view finds its song already read.
 */
type LooseSongReads = {
  batchOf: Map<number, number[]>;
  pending: Set<number>;
  listeners: Set<() => void>;
};
const looseSongReads = new WeakMap<QueryClient, LooseSongReads>();

function looseSongReadsFor(queryClient: QueryClient) {
  let reads = looseSongReads.get(queryClient);
  if (!reads) {
    reads = { batchOf: new Map(), pending: new Set(), listeners: new Set() };
    looseSongReads.set(queryClient, reads);
  }
  return reads;
}

function requestLooseSongCover(reads: LooseSongReads, songId: number) {
  if (reads.batchOf.has(songId) || reads.pending.has(songId)) return;
  if (reads.pending.size === 0)
    scheduleBatcherFlush(() => publishLooseSongBatch(reads), LOOSE_SONG_READ_DELAY_MS);
  reads.pending.add(songId);
}

function publishLooseSongBatch(reads: LooseSongReads) {
  for (const batch of chunkIds([...reads.pending], MAX_SONG_IDS_PER_READ))
    for (const id of batch) reads.batchOf.set(id, batch);
  reads.pending.clear();
  reads.listeners.forEach((listener) => listener());
}

/**
 * The cover of a song shown outside any song list (a notification, a collection cover, a post
 * card), and whether it is still being read. The songs that mount together are read together, so a
 * page of song cards sends one `getSongCovers` request rather than one per card.
 */
export function useLooseSongCover(songId: number, { enabled }: { enabled: boolean }) {
  const reads = looseSongReadsFor(useQueryClient());
  useEffect(() => {
    if (enabled) requestLooseSongCover(reads, songId);
  }, [reads, songId, enabled]);
  const subscribe = useCallback(
    (listener: () => void) => {
      reads.listeners.add(listener);
      return () => {
        reads.listeners.delete(listener);
      };
    },
    [reads]
  );
  const batch = useSyncExternalStore(
    subscribe,
    () => (enabled ? reads.batchOf.get(songId) : undefined),
    () => undefined
  );
  const browsingLevel = useBrowsingLevelDebounced();
  const { data, isError } = trpc.image.getSongCovers.useQuery(
    { ids: batch ?? [] },
    { enabled: !!batch, staleTime: SONG_LIST_STALE_MS }
  );
  const found = data?.find((candidate) => candidate.songId === songId);
  const cover = found && Flags.intersects(browsingLevel, found.nsfwLevel) ? found : undefined;
  return { cover, loading: enabled && !data && !isError };
}

/** The cover the player shows for `songId` and the accent taken from it. */
export function useMusicPlayerCover(songId: number) {
  const cover = useMusicPlayerCovers([songId]).get(songId) ?? null;
  const hash = cover?.hash;
  const accent = useMemo(() => musicAccentFromHash(hash), [hash]);
  return { cover, accent };
}
