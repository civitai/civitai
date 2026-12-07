import clsx from 'clsx';
import { useEffect, useMemo, useRef } from 'react';
import {
  currentLyricIndex,
  isSyncedLyrics,
  toLyricRows,
} from '~/components/Music/SongDetail/song-lyrics';
import { seekMusicPlayer } from '~/components/MusicPlayer/MusicPlayerAudio';
import { ACCENT_FILL } from '~/components/MusicPlayer/music-accent';
import type { LyricLine } from '~/server/schema/media.schema';
import { useMusicPlayerStore, useMusicPlayheadStore } from '~/store/music-player.store';
import { formatPlaybackTime } from '~/utils/audio-player';

const store = useMusicPlayerStore.getState;

// Pencil `bgZ7u`: synced lines at 40px, plain lyrics at 31px; 20px bold on a phone (`dVjl0`).
// 32px until `lg`, where the column beside the cover is at its narrowest.
const syncedLine = 'text-xl leading-[1.15] @md:text-[32px] @lg:text-[40px]';
const plainLine =
  'text-xl font-bold leading-[1.15] text-white/80 @md:text-[31px] @md:font-semibold @md:text-white/85';
// A named group: the detail view's own `group` wraps the stage. On a phone too the lines around the
// current one are dimmed, so it stands out (Pencil `KUEww`).
const lineTone = {
  current: 'font-bold text-white',
  past: 'font-bold text-white/45 @md:font-semibold @md:group-hover/lyric:text-white/80',
  next: 'font-bold text-white/70 @md:font-semibold @md:group-hover/lyric:text-white',
};

/** The nearest scroll container that actually scrolls: the lyrics column, or on a phone the stage. */
function scrollParentOf(element: HTMLElement) {
  let node = element.parentElement?.closest<HTMLElement>('[data-lyrics-scroll]');
  while (node && node.scrollHeight <= node.clientHeight)
    node = node.parentElement?.closest<HTMLElement>('[data-lyrics-scroll]');
  return node ?? null;
}

/**
 * A song's lyrics on its detail view (Pencil `bgZ7u`, variant b for plain lyrics). Timed lines
 * follow the global player while this song is the current one, and a click on one seeks there,
 * starting the song with `play` first when another one is current. Without any times the lyrics
 * are plain text: no highlight and nothing to click.
 */
export function SongLyrics({
  songId,
  lines,
  play,
}: {
  songId: number;
  lines: LyricLine[];
  /** Starts this song in the global player, at `startAtSec` when given. */
  play: (startAtSec?: number) => void;
}) {
  const rows = useMemo(() => toLyricRows(lines), [lines]);
  const synced = useMemo(() => isSyncedLyrics(lines), [lines]);
  const isCurrent = useMusicPlayerStore((s) => s.current?.id === songId);
  const current = useMusicPlayheadStore((s) =>
    synced && isCurrent ? currentLyricIndex(lines, s.currentTime * 1000) : -1
  );
  const currentRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    const line = currentRef.current;
    // Hidden behind the cover on a phone: nothing to bring into view, and no stage to scroll.
    if (current < 0 || !line?.offsetParent) return;
    const parent = scrollParentOf(line);
    if (!parent) return;
    const offset =
      line.getBoundingClientRect().top -
      parent.getBoundingClientRect().top -
      parent.clientHeight / 3;
    parent.scrollTo({ top: parent.scrollTop + offset, behavior: 'smooth' });
  }, [current]);

  // Another song is current: start this one at the line rather than seek across the switch.
  const seek = (t: number) => {
    if (!isCurrent) return play(t / 1000);
    if (!store().playing) store().resume();
    seekMusicPlayer(t / 1000);
  };

  return (
    // A word wider than the column breaks rather than running past its edge.
    <div className="flex flex-col gap-4 [overflow-wrap:anywhere]" data-testid="song-lyrics">
      {rows.map((row, i) => {
        if (row.kind === 'section')
          return (
            <span
              key={i}
              className={clsx(
                'text-[10px] font-bold text-[#8c8fa3] @md:text-[13px] @md:font-medium @md:text-white/55',
                synced && 'pl-5 @md:pl-[21px]'
              )}
            >
              <span className="@md:hidden">[</span>
              {row.label}
              <span className="@md:hidden">]</span>
            </span>
          );
        if (!synced)
          return (
            <p key={i} className={clsx(plainLine, 'm-0')}>
              {row.text}
            </p>
          );

        const isActive = row.index === current;
        const tone = isActive
          ? lineTone.current
          : current >= 0 && row.index < current
          ? lineTone.past
          : lineTone.next;
        const marker = (
          <span
            aria-hidden
            className={clsx(
              'w-1 shrink-0 self-stretch rounded-[3px] @md:w-[5px]',
              !isActive && 'bg-transparent'
            )}
            style={isActive ? { backgroundColor: ACCENT_FILL } : undefined}
          />
        );
        if (row.t == null)
          return (
            <div key={i} className="flex gap-4">
              {marker}
              <p className={clsx(syncedLine, tone, 'm-0 min-w-0 flex-1')}>{row.text}</p>
            </div>
          );
        const t = row.t;
        return (
          <button
            key={i}
            ref={isActive ? currentRef : undefined}
            type="button"
            aria-current={isActive || undefined}
            title={`Play from ${formatPlaybackTime(t / 1000)}`}
            onClick={() => seek(t)}
            className="group/lyric flex gap-4 rounded-md text-left [&_span]:transition-colors [&_span]:duration-200"
          >
            {marker}
            <span className={clsx(syncedLine, tone, 'min-w-0 flex-1')}>{row.text}</span>
          </button>
        );
      })}
    </div>
  );
}
