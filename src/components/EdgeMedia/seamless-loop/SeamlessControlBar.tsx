import {
  IconMaximize,
  IconMinimize,
  IconPlayerPauseFilled,
  IconPlayerPlayFilled,
} from '@tabler/icons-react';
import clsx from 'clsx';
import type { ReactNode, RefObject } from 'react';
import { useEffect, useRef, useState } from 'react';
import type { SeamlessVideoHandle } from '~/components/EdgeMedia/seamless-loop/seamless-handle';
import { VideoVolumeControl } from '~/components/EdgeMedia/VideoVolumeControl';
import { LegacyActionIcon } from '~/components/LegacyActionIcon/LegacyActionIcon';

const HIDE_AFTER_MS = 2500;

/** The bar's button look, for buttons the caller adds (the detail view's download). */
export const SEAMLESS_BAR_BUTTON_CLASS = '!bg-transparent !text-white hover:!bg-white/15 border-0';

const formatTime = (seconds: number) => {
  const s = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
  return `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
};

/**
 * The loop player's controls, laid out like a browser's own video controls: a seek bar across the
 * bottom, then play/pause, volume and time on the left and download and full screen on the right.
 * It hides after the mouse stops during playback, and stays while paused or pinned.
 */
export function SeamlessControlBar({
  handle,
  containerRef,
  isPlaying,
  pinned,
  muted,
  volume,
  hasAudio,
  isFullscreen,
  download,
  onTogglePlay,
  onToggleMuted,
  onVolumeChange,
  onToggleFullscreen,
}: {
  handle: SeamlessVideoHandle;
  /** Where pointer movement shows the bar again: the player's container. */
  containerRef: RefObject<HTMLElement | null>;
  isPlaying: boolean;
  /** Shown from the video menu's Show Controls: no hiding until its Hide Controls. */
  pinned: boolean;
  muted: boolean;
  volume: number;
  hasAudio: boolean;
  isFullscreen: boolean;
  download?: ReactNode;
  onTogglePlay: () => void;
  onToggleMuted: () => void;
  onVolumeChange: (value: number) => void;
  onToggleFullscreen: () => void;
}) {
  const [time, setTime] = useState(() => ({
    current: handle.currentTime,
    duration: handle.duration,
  }));
  const [visible, setVisible] = useState(true);
  const [scrub, setScrub] = useState<number | null>(null);
  const seeking = useRef<{ inFlight: boolean; next: number | null }>({
    inFlight: false,
    next: null,
  });

  useEffect(() => {
    const update = () => setTime({ current: handle.currentTime, duration: handle.duration });
    const events = ['timeupdate', 'seeked', 'loadedmetadata'];
    events.forEach((e) => handle.addEventListener(e, update));
    update();
    return () => events.forEach((e) => handle.removeEventListener(e, update));
  }, [handle]);

  useEffect(() => {
    if (!isPlaying || pinned) {
      setVisible(true);
      return;
    }
    const container = containerRef.current;
    let timer = setTimeout(() => setVisible(false), HIDE_AFTER_MS);
    const show = () => {
      setVisible(true);
      clearTimeout(timer);
      timer = setTimeout(() => setVisible(false), HIDE_AFTER_MS);
    };
    container?.addEventListener('pointermove', show);
    container?.addEventListener('focusin', show);
    return () => {
      clearTimeout(timer);
      container?.removeEventListener('pointermove', show);
      container?.removeEventListener('focusin', show);
    };
  }, [isPlaying, pinned, containerRef]);

  // One seek in flight; while dragging, the latest position waits for it.
  const seekTo = (target: number) => {
    const state = seeking.current;
    if (state.inFlight) {
      state.next = target;
      return;
    }
    state.inFlight = true;
    const engine = handle.engine;
    void (engine ? engine.seek(target) : Promise.resolve()).finally(() => {
      state.inFlight = false;
      const next = state.next;
      state.next = null;
      if (next !== null) seekTo(next);
    });
  };

  const buttonClass = SEAMLESS_BAR_BUTTON_CLASS;
  const duration = Number.isFinite(time.duration) ? time.duration : 0;

  return (
    <div
      className={clsx(
        'absolute inset-x-0 bottom-0 z-10 bg-gradient-to-t from-black/70 to-transparent px-3 pb-1.5 pt-6 text-white transition-opacity duration-200',
        !visible && 'pointer-events-none opacity-0'
      )}
      // The picture's click toggles play; a click on the bar is the bar's.
      onClick={(e) => e.stopPropagation()}
    >
      <input
        type="range"
        aria-label="Seek"
        className="block h-1 w-full cursor-pointer accent-white"
        min={0}
        max={duration}
        step={0.01}
        value={scrub ?? time.current}
        onChange={(e) => {
          const target = e.currentTarget.valueAsNumber;
          setScrub(target);
          seekTo(target);
        }}
        onPointerUp={() => setScrub(null)}
        onKeyUp={() => setScrub(null)}
      />
      <div className="mt-1 flex items-center gap-1">
        <LegacyActionIcon
          onClick={onTogglePlay}
          className={buttonClass}
          variant="light"
          size="md"
          radius="xl"
          aria-label={isPlaying ? 'Pause' : 'Play'}
        >
          {isPlaying ? <IconPlayerPauseFilled size={16} /> : <IconPlayerPlayFilled size={16} />}
        </LegacyActionIcon>
        {hasAudio && (
          <VideoVolumeControl
            muted={muted}
            volume={volume}
            onToggleMuted={onToggleMuted}
            onVolumeChange={onVolumeChange}
            buttonClassName={buttonClass}
            size="md"
          />
        )}
        <span className="px-1.5 text-xs tabular-nums">
          {formatTime(scrub ?? time.current)} / {formatTime(duration)}
        </span>
        <span className="flex-1" />
        {download}
        <LegacyActionIcon
          onClick={onToggleFullscreen}
          className={buttonClass}
          variant="light"
          size="md"
          radius="xl"
          aria-label={isFullscreen ? 'Exit full screen' : 'Full screen'}
        >
          {isFullscreen ? <IconMinimize size={16} /> : <IconMaximize size={16} />}
        </LegacyActionIcon>
      </div>
    </div>
  );
}
