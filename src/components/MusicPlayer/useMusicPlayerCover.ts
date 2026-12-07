import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { useBrowsingLevelDebounced } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { musicAccentFromHash } from '~/components/MusicPlayer/music-accent';
import type { PlayerSongCover } from '~/server/services/post.service';
import {
  MAX_SONG_IDS_PER_READ,
  SONG_LIST_STALE_MS,
  useSongListReads,
} from '~/components/MusicPlayer/useSongListReads';
import { Flags } from '~/shared/utils/flags';
import { chunkIds } from '~/utils/array-helpers';
import { trpc } from '~/utils/trpc';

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

export function shownCovers(covers: PlayerSongCover[], browsingLevel: number) {
  const shown = new Map<number, PlayerSongCover>();
  for (const cover of covers)
    if (Flags.intersects(browsingLevel, cover.nsfwLevel)) shown.set(cover.songId, cover);
  return shown;
}

/** `useMusicPlayerCovers` for a list of any length (a feed), read in chunks. */
export function useSongListCovers(songIds: number[]) {
  const browsingLevel = useBrowsingLevelDebounced();
  const chunks = useSongListReads('getSongCovers', songIds);
  return useMemo(
    () =>
      shownCovers(
        chunks.flatMap((data) => data ?? []),
        browsingLevel
      ),
    [chunks, browsingLevel]
  );
}

// The songs shown outside any song list (a notification, a collection cover, a post card), one
// entry per mounted card, in mount order so a newly mounted card leaves the earlier chunks' reads alone.
let looseSongIds: number[] = [];
const looseSongListeners = new Set<() => void>();
const NO_SONG_IDS: number[] = [];

function setLooseSongIds(next: number[]) {
  looseSongIds = next;
  looseSongListeners.forEach((listener) => listener());
}

function subscribeLooseSongIds(listener: () => void) {
  looseSongListeners.add(listener);
  return () => {
    looseSongListeners.delete(listener);
  };
}

/**
 * The cover of a song shown outside any song list. Every such song on screen is read together, so a
 * page of song cards sends one `getSongCovers` request rather than one per card.
 */
export function useLooseSongCover(songId: number, { enabled }: { enabled: boolean }) {
  useEffect(() => {
    if (!enabled) return;
    setLooseSongIds([...looseSongIds, songId]);
    return () => {
      const index = looseSongIds.lastIndexOf(songId);
      if (index >= 0) setLooseSongIds(looseSongIds.filter((_, i) => i !== index));
    };
  }, [songId, enabled]);
  const songIds = useSyncExternalStore(
    subscribeLooseSongIds,
    () => looseSongIds,
    () => NO_SONG_IDS
  );
  const browsingLevel = useBrowsingLevelDebounced();
  const chunks = useMemo(
    () => (enabled ? chunkIds(songIds, MAX_SONG_IDS_PER_READ) : []),
    [enabled, songIds]
  );
  // Read here rather than through `useSongListReads`, whose memo keeps its first, empty result
  // when the chunk count grows from zero.
  const queries = trpc.useQueries((t) =>
    chunks.map((ids) =>
      t.image.getSongCovers(
        { ids },
        { staleTime: SONG_LIST_STALE_MS, placeholderData: (previous) => previous }
      )
    )
  );
  const cover = queries
    .flatMap((query) => query.data ?? [])
    .find((candidate) => candidate.songId === songId);
  return cover && Flags.intersects(browsingLevel, cover.nsfwLevel) ? cover : undefined;
}

/** The cover the player shows for `songId` and the accent taken from it. */
export function useMusicPlayerCover(songId: number) {
  const cover = useMusicPlayerCovers([songId]).get(songId) ?? null;
  const hash = cover?.hash;
  const accent = useMemo(() => musicAccentFromHash(hash), [hash]);
  return { cover, accent };
}
