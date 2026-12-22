import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';
import type { UserWithCosmetics } from '~/server/selectors/user.selector';

export type MusicTrackCover = { id: number; url: string; hash: string | null; nsfwLevel: number };

/** The avatar fields are present only when the song's source carried them. */
export type MusicTrackCreator = { id: number; username: string } & Partial<
  Pick<UserWithCosmetics, 'image' | 'deletedAt' | 'cosmetics' | 'profilePicture'>
>;

/** A song's `user`, as a feed item or `image.get` carries it. */
export type SongCreator = { id: number; username?: string | null } & Omit<
  MusicTrackCreator,
  'id' | 'username'
>;

export function trackCreator({
  id,
  username,
  image,
  deletedAt,
  cosmetics,
  profilePicture,
}: SongCreator): MusicTrackCreator {
  return { id, username: username ?? '', image, deletedAt, cosmetics, profilePicture };
}

export type MusicTrack = {
  /** The song's Image id. */
  id: number;
  /** The stored audio file, as on the Image row. */
  url: string;
  title: string;
  durationSec: number;
  creator: MusicTrackCreator;
  cover?: MusicTrackCover | null;
};

export type MusicPlayerView = 'bar' | 'minimized' | 'closed';
export type MusicRepeatMode = 'off' | 'all' | 'one';
export type MusicUpNextSection = 'queued' | 'list';

/** The minimized cover's spot, as fractions of the viewport. */
export type MinimizedPosition = { x: number; y: number };

/**
 * The current playback of the current song, for play counting. `playbackId` changes whenever a
 * song starts from the beginning (a new song, a repeat-one replay, a restart); `listenedSec` is
 * the audio actually played in it: seeking adds nothing and pausing stops the count.
 */
export type MusicPlayback = {
  playbackId: number;
  songId: number;
  durationSec: number;
  listenedSec: number;
  /** Where in the song this playback starts: 0, or the saved spot of a song restored after a reload. */
  startAtSec: number;
};

/**
 * A list a song was started from (a feed, a playlist, a profile's songs, a post): every song in it,
 * in its order, the position of the one that was clicked, and the name Up next shows it under.
 */
export type MusicList = {
  name: string;
  tracks: MusicTrack[];
  index: number;
  /** Where in the clicked song to start, in seconds; 0 when absent. */
  startAtSec?: number;
};

/** What `restore` brings back after a reload: the last song and where it was. */
export type RestoredMusicTrack = { track: MusicTrack; positionSec: number };

type HistoryEntry = { track: MusicTrack; from: MusicUpNextSection };

type PlayerData = {
  current: MusicTrack | null;
  /** The Up next section the current song came from; it goes back there on previous. */
  currentFrom: MusicUpNextSection;
  playing: boolean;
  /** The current song failed to load. */
  error: boolean;
  volume: number;
  muted: boolean;
  /** "Queued by you": songs added with Add to up next / Play next; they play first. */
  queued: MusicTrack[];
  /** "Next from <listName>": the rest of the list play was pressed in. */
  list: MusicTrack[];
  listName: string | null;
  /** Songs played before the current one, oldest first. */
  history: HistoryEntry[];
  /** Where in `history` the sequence started by the last `playTrack` begins (repeat all). */
  sequenceStart: number;
  shuffle: boolean;
  /** Up next in its order before shuffle was turned on. */
  unshuffled: { queued: MusicTrack[]; list: MusicTrack[] } | null;
  repeat: MusicRepeatMode;
  view: MusicPlayerView;
  /** Null: the default spot. */
  minimizedPosition: MinimizedPosition | null;
  playback: MusicPlayback | null;
  /** Timed comments on the bar's waveform; the listener's choice, kept per browser. */
  showTimedComments: boolean;
  /** Ids of the last songs started, newest first, each once; kept per browser. */
  recentlyPlayed: number[];
  /** False while the viewer hides /music's Recently played: plays then go unrecorded. */
  recordsRecentlyPlayed: boolean;
};

type PlayerActions = {
  /** Plays `track` now. With a `list`, the songs after it in the list become Up next. */
  playTrack: (
    track: MusicTrack,
    options?: { list?: { name: string; tracks: MusicTrack[] } }
  ) => void;
  /**
   * Plays the song at `index` of a list; the songs after it, in list order, become "Next from
   * <name>". The one call any surface that shows songs in a list makes.
   */
  playFromList: (list: MusicList) => void;
  /** Loads the last song paused at its saved position, unless a song is already loaded. */
  restore: (restored: RestoredMusicTrack) => void;
  resume: () => void;
  pause: () => void;
  togglePlay: () => void;
  next: () => void;
  /** Restarts the song after 3 s, otherwise goes back to the song played before it. */
  previous: () => void;
  /** The audio reached the end of the current song. */
  ended: () => void;
  addToUpNext: (track: MusicTrack) => void;
  playNext: (track: MusicTrack) => void;
  removeFromUpNext: (id: number) => void;
  clearUpNext: () => void;
  playFromUpNext: (id: number) => void;
  /** Moves a song to `index` of `section`; a queued song cannot move into the list. */
  moveInUpNext: (id: number, section: MusicUpNextSection, index: number) => void;
  toggleShuffle: () => void;
  cycleRepeat: () => void;
  setVolume: (volume: number) => void;
  toggleMute: () => void;
  minimize: () => void;
  expand: () => void;
  setMinimizedPosition: (position: MinimizedPosition) => void;
  /** Stops playback and removes every player surface. */
  close: () => void;
  /**
   * Skips to the next song and returns true when the failed song was playing and there is
   * somewhere to go; otherwise stays on it with the error showing.
   */
  markError: () => boolean;
  /** The audio element's position, on every `timeupdate`. */
  reportTime: (currentTime: number) => void;
  /** The audio element's own length, once known. */
  reportDuration: (durationSec: number) => void;
  toggleTimedComments: () => void;
  setRecordsRecentlyPlayed: (records: boolean) => void;
};

export type MusicPlayerState = PlayerData & PlayerActions;

const RESTART_THRESHOLD_SEC = 3;
const RECENTLY_PLAYED_MAX = 12;
const REPEAT_CYCLE: Record<MusicRepeatMode, MusicRepeatMode> = {
  off: 'all',
  all: 'one',
  one: 'off',
};

const emptySession = {
  current: null,
  currentFrom: 'list',
  playing: false,
  error: false,
  queued: [],
  list: [],
  listName: null,
  history: [],
  sequenceStart: 0,
  unshuffled: null,
  view: 'closed',
  minimizedPosition: null,
  playback: null,
} satisfies Partial<PlayerData>;

const without = (tracks: MusicTrack[], id: number) => tracks.filter((t) => t.id !== id);
const has = (tracks: MusicTrack[], id: number) => tracks.some((t) => t.id === id);
const sectionOf = (s: PlayerData, id: number): MusicUpNextSection | null =>
  has(s.queued, id) ? 'queued' : has(s.list, id) ? 'list' : null;
const sectionPatch = (section: MusicUpNextSection, tracks: MusicTrack[]): Partial<PlayerData> =>
  section === 'queued' ? { queued: tracks } : { list: tracks };

/** `original`'s songs still in `current`, in `original`'s order, then songs added since. */
function restoreOrder(original: MusicTrack[], current: MusicTrack[]) {
  return [
    ...original.filter((t) => has(current, t.id)),
    ...current.filter((t) => !has(original, t.id)),
  ];
}

/** The listener's player preferences, kept per browser (`zustand` `persist`). */
export const MUSIC_PLAYER_PREFERENCES_KEY = 'music-player:preferences';
/** Where the timed-comments choice lived before the preferences: read once, then removed. */
const LEGACY_TIMED_COMMENTS_KEY = 'music-player:timed-comments';
const PREFERENCES_VERSION = 1;

type PreferenceStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function defaultStorage(): PreferenceStorage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

/**
 * The old key's choice, moved into the preferences once (unless they already hold one) and
 * removed; on when there is none.
 */
function takeLegacyShowTimedComments(storage: PreferenceStorage | null) {
  try {
    const legacy = storage?.getItem(LEGACY_TIMED_COMMENTS_KEY);
    if (legacy == null) return true;
    const showTimedComments = legacy !== 'off';
    if (storage?.getItem(MUSIC_PLAYER_PREFERENCES_KEY) == null)
      storage?.setItem(
        MUSIC_PLAYER_PREFERENCES_KEY,
        JSON.stringify({ state: { showTimedComments }, version: PREFERENCES_VERSION })
      );
    storage?.removeItem(LEGACY_TIMED_COMMENTS_KEY);
    return showTimedComments;
  } catch {
    return true;
  }
}

/**
 * `storage` for `persist`, which writes on every state change: the player changes many times a
 * second while it plays, so a write that would store the same value is skipped. Blocked storage
 * reads as empty and drops writes.
 */
function preferenceStorage(storage: PreferenceStorage | null) {
  let last: string | null = null;
  return createJSONStorage(() => ({
    getItem: (key: string) => {
      try {
        return (last = storage?.getItem(key) ?? null);
      } catch {
        return null;
      }
    },
    setItem: (key: string, value: string) => {
      if (value === last) return;
      last = value;
      try {
        storage?.setItem(key, value);
      } catch {}
    },
    removeItem: (key: string) => {
      try {
        storage?.removeItem(key);
      } catch {}
    },
  }));
}

export function createMusicPlayerStore({
  random = Math.random,
  now = Date.now,
  storage = defaultStorage(),
}: { random?: () => number; now?: () => number; storage?: PreferenceStorage | null } = {}) {
  let nextPlaybackId = 1;
  // Position and listen sampling change on every `timeupdate`; nothing renders from them.
  let position = 0;
  let lastSample: { time: number; at: number } | null = null;
  // Consecutive load failures since a song last loaded or was picked; bounds the auto-skips.
  let failedInARow = 0;

  const shuffled = (tracks: MusicTrack[]) => {
    const out = [...tracks];
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
  };

  const newPlayback = (track: MusicTrack, startAtSec = 0): MusicPlayback => {
    position = startAtSec;
    lastSample = null;
    return {
      playbackId: nextPlaybackId++,
      songId: track.id,
      durationSec: track.durationSec,
      listenedSec: 0,
      startAtSec,
    };
  };

  return create<MusicPlayerState>()(
    persist(
      (set, get) => {
        /** Makes `track` the current song from its start, the one before it going into history. */
        const switchTo = (
          track: MusicTrack,
          from: MusicUpNextSection,
          patch: Partial<PlayerData>,
          startAtSec = 0
        ) => {
          const { current, currentFrom, history } = get();
          set({
            history: current ? [...history, { track: current, from: currentFrom }] : history,
            ...patch,
            current: track,
            currentFrom: from,
            playing: true,
            error: false,
            playback: newPlayback(track, startAtSec),
            recentlyPlayed: playedNow(track),
          });
        };

        const playedNow = (track: MusicTrack) => {
          const { recentlyPlayed, recordsRecentlyPlayed } = get();
          if (!recordsRecentlyPlayed) return recentlyPlayed;
          return [track.id, ...recentlyPlayed.filter((id) => id !== track.id)].slice(
            0,
            RECENTLY_PLAYED_MAX
          );
        };

        const restart = (playing: boolean) => {
          const { current } = get();
          if (current) set({ playing, error: false, playback: newPlayback(current) });
        };

        const advance = (auto: boolean) => {
          const s = get();
          if (!s.current) return;
          if (auto && s.repeat === 'one') return restart(true);
          if (s.queued.length)
            return switchTo(s.queued[0], 'queued', { queued: s.queued.slice(1) });
          if (s.list.length) return switchTo(s.list[0], 'list', { list: s.list.slice(1) });
          if (s.repeat === 'all') {
            const sequence = [...s.history.slice(s.sequenceStart).map((h) => h.track), s.current];
            const rest = sequence.slice(1);
            set({
              history: s.history.slice(0, s.sequenceStart),
              current: sequence[0],
              currentFrom: 'list',
              list: s.shuffle ? shuffled(rest) : rest,
              unshuffled: s.shuffle ? { queued: [], list: rest } : null,
              playing: true,
              error: false,
              playback: newPlayback(sequence[0]),
              recentlyPlayed: playedNow(sequence[0]),
            });
            return;
          }
          restart(false);
        };

        /** Plays `track` now; the songs `after` it in a list, if any, become the list section. */
        const startFrom = (
          track: MusicTrack,
          from: { name: string; after: MusicTrack[] } | null,
          startAtSec = 0
        ) => {
          failedInARow = 0;
          const s = get();
          const queued = without(s.queued, track.id);
          const list: MusicTrack[] = [];
          for (const t of from?.after ?? [])
            if (t.id !== track.id && !has(queued, t.id) && !has(list, t.id)) list.push(t);
          const isRestart = s.current?.id === track.id;
          switchTo(
            track,
            'list',
            {
              queued,
              list: s.shuffle ? shuffled(list) : list,
              listName: from?.name ?? null,
              unshuffled: s.shuffle
                ? { queued: restoreOrder(s.unshuffled?.queued ?? [], queued), list }
                : null,
              view: s.view === 'closed' ? 'bar' : s.view,
            },
            Math.max(0, Math.min(startAtSec, track.durationSec || startAtSec))
          );
          // Playing the current song again restarts it rather than putting it in its own history.
          if (isRestart) set({ history: s.history });
          set({ sequenceStart: get().history.length });
        };

        const loadIfIdle = (track: MusicTrack) => {
          if (get().current) return false;
          set({
            current: track,
            currentFrom: 'list',
            playing: false,
            playback: newPlayback(track),
          });
          if (get().view === 'closed') set({ view: 'bar' });
          return true;
        };

        return {
          ...emptySession,
          volume: 1,
          muted: false,
          shuffle: false,
          repeat: 'off',
          showTimedComments: takeLegacyShowTimedComments(storage),
          recentlyPlayed: [],
          recordsRecentlyPlayed: true,

          setRecordsRecentlyPlayed: (recordsRecentlyPlayed) => set({ recordsRecentlyPlayed }),
          playTrack: (track, options) => {
            if (!options?.list) return startFrom(track, null);
            const { name, tracks } = options.list;
            const index = tracks.findIndex((t) => t.id === track.id);
            startFrom(track, {
              name,
              after: index >= 0 ? tracks.slice(index + 1) : without(tracks, track.id),
            });
          },
          playFromList: ({ name, tracks, index, startAtSec }) => {
            const track = tracks[index];
            if (track) startFrom(track, { name, after: tracks.slice(index + 1) }, startAtSec);
          },
          restore: ({ track, positionSec }) => {
            if (get().current) return;
            const startAt = Math.max(0, Math.min(positionSec, track.durationSec || positionSec));
            set({
              current: track,
              currentFrom: 'list',
              playing: false,
              error: false,
              view: 'bar',
              playback: newPlayback(track, startAt),
            });
          },

          resume: () => {
            if (!get().current) return;
            lastSample = null;
            set({ playing: true, error: false });
          },
          pause: () => {
            lastSample = null;
            set({ playing: false });
          },
          togglePlay: () => (get().playing ? get().pause() : get().resume()),

          next: () => advance(false),
          ended: () => advance(true),
          previous: () => {
            const s = get();
            if (!s.current) return;
            const before = s.history[s.history.length - 1];
            if (position > RESTART_THRESHOLD_SEC || !before) return restart(true);
            const history = s.history.slice(0, -1);
            set({
              ...sectionPatch(s.currentFrom, [s.current, ...s[s.currentFrom]]),
              history,
              sequenceStart: Math.min(s.sequenceStart, history.length),
              current: before.track,
              currentFrom: before.from,
              playing: true,
              error: false,
              playback: newPlayback(before.track),
              recentlyPlayed: playedNow(before.track),
            });
          },

          addToUpNext: (track) => {
            const s = get();
            if (loadIfIdle(track) || has(s.queued, track.id) || has(s.list, track.id)) return;
            set({ queued: [...s.queued, track] });
          },
          playNext: (track) => {
            const s = get();
            if (loadIfIdle(track) || has(s.queued, track.id) || has(s.list, track.id)) return;
            set({ queued: [track, ...s.queued] });
          },
          removeFromUpNext: (id) => {
            const s = get();
            set({ queued: without(s.queued, id), list: without(s.list, id) });
          },
          clearUpNext: () =>
            set((s) => ({
              queued: [],
              list: [],
              listName: null,
              unshuffled: s.shuffle ? { queued: [], list: [] } : null,
            })),
          playFromUpNext: (id) => {
            failedInARow = 0;
            const s = get();
            const section = sectionOf(s, id);
            if (!section) return;
            const track = s[section].find((t) => t.id === id) as MusicTrack;
            switchTo(track, section, sectionPatch(section, without(s[section], id)));
          },
          moveInUpNext: (id, section, index) => {
            const s = get();
            const from = sectionOf(s, id);
            if (!from || (from === 'queued' && section === 'list')) return;
            const track = s[from].find((t) => t.id === id) as MusicTrack;
            const lists = {
              queued: s.queued,
              list: s.list,
              ...sectionPatch(from, without(s[from], id)),
            };
            const target = [...(lists[section] ?? [])];
            target.splice(Math.max(0, Math.min(target.length, index)), 0, track);
            set({ ...lists, ...sectionPatch(section, target) });
          },

          toggleShuffle: () =>
            set((s) =>
              s.shuffle
                ? {
                    shuffle: false,
                    queued: restoreOrder(s.unshuffled?.queued ?? [], s.queued),
                    list: restoreOrder(s.unshuffled?.list ?? [], s.list),
                    unshuffled: null,
                  }
                : {
                    shuffle: true,
                    unshuffled: { queued: s.queued, list: s.list },
                    queued: shuffled(s.queued),
                    list: shuffled(s.list),
                  }
            ),
          cycleRepeat: () => set((s) => ({ repeat: REPEAT_CYCLE[s.repeat] })),

          setVolume: (volume) => set({ volume: Math.max(0, Math.min(1, volume)) }),
          toggleMute: () => set((s) => ({ muted: !s.muted })),

          minimize: () => set((s) => (s.view === 'bar' ? { view: 'minimized' } : {})),
          expand: () => set((s) => (s.view === 'minimized' ? { view: 'bar' } : {})),
          setMinimizedPosition: (minimizedPosition) => set({ minimizedPosition }),

          close: () => {
            position = 0;
            lastSample = null;
            set(emptySession);
          },
          markError: () => {
            const s = get();
            set({ error: true, playing: false });
            if (!s.current || !s.playing) return false;
            failedInARow++;
            // Up next is used up as it plays; only repeat all can come back round to a failed song.
            const ahead = s.queued.length + s.list.length;
            const loop = repeatingAfterUpNext(s).length;
            if (!ahead && (loop < 2 || failedInARow >= loop)) return false;
            advance(false);
            return true;
          },

          reportTime: (currentTime) => {
            position = currentTime;
            const { playing, playback } = get();
            if (!playing || !playback) {
              lastSample = null;
              return;
            }
            const at = now();
            const sample = lastSample;
            lastSample = { time: currentTime, at };
            if (!sample) return;
            // Media time counts only as fast as the clock runs, so a forward seek adds nothing.
            const played = Math.min(currentTime - sample.time, (at - sample.at) / 1000);
            if (played > 0)
              set({ playback: { ...playback, listenedSec: playback.listenedSec + played } });
          },
          toggleTimedComments: () => set((s) => ({ showTimedComments: !s.showTimedComments })),
          reportDuration: (durationSec) => {
            const { playback } = get();
            if (!playback || !isFinite(durationSec) || durationSec <= 0) return;
            failedInARow = 0;
            set({ playback: { ...playback, durationSec } });
          },
        };
      },
      {
        name: MUSIC_PLAYER_PREFERENCES_KEY,
        storage: preferenceStorage(storage),
        // Preferences and recently played only: the session (song, list, playback) is the resume
        // module's.
        partialize: (s) => ({
          showTimedComments: s.showTimedComments,
          recentlyPlayed: s.recentlyPlayed,
        }),
        version: PREFERENCES_VERSION,
        // Storage is the browser's to edit: take only the persisted keys, and of recently played
        // only distinct positive integer ids.
        merge: (persisted, current) => {
          const saved = (persisted ?? {}) as Partial<PlayerData>;
          return {
            ...current,
            showTimedComments:
              typeof saved.showTimedComments === 'boolean'
                ? saved.showTimedComments
                : current.showTimedComments,
            recentlyPlayed: storedSongIds(saved.recentlyPlayed),
          };
        },
      }
    )
  );
}

function storedSongIds(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  const ids = value.filter((id): id is number => Number.isInteger(id) && id > 0);
  return [...new Set(ids)].slice(0, RECENTLY_PLAYED_MAX);
}

/**
 * With repeat all and nothing left in Up next: the songs that play again after the current one, in
 * order (the sequence `advance` restarts from, the current song last).
 */
export function repeatingAfterUpNext(
  s: Pick<PlayerData, 'repeat' | 'queued' | 'list' | 'history' | 'sequenceStart' | 'current'>
): MusicTrack[] {
  if (s.repeat !== 'all' || !s.current || s.queued.length || s.list.length) return [];
  return [...s.history.slice(s.sequenceStart).map((h) => h.track), s.current];
}

/** The global player's state. Exactly one `<audio>` element plays it: `MusicPlayerAudio`. */
export const useMusicPlayerStore = createMusicPlayerStore();

/**
 * The playhead, kept apart from the player store because it changes on every `timeupdate`: only
 * the components that show the time subscribe to it.
 */
export const useMusicPlayheadStore = create<{ currentTime: number; duration: number }>(() => ({
  currentTime: 0,
  duration: 0,
}));

/** True while a player surface shows (the bar or the minimized cover): the bottom ads stand down. */
export const useMusicPlayerActive = () => useMusicPlayerStore((s) => s.view !== 'closed');
