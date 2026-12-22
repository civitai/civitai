import { ThemeIcon } from '@mantine/core';
import { claimPlayback } from '~/components/Audio/exclusive-playback';
import { HoverCard } from '~/components/MantineOverlays';
import {
  IconMaximize,
  IconMinimize,
  IconPlayerPauseFilled,
  IconPlayerPlayFilled,
  IconVolume,
  IconVolumeOff,
} from '@tabler/icons-react';
import type { MouseEventHandler } from 'react';
import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { YoutubeEmbed } from '~/components/YoutubeEmbed/YoutubeEmbed';
import { VimeoEmbed } from '../VimeoEmbed/VimeoEmbed';
import { useLocalStorage, useTimeout } from '@mantine/hooks';
import type { EdgeUrlProps } from '~/client-utils/cf-images-utils';
import { useEdgeUrl } from '~/client-utils/cf-images-utils';
import { useScrollAreaRef } from '~/components/ScrollArea/ScrollAreaContext';
import clsx from 'clsx';
import { setMediaDragData } from '~/components/EdgeMedia/media-drag-data';
import styles from './EdgeVideo.module.scss';
import { LegacyActionIcon } from '~/components/LegacyActionIcon/LegacyActionIcon';
import { useIsFrontLayer } from '~/components/Dialog/dialogId';
import { previewBudget } from '~/components/EdgeMedia/previewBudget';
import { usePreviewHealth } from '~/components/EdgeMedia/usePreviewHealth';
import { getVideoPosition, recordVideoPosition } from '~/store/video-playback.store';

type VideoProps = Omit<
  React.DetailedHTMLProps<React.VideoHTMLAttributes<HTMLVideoElement>, HTMLVideoElement>,
  'height' | 'width' | 'src'
> & {
  src: string;
  thumbnailUrl?: string | null;
  wrapperProps?: React.ComponentPropsWithoutRef<'div'>;
  contain?: boolean;
  fadeIn?: boolean;
  html5Controls?: boolean;
  onMutedChange?: (muted: boolean) => void;
  youtubeVideoId?: string;
  vimeoVideoId?: string;
  options?: Omit<EdgeUrlProps, 'src'>;
  threshold?: number;
  disableWebm?: boolean;
  disablePoster?: boolean;
  /** Database image ID — included in drag data so drop targets can look up metadata server-side */
  imageId?: number;
  /** Play after a second of hover when not autoplaying. */
  hoverPlay?: boolean;
  /** A video the viewer started keeps playing when the pointer leaves; it pauses when scrolled out of view. */
  keepPlaying?: boolean;
  /** Never autoplays, whatever the viewport says: mounted for preloading, or another control owns playback. */
  standby?: boolean;
  /** A click on the video plays it with sound, or pauses it. A silent preview counts as not started. */
  tapToPlay?: boolean;
  /**
   * On screen at first paint, and likely the page's largest element: its poster is the LCP
   * candidate. `poster` takes no `fetchpriority`, and the preload scanner does not fetch posters,
   * so a high-priority image preload for the same URL goes next to the video. Same contract as
   * `EdgeImage`'s `priority`; no effect when the poster is disabled.
   */
  priority?: boolean;
};

type WebkitVideoElement = HTMLVideoElement & { webkitEnterFullscreen?: () => void };

export type EdgeVideoRef = {
  stop: () => void;
};

// `fullscreenchange` is a document-level event (no JSX prop for it), so we subscribe via
// useSyncExternalStore instead of useEffect to read fullscreen state reactively.
function subscribeFullscreen(callback: () => void) {
  document.addEventListener('fullscreenchange', callback);
  return () => document.removeEventListener('fullscreenchange', callback);
}
const getFullscreenSnapshot = () => typeof document !== 'undefined' && !!document.fullscreenElement;
const getFullscreenServerSnapshot = () => false;

// Safari needs special handling (forced width, eager preload). userAgent is stable, so compute once.
const IN_SAFARI =
  typeof navigator !== 'undefined' && /Version\/[\d.]+.*Safari/.test(navigator.userAgent);

/**
 * A `priority` video's poster preload. `fetchpriority` is lowercase on purpose, as in `EdgeImage`:
 * React 18 does not know the attribute and passes an unknown lowercase one straight through.
 */
const POSTER_PRELOAD_ATTRIBUTES = {
  rel: 'preload',
  as: 'image',
  fetchpriority: 'high',
} as React.LinkHTMLAttributes<HTMLLinkElement>;

export const GLOBAL_VOLUME_KEY = 'global-volume';

/** How long a silent preview has to stay in view before it starts. */
export const PREVIEW_PLAY_DWELL_MS = 300;

export const EdgeVideo = forwardRef<EdgeVideoRef, VideoProps>(
  (
    {
      src,
      options,
      muted: initialMuted = true,
      controls,
      style,
      wrapperProps,
      contain,
      fadeIn,
      html5Controls = false,
      onMutedChange,
      youtubeVideoId,
      vimeoVideoId,
      threshold = 0.25,
      thumbnailUrl,
      disableWebm,
      disablePoster,
      imageId,
      hoverPlay = true,
      keepPlaying = false,
      standby = false,
      tapToPlay = false,
      priority = false,
      autoPlay,
      onLoad,
      onError,
      onLoadedData,
      ...props
    },
    forwardedRef
  ) => {
    const ref = useRef<HTMLVideoElement | null>(null);
    const containerRef = useRef<HTMLDivElement | null>(null);
    const [muted, setMuted] = useState(initialMuted);
    const [loaded, setLoaded] = useState(false);
    const [showPlayIndicator, setShowPlayIndicator] = useState(false);
    const [isPlaying, setIsPlaying] = useState(false);
    const [autoplayFailed, setAutoplayFailed] = useState(false);

    // A muted preview must not interrupt a song.
    useEffect(() => {
      if (isPlaying && !muted && ref.current) claimPlayback(ref.current);
    }, [isPlaying, muted]);
    // The overlay marks a video that came up paused; once the viewer has toggled playback
    // themselves, the control bar is the indicator.
    const [userToggled, setUserToggled] = useState(false);
    // hide the audio control for videos with no audio track. Detected reactively from
    // the video's load/play events (hasAudio populates as metadata/decoded bytes become available).
    const [hasAudioState, setHasAudioState] = useState(false);
    const isFullscreen = useSyncExternalStore(
      subscribeFullscreen,
      getFullscreenSnapshot,
      getFullscreenServerSnapshot
    );
    // The store is document-wide; fullscreen is requested on containerRef, so narrow it to
    // this player before acting on it.
    const isSelfFullscreen =
      isFullscreen && !!containerRef.current && document.fullscreenElement === containerRef.current;
    const [volume, setVolume] = useLocalStorage({
      key: GLOBAL_VOLUME_KEY,
      // Not tied to `muted`: Mantine saves the default on mount, and a silent preview saving 0 muted
      // every other player on the page.
      defaultValue: 0.5,
    });

    // Re-sync muted when the forcing prop flips or the persisted volume resolves to 0 (volume
    // hydrates from localStorage after mount). Render-phase adjust replaces a prop-sync effect;
    // `video.muted` follows via the JSX `muted={muted}` binding, so no imperative write is needed.
    // Does not clobber a manual "mute but remember level" (muted=true while volume>0).
    const shouldForceMute = initialMuted || volume === 0;
    const [lastForceMute, setLastForceMute] = useState(shouldForceMute);
    if (lastForceMute !== shouldForceMute) {
      setLastForceMute(shouldForceMute);
      setMuted(shouldForceMute);
    }

    useImperativeHandle(forwardedRef, () => ({
      stop: () => {
        if (ref.current) {
          if (resumeId) recordVideoPosition(resumeId, ref.current.currentTime);
          ref.current.pause();
          ref.current.currentTime = 0;
        }
      },
    }));

    // mantine useTimeout auto-clears on unmount, so the indicator timer needs no cleanup effect.
    const { start: startHideIndicator, clear: clearHideIndicator } = useTimeout(
      () => setShowPlayIndicator(false),
      500
    );

    const handleTogglePlayPause = useCallback(() => {
      if (controls && !html5Controls && ref.current) {
        if (ref.current.paused) {
          ref.current.play();
        } else {
          ref.current.pause();
        }

        setUserToggled(true);
        setShowPlayIndicator(true);
        // clear() then start() restarts the hide timer on rapid re-toggles.
        clearHideIndicator();
        startHideIndicator();
      }
    }, [controls, html5Controls, startHideIndicator, clearHideIndicator]);

    const handleToggleFullscreen = useCallback(() => {
      const container = containerRef.current;
      if (!container) return;

      if (document.fullscreenElement) {
        document.exitFullscreen();
      } else if (typeof container.requestFullscreen === 'function') {
        container.requestFullscreen().catch((err: Error) => {
          console.error(`Error attempting to enable fullscreen mode: ${err.message}`);
        });
      } else {
        // iPhone Safari has no element fullscreen; only the video itself can go fullscreen.
        (ref.current as WebkitVideoElement | null)?.webkitEnterFullscreen?.();
      }
    }, []);

    const detectAudio = useCallback(() => {
      const video = ref.current;
      if (!video) return;
      // hasAudio() is monotonic per element (decoded byte count only grows, track list is stable),
      // so re-running it across load/play events lets the control appear once audio is confirmed.
      setHasAudioState(hasAudio(video));
    }, []);

    const markVideoReady = useCallback(() => {
      if (!ref.current) return;
      setLoaded(true);
      detectAudio();
    }, [detectAudio]);

    const handleLoadedData = useCallback(
      (e: React.SyntheticEvent<HTMLVideoElement>) => {
        onLoadedData?.(e);
        // Opacity is now driven declaratively by `loaded` (see the <video> style prop).
        markVideoReady();
      },
      [onLoadedData, markVideoReady]
    );

    const handleToggleMuted = useCallback(() => {
      const video = ref.current;
      if (!video) return;

      const nextMuted = !video.muted;
      video.muted = nextMuted;
      // Muting keeps the persisted level (the slider shows 0 via the muted-aware binding below).
      // Unmuting restores it — bumped off 0 so there's actually something to hear.
      if (!nextMuted) {
        const restored = volume > 0 ? volume : 0.5;
        video.volume = restored;
        setVolume(restored);
      }
      setMuted(nextMuted);
      onMutedChange?.(nextMuted);
    }, [onMutedChange, setVolume, volume]);

    // Set by the first tap: from then on the viewport never starts it; only the viewer does.
    const [tapped, setTapped] = useState(false);
    const handleTapToPlay = useCallback(() => {
      const video = ref.current;
      if (!video) return;
      setTapped(true);
      if (!video.paused && !video.muted) {
        video.pause();
        return;
      }
      // Taken over from a hover preview too, so the pointer leaving no longer stops it.
      viewerStartedRef.current = true;
      if (video.muted) handleToggleMuted();
      // Some iOS Safari versions return undefined from play() instead of a promise.
      if (video.paused) video.play()?.catch(() => setAutoplayFailed(true));
    }, [handleToggleMuted]);

    const handleVolumeChange = useCallback(
      (value: number) => {
        const video = ref.current;
        if (!video) return;

        video.volume = value;
        // Raising the slider must also unmute, otherwise scrubbing does nothing audible.
        const nextMuted = value === 0;
        video.muted = nextMuted;
        setVolume(value);
        setMuted(nextMuted);
        // Notify parent so the external mute toggle stays in sync when the slider crosses 0.
        onMutedChange?.(nextMuted);
      },
      [onMutedChange, setVolume]
    );

    const showCustomControls = loaded && controls && !html5Controls;
    // Navigating post -> image detail mounts a second player for the same media, so playback
    // position is carried across. Only real players qualify; silent looping previews in feeds
    // have nothing meaningful to resume.
    const resumeId = imageId && (controls || html5Controls) ? imageId : undefined;
    // Drag-to-add is for control-less previews. Any controls (custom or native) take over pointer
    // interaction — disable drag so scrubbing/volume don't get hijacked into a video drag.
    const draggableEnabled = !!imageId && !controls && !html5Controls;

    const { url: videoUrl } = useEdgeUrl(src, { ...options, anim: true });
    const { url: coverUrl } = useEdgeUrl(thumbnailUrl ?? src, {
      width: options?.width,
      // A `thumbnailUrl` poster is an image uuid, so `useEdgeUrl`'s video rule misses it.
      optimized: true,
      skip: thumbnailUrl ? undefined : options?.skip,
      anim: thumbnailUrl ? undefined : false,
      transcode: thumbnailUrl ? undefined : true,
      original: thumbnailUrl ? undefined : false,
    });

    // The <video> is server-rendered and starts loading before hydration; a cached file can fire
    // every load event (and `playing`) before React attaches its listeners — Firefox does this
    // routinely on reload. Those events are never replayed, so read the element's state on attach.
    // `key={videoUrl}` attaches a fresh element for a new source, so per-element state starts over.
    const setVideoRef = useCallback(
      (video: HTMLVideoElement | null) => {
        ref.current = video;
        if (!video) return;
        setLoaded(false);
        setHasAudioState(false);
        setAutoplayFailed(false);
        setUserToggled(false);
        if (video.readyState >= HTMLMediaElement.HAVE_METADATA) markVideoReady();
        setIsPlaying(!video.paused);
      },
      [markVideoReady]
    );

    // Releases a removed <video>'s media resources now rather than at GC. Passive cleanup runs
    // after React detaches the element, so isConnected skips StrictMode's simulated unmount.
    useEffect(() => {
      const video = ref.current;
      if (!video) return;
      return () => {
        if (video.isConnected) return;
        video.pause();
        video.querySelectorAll('source').forEach((source) => source.remove());
        video.load();
      };
    }, [videoUrl]);

    // `.volume` has no attribute, and React only sets the muted *attribute* (the initial default),
    // not the live `.muted` property, so both are pushed imperatively. The element mirroring state
    // is also what lets onVolumeChange tell a native-controls change apart from these writes.
    // A 0 level is stored as muted instead.
    useEffect(() => {
      const video = ref.current;
      if (!video) return;
      video.muted = muted;
      if (volume > 0) video.volume = volume;
    }, [muted, volume, videoUrl]);

    const node = useScrollAreaRef();

    // ensure that video only plays when it is in the current view/dialog
    // Not a depth captured at mount: a player that mounts under an already-open dialog (the page
    // behind the image detail remounts on a remix click) would take that depth as its own.
    const isCurrentStack = useIsFrontLayer();

    const [canPlay, setCanPlay] = useState(false);
    const isPreview = !controls && !html5Controls;
    // Held across re-runs of the observer effect below: `loaded` flips after the slot is granted,
    // and releasing then would hand the slot on while this preview keeps playing.
    const slotRef = useRef<(() => void) | undefined>(undefined);
    const releaseSlot = () => {
      slotRef.current?.();
      slotRef.current = undefined;
    };
    useEffect(() => releaseSlot, [videoUrl]);

    useEffect(() => {
      const videoElem = ref.current;
      if (!videoElem || !options?.anim || autoPlay) return releaseSlot();
      let dwell: ReturnType<typeof setTimeout> | undefined;
      const observer = new IntersectionObserver(
        (entries) => {
          // One callback can carry several entries for this element, oldest first; a fast scroll
          // past it delivers [in view, out of view], and only the last is where it is now.
          const { intersectionRatio } = entries[entries.length - 1];
          clearTimeout(dwell);
          const inView = intersectionRatio >= threshold;
          // Holding a slot (granted or still queued) and still in view, e.g. a ratio crossing: keep it.
          if (inView && isPreview && slotRef.current) return;
          releaseSlot();
          if (!inView || !isPreview) return setCanPlay(inView);
          // Every play() fetches the file and opens a decoder; a fast scroll through a feed of
          // video covers would start each one it passes, so only one the viewer stops on plays.
          dwell = setTimeout(() => {
            slotRef.current = previewBudget.request(
              intersectionRatio,
              () => setCanPlay(true),
              () => setCanPlay(false)
            );
          }, PREVIEW_PLAY_DWELL_MS);
        },
        { root: node?.current, threshold: [threshold, 1 - threshold] }
      );
      observer.observe(videoElem);
      return () => {
        clearTimeout(dwell);
        observer.unobserve(videoElem);
        observer.disconnect();
      };
    }, [threshold, options?.anim, loaded, autoPlay, isPreview]);

    usePreviewHealth(ref, isPreview && !!options?.anim && !autoPlay && canPlay, videoUrl);

    useEffect(() => {
      const videoElem = ref.current;
      if (!videoElem) return;
      // Coming back into view must not restart a tapped video: it would start with sound.
      // Leaving view pauses it through keepPlaying.
      if (tapped) {
        if (standby || !isCurrentStack) videoElem.pause();
        return;
      }
      if (!standby && isCurrentStack && (canPlay || autoPlay)) {
        // Coming back from the detail dialog, this element is still paused where it was left;
        // the other player kept the position moving.
        const resumeAt = resumeId ? getVideoPosition(resumeId) : undefined;
        if (resumeAt !== undefined && Math.abs(resumeAt - videoElem.currentTime) > 0.5) {
          videoElem.currentTime = resumeAt;
        }
        // Some iOS Safari versions return undefined from play() instead of a promise.
        videoElem.play()?.catch(() => {
          // Autoplay failed, user interaction required
          setAutoplayFailed(true);
        });
      } else if (standby || !isCurrentStack || !isSelfFullscreen) {
        // Fullscreen moves the element to the top layer, so it stops intersecting the
        // observer's scroll-area root and canPlay goes false. Pausing on that would stop
        // the video the moment it is maximized.
        videoElem.pause();
      }
    }, [canPlay, isCurrentStack, standby, autoPlay, isSelfFullscreen, resumeId, videoUrl, tapped]);

    // A play the hover timer started is a preview; any other play is the viewer's.
    const hoverStartedRef = useRef(false);
    const viewerStartedRef = useRef(false);
    const { start: handleMouseEnter, clear } = useTimeout(
      (e: [React.MouseEvent<HTMLVideoElement>]) => {
        hoverStartedRef.current = true;
        (e[0].target as HTMLVideoElement).play();
      },
      1000
    );

    const handleMouseLeave: MouseEventHandler<HTMLVideoElement> = (e) => {
      clear();
      hoverStartedRef.current = false;
      if (keepPlaying && viewerStartedRef.current) return;
      e.currentTarget.pause();
    };

    // The in-view observer above only runs for anim videos; a kept-playing video still has to
    // stop when it leaves the screen.
    useEffect(() => {
      const videoElem = ref.current;
      if (!keepPlaying || !videoElem) return;
      const observer = new IntersectionObserver((entries) => {
        if (!entries[entries.length - 1].isIntersecting && !videoElem.paused) videoElem.pause();
      });
      observer.observe(videoElem);
      return () => observer.disconnect();
    }, [keepPlaying, loaded]);

    // Dark translucent buttons + white icons so the controls stay legible over bright media.
    const controlButtonClass = 'z-10 border-0 !bg-black/50 !text-white hover:!bg-black/70';

    const defaultPlayer = (
      // extra div wrapper to prevent positioning errors of parent components that make their child absolute
      <div
        ref={containerRef}
        {...wrapperProps}
        onClick={(e) => {
          // The post page wraps the media in a link, and fullscreen only repaints — clicks still
          // bubble there and would route away mid-playback. preventDefault is needed alongside
          // stopPropagation: the link's own handler is what suppresses the native navigation.
          if (isSelfFullscreen) {
            e.preventDefault();
            e.stopPropagation();
          }
          wrapperProps?.onClick?.(e);
        }}
        className={clsx(
          styles.iosScroll,
          props.controlsList?.includes('nofullscreen') && styles.noFullscreenButton,
          wrapperProps?.className ? wrapperProps?.className : 'h-full',
          'relative flex flex-col items-center justify-center overflow-hidden'
        )}
      >
        {priority && !disablePoster && coverUrl && (
          // A body `<link rel="preload">` is valid and the preload scanner reads it from the HTML.
          <link {...POSTER_PRELOAD_ATTRIBUTES} href={coverUrl} />
        )}
        <video
          key={videoUrl}
          ref={setVideoRef}
          // Drag is only enabled when no controls are shown (see draggableEnabled), so scrubbing/
          // volume on custom or native controls can never get hijacked into a video drag.
          draggable={draggableEnabled}
          onDragStart={
            draggableEnabled
              ? (e) => {
                  setMediaDragData(e.dataTransfer, {
                    url: videoUrl,
                    mediaId: imageId,
                    type: 'video',
                  });
                }
              : undefined
          }
          className={clsx(`block cursor-pointer ${contain ? 'h-full' : 'h-auto'}`)}
          muted={muted}
          style={{
            ...style,
            // Safari won't render full size without an explicit width ¯\_(ツ)_/¯ -Manuel
            ...(IN_SAFARI ? { width: '100%' } : {}),
            // fadeIn videos start transparent (the .fadeIn class supplies the transition) and
            // reveal once loaded — declarative replacement for the old imperative opacity writes.
            ...(fadeIn ? { opacity: loaded ? 1 : 0 } : {}),
          }}
          onLoadedMetadata={(e) => {
            markVideoReady();
            const resumeAt = resumeId ? getVideoPosition(resumeId) : undefined;
            // Skip a position at the very end — that should start over, not resume a finished video.
            if (resumeAt !== undefined && resumeAt < e.currentTarget.duration - 0.5) {
              e.currentTarget.currentTime = resumeAt;
            }
          }}
          onTimeUpdate={
            resumeId ? (e) => recordVideoPosition(resumeId, e.currentTarget.currentTime) : undefined
          }
          onLoadedData={handleLoadedData}
          onCanPlay={markVideoReady}
          onLoad={onLoad}
          controls={html5Controls}
          onClick={tapToPlay ? handleTapToPlay : handleTogglePlayPause}
          onPlaying={() => {
            setIsPlaying(true);
            setAutoplayFailed(false);
            detectAudio();
          }}
          onPlay={() => {
            setIsPlaying(true);
            viewerStartedRef.current = !hoverStartedRef.current;
          }}
          onPause={() => {
            setIsPlaying(false);
            viewerStartedRef.current = false;
            hoverStartedRef.current = false;
          }}
          onVolumeChange={(e) => {
            // Native controls own the element's volume/mute here (custom slider/toggle update state
            // directly, so forwarding them would double-fire). Mirror BOTH volume and muted from the
            // element — deriving muted from volume alone fights the native mute button, which mutes
            // while keeping volume > 0.
            if (!html5Controls) return;
            const video = e.currentTarget;
            const nextMuted = video.muted || video.volume === 0;
            const volumeMoved = volume > 0 && Math.abs(video.volume - volume) > 0.001;
            // Our own muted/volume syncs also fire this event; only a user change leaves the element
            // out of step with state.
            if (nextMuted === muted && !volumeMoved) return;
            if (video.volume > 0) setVolume(video.volume);
            setMuted(nextMuted);
            onMutedChange?.(nextMuted);
          }}
          playsInline
          onMouseOver={!options?.anim && hoverPlay ? handleMouseEnter : undefined}
          onMouseLeave={!options?.anim && hoverPlay ? handleMouseLeave : undefined}
          // Not the caller's `autoPlay`: React creates this element during render, and the browser
          // autoplays the element of a discarded render, detached and audible. Only the play effect
          // (committed players) may start it.
          autoPlay={autoPlay === undefined && !!(options?.anim && disablePoster)}
          loop
          poster={!disablePoster ? coverUrl : undefined}
          disablePictureInPicture
          preload={IN_SAFARI ? 'auto' : controls && !html5Controls ? 'metadata' : 'none'}
          onError={onError}
          {...props}
        >
          {!disableWebm && <source src={videoUrl?.replace('.mp4', '.webm')} type="video/webm" />}
          <source src={videoUrl} type="video/mp4" />
        </video>
        {(autoplayFailed ||
          (!html5Controls &&
            !isPlaying &&
            (showCustomControls ? !userToggled : !options?.anim))) && (
          <IconPlayerPlayFilled
            className={clsx(styles.playButton, 'pointer-events-none z-10 absolute-center')}
          />
        )}
        {showCustomControls && (
          <div className={styles.controls}>
            <LegacyActionIcon
              onClick={handleTogglePlayPause}
              className={controlButtonClass}
              variant="light"
              size="lg"
              radius="xl"
            >
              {isPlaying ? <IconPlayerPauseFilled size={16} /> : <IconPlayerPlayFilled size={16} />}
            </LegacyActionIcon>
            <div className="flex flex-nowrap gap-4">
              {hasAudioState && (
                <HoverCard
                  position="top"
                  offset={2}
                  openDelay={0}
                  closeDelay={100}
                  withinPortal={false}
                >
                  <HoverCard.Target>
                    <LegacyActionIcon
                      onClick={handleToggleMuted}
                      className={controlButtonClass}
                      variant="light"
                      size="lg"
                      radius="xl"
                    >
                      {muted || volume === 0 ? (
                        <IconVolumeOff size={16} />
                      ) : (
                        <IconVolume size={16} />
                      )}
                    </LegacyActionIcon>
                  </HoverCard.Target>
                  <HoverCard.Dropdown
                    className={styles.volumeDropdown}
                    onPointerDown={(e) => e.stopPropagation()}
                    onMouseDown={(e) => e.stopPropagation()}
                  >
                    <input
                      type="range"
                      aria-label="Volume"
                      aria-orientation="vertical"
                      className={styles.volumeSlider}
                      min="0"
                      max="1"
                      step="0.05"
                      value={muted ? 0 : volume}
                      onChange={(e) => handleVolumeChange(e.currentTarget.valueAsNumber)}
                    />
                  </HoverCard.Dropdown>
                </HoverCard>
              )}
              <LegacyActionIcon
                onClick={handleToggleFullscreen}
                className={controlButtonClass}
                variant="light"
                size="lg"
                radius="xl"
              >
                {isFullscreen ? <IconMinimize size={16} /> : <IconMaximize size={16} />}
              </LegacyActionIcon>
            </div>
          </div>
        )}
        {showPlayIndicator && (
          <ThemeIcon className={styles.playIndicator} size={64} radius="xl" color="dark">
            {!isPlaying ? <IconPlayerPauseFilled /> : <IconPlayerPlayFilled />}
          </ThemeIcon>
        )}
      </div>
    );

    if (youtubeVideoId) {
      return (
        <YoutubeEmbed className="block size-full" style={style} videoId={youtubeVideoId} autoPlay />
      );
    }

    if (vimeoVideoId) {
      return (
        <VimeoEmbed
          className="block size-full"
          style={style}
          videoId={vimeoVideoId}
          autoplay
          fallbackContent={defaultPlayer}
        />
      );
    }

    return defaultPlayer;
  }
);

EdgeVideo.displayName = 'EdgeVideo';

// Using `any` here because mozHasAudio, webkitAudioDecodedByteCount, and audioTracks are not
// standardized on the HTMLVideoElement type
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const hasAudio = (video: any): boolean => {
  return (
    video.mozHasAudio ||
    Boolean(video.webkitAudioDecodedByteCount) ||
    Boolean(video.audioTracks && video.audioTracks.length)
  );
};
