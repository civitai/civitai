import { useSyncExternalStore } from 'react';
import { getSongCoversSchema } from '~/server/schema/image.schema';
import type { PlayerSongCover } from '~/server/services/post.service';

/**
 * The `image.getSongCovers` read for the player's browser tests: `served` is what the server holds;
 * `requests` records the ids of every read, or `'invalid'` when the procedure's real input schema
 * refuses them (the server would answer with an error, so no cover shows).
 */
export const songCovers = {
  served: [] as PlayerSongCover[],
  requests: [] as (number[] | 'invalid')[],
  reset() {
    songCovers.served = [];
    songCovers.requests = [];
  },
};

// One answer per (served, ids), so a re-render gets the same array back as React Query would.
let answers = new WeakMap<PlayerSongCover[], Map<string, PlayerSongCover[]>>();

function useSongCoversQuery(input: unknown, options?: { enabled?: boolean }) {
  return readSongCovers(input, options);
}

// Hook-free, so the `useQueries` stub can call it once per read.
function readSongCovers(input: unknown, options?: { enabled?: boolean }) {
  if (options?.enabled === false) return { data: undefined };
  const parsed = getSongCoversSchema.safeParse(input);
  if (!parsed.success) {
    songCovers.requests.push('invalid');
    return { data: undefined };
  }
  const { ids } = parsed.data;
  songCovers.requests.push(ids);
  const byIds = answers.get(songCovers.served) ?? new Map<string, PlayerSongCover[]>();
  answers.set(songCovers.served, byIds);
  const key = ids.join(',');
  if (!byIds.has(key))
    byIds.set(
      key,
      songCovers.served.filter((cover) => ids.includes(cover.songId))
    );
  return { data: byIds.get(key) };
}

/**
 * The `image.getSongPlays` read: `served` maps a song id to its play count; `requests` records the
 * ids of every read.
 */
export const songPlays = {
  served: {} as Record<number, number>,
  requests: [] as number[][],
  reset() {
    songPlays.served = {};
    songPlays.requests = [];
  },
};

function readSongPlays(input: unknown, options?: { enabled?: boolean }) {
  if (options?.enabled === false) return { data: undefined };
  const { ids } = getSongCoversSchema.parse(input);
  songPlays.requests.push(ids);
  return {
    data: Object.fromEntries(
      ids.flatMap((id) => (id in songPlays.served ? [[id, songPlays.served[id]]] : []))
    ),
  };
}

/**
 * The `commentv3.getTimed` read the bar makes for the current song: `served` maps a song id to its
 * timed comments; `requests` records each enabled read's song id.
 */
export const timedComments = {
  served: {} as Record<number, unknown[]>,
  requests: [] as number[],
  reset() {
    timedComments.served = {};
    timedComments.requests = [];
  },
};

function useTimedCommentsQuery(input: { imageId: number }, options?: { enabled?: boolean }) {
  if (options?.enabled === false) return { data: undefined };
  timedComments.requests.push(input.imageId);
  return { data: timedComments.served[input.imageId] ?? [] };
}

/**
 * The song reads the phone's now-playing sheet makes: `image.get` (its comment count, reactions and
 * remix source) answered from `images`, `image.getSongLyrics` from `lyrics`, by song id.
 */
export const songDetails = {
  images: {} as Record<number, unknown>,
  lyrics: {} as Record<number, { t: number | null; text: string }[]>,
  reset() {
    songDetails.images = {};
    songDetails.lyrics = {};
  },
};

function useSongImageQuery(input: { id: number }, options?: { enabled?: boolean }) {
  if (options?.enabled === false) return { data: undefined };
  return { data: songDetails.images[input.id] };
}

function useSongLyricsQuery(input: { id: number }, options?: { enabled?: boolean }) {
  if (options?.enabled === false) return { data: undefined, isLoading: false };
  return { data: songDetails.lyrics[input.id] ?? [], isLoading: false, isError: false };
}

/**
 * The viewer's Liked Songs. `ids` stays undefined until served, which the toggle treats as
 * loading; `toggles` records every `toggleBookmarkedSong` call.
 */
export const savedSongs = {
  ids: undefined as number[] | undefined,
  toggles: [] as number[],
  reset() {
    savedSongs.set(undefined);
    savedSongs.toggles = [];
  },
  set(ids: number[] | undefined) {
    savedSongs.ids = ids;
    savedSongListeners.forEach((listener) => listener());
  },
};
const savedSongListeners = new Set<() => void>();
const subscribeSavedSongs = (listener: () => void) => {
  savedSongListeners.add(listener);
  return () => savedSongListeners.delete(listener);
};

function useSavedSongsQuery(_input: undefined, options?: { enabled?: boolean }) {
  const ids = useSyncExternalStore(subscribeSavedSongs, () => savedSongs.ids);
  return { data: options?.enabled === false ? undefined : ids };
}

type ToggleOptions = {
  onMutate?: (input: { id: number }) => unknown;
  onSettled?: () => unknown;
};
function useToggleSavedSongMutation(options: ToggleOptions = {}) {
  return {
    mutate: async (input: { id: number }) => {
      savedSongs.toggles.push(input.id);
      await options.onMutate?.(input);
      await options.onSettled?.();
    },
    isPending: false,
  };
}

const noop = async () => undefined;
const utils = {
  // An image card's menu trigger reads the utils to prefetch its story item on hover.
  placement: { getRemixGalleryVisibility: { prefetch: () => undefined } },
  user: {
    getBookmarkedSongs: {
      cancel: noop,
      getData: () => savedSongs.ids,
      setData: (_input: undefined, update: (old: number[] | undefined) => number[] | undefined) =>
        savedSongs.set(update(savedSongs.ids)),
    },
  },
  collection: { getUserCollectionItemsByItem: { invalidate: noop } },
  // No song has stored peaks, so waveforms decode the audio as without them.
  image: { getInfinite: { invalidate: noop }, getSongPeaks: { fetch: async () => [] } },
};

/**
 * `trpc` with `image.getSongCovers` and `image.getSongPlays` (single and through `useQueries`)
 * answered by `songCovers` and `songPlays`, `image.get` and `image.getSongLyrics` by `songDetails`,
 * `image.getSongGenreTags` with no genre tags, `commentv3.getTimed` by `timedComments`, and
 * `user.getBookmarkedSongs` and `user.toggleBookmarkedSong` by `savedSongs`; for a
 * `vi.mock('~/utils/trpc')` factory.
 */
export function withSongCoversStub<T extends object>(trpc: T): T {
  answers = new WeakMap();
  const image = {
    getSongCovers: { useQuery: useSongCoversQuery },
    getSongPlays: { useQuery: readSongPlays },
    get: { useQuery: useSongImageQuery },
    getSongLyrics: { useQuery: useSongLyricsQuery },
    // The feed's genre map (`FeedSongsProvider`); no song here carries a genre tag.
    getSongGenreTags: { useQuery: () => ({ data: {} }) },
  };
  const commentv3 = { getTimed: { useQuery: useTimedCommentsQuery } };
  const user = {
    getBookmarkedSongs: { useQuery: useSavedSongsQuery },
    toggleBookmarkedSong: { useMutation: useToggleSavedSongMutation },
    // The byline's `UserAvatar` reads a user by id only when it isn't handed one; songs carry theirs.
    getById: { useQuery: () => ({ data: undefined, isInitialLoading: false }) },
    // The hover card (`UserHoverCard`) opens when the pointer happens to rest on a creator avatar.
    // Loading keeps it on its skeleton: the loaded card needs a tRPC context and would crash the feed.
    getCreator: { useQuery: () => ({ data: undefined, isLoading: true }) },
  };
  // `trpc.useQueries` for chunked reads: each `t.image.getSongCovers(input)` is one read.
  const useQueries = (build: (t: unknown) => unknown[]) =>
    (
      build({
        image: {
          getSongCovers: (input: unknown) => () => readSongCovers(input),
          getSongPlays: (input: unknown) => () => readSongPlays(input),
        },
      }) as (() => { data: unknown })[]
    ).map((read) => read());
  return new Proxy(trpc, {
    get: (target, key) =>
      key === 'image'
        ? image
        : key === 'commentv3'
        ? commentv3
        : key === 'user'
        ? user
        : key === 'useQueries'
        ? useQueries
        : key === 'useUtils'
        ? () => utils
        : Reflect.get(target, key),
  });
}
