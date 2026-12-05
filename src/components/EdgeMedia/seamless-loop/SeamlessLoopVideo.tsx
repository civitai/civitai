import type { CSSProperties, DragEventHandler } from 'react';
import { useEffect, useLayoutEffect, useRef } from 'react';
import { acquireReader } from '~/components/EdgeMedia/seamless-loop/input-registry';
import {
  registerProxyHandle,
  SeamlessVideoHandle,
} from '~/components/EdgeMedia/seamless-loop/seamless-handle';
import type { EngineEvent } from '~/components/EdgeMedia/seamless-loop/seamless-loop-engine';
import { SeamlessLoopEngine } from '~/components/EdgeMedia/seamless-loop/seamless-loop-engine';
import {
  reportSeamlessFallback,
  reportSeamlessStart,
} from '~/components/EdgeMedia/seamless-loop/seamless-telemetry';

export type SeamlessLoopVideoProps = {
  url: string;
  /** The stored `metadata.size`: the download's buffer, and the length the response must have. */
  size: number;
  muted: boolean;
  volume: number;
  /**
   * Firefox greys out the menu's Play/Pause, Mute, Speed, Show Controls and Full Screen for a video
   * in its error state, and its save items still use `src`. A credentialed request meets the CDN's
   * `Access-Control-Allow-Origin: *` redirect, which a browser must refuse, so the proxy settles in
   * that state after one empty request. Chrome's save items break in it, so it is Firefox-only.
   */
  errorStateProxy: boolean;
  className?: string;
  style?: CSSProperties;
  draggable?: boolean;
  onDragStart?: DragEventHandler<HTMLVideoElement>;
  onClick?: () => void;
  onHandle: (handle: SeamlessVideoHandle | null) => void;
  onMediaEvent: (event: EngineEvent, handle: SeamlessVideoHandle) => void;
  /** Today's element takes over, at the player's position. */
  onFallback: (positionS: number) => void;
  /** The control bar is pinned: the menu offers Hide Controls. */
  controlsPinned: boolean;
  /** The menu's Mute or Unmute, on browsers whose menu offers it on the proxy. */
  onMenuMuted: (muted: boolean) => void;
  /** The menu's Show Controls (pinned) or Hide Controls. */
  onMenuControls: (pinned: boolean) => void;
};

/**
 * The picture is drawn on a canvas; over it lies an invisible `<video>` of the same file (the
 * proxy), so right-clicking opens the browser's own video menu and its save items act on the real
 * file. The proxy never plays the file: menu actions are handed to the player or undone.
 */
export function SeamlessLoopVideo({
  url,
  size,
  muted,
  volume,
  errorStateProxy,
  controlsPinned,
  className,
  style,
  draggable,
  onDragStart,
  onClick,
  ...callbacks
}: SeamlessLoopVideoProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const proxyRef = useRef<HTMLVideoElement>(null);
  const handleRef = useRef<SeamlessVideoHandle | null>(null);
  const callbacksRef = useRef(callbacks);
  callbacksRef.current = callbacks;
  const pinnedRef = useRef(controlsPinned);
  pinnedRef.current = controlsPinned;
  // Read once per file: later changes go through the handle, as they would to a media element.
  const initial = useRef({ muted, volume });

  useEffect(() => {
    const canvas = canvasRef.current;
    const proxy = proxyRef.current;
    if (!canvas || !proxy) return;
    const handle = new SeamlessVideoHandle(canvas, initial.current.muted, initial.current.volume);
    const { reader, release } = acquireReader(url, size);
    let started = false;
    const engine = new SeamlessLoopEngine(
      reader,
      canvas,
      (event) => {
        if (event === 'playing' && !started && handle.engine) {
          started = true;
          reportSeamlessStart(handle.engine.timings);
        }
        handle.dispatchEvent(new Event(event));
        callbacksRef.current.onMediaEvent(event, handle);
      },
      (fallback) => {
        reportSeamlessFallback(fallback.reason);
        callbacksRef.current.onFallback(handle.currentTime);
      },
      initial.current
    );
    handle.engine = engine;
    handleRef.current = handle;
    const unregister = registerProxyHandle(proxy, handle);
    callbacksRef.current.onHandle(handle);
    return () => {
      callbacksRef.current.onHandle(null);
      handleRef.current = null;
      unregister();
      engine.dispose();
      release();
    };
  }, [url, size]);

  // The proxy sits exactly on the picture, so overlays measuring it get the picture's box.
  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    const proxy = proxyRef.current;
    if (!canvas || !proxy) return;
    const place = () => {
      proxy.style.left = `${canvas.offsetLeft}px`;
      proxy.style.top = `${canvas.offsetTop}px`;
      proxy.style.width = `${canvas.offsetWidth}px`;
      proxy.style.height = `${canvas.offsetHeight}px`;
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(canvas);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const proxy = proxyRef.current;
    if (proxy && proxy.muted !== muted) proxy.muted = muted;
  }, [muted]);

  useEffect(() => {
    const proxy = proxyRef.current;
    if (!proxy) return;

    let errorState = errorStateProxy;
    const setSource = () => {
      if (errorState) {
        proxy.crossOrigin = 'use-credentials';
        proxy.preload = 'metadata';
      } else {
        proxy.removeAttribute('crossorigin');
        proxy.preload = 'none';
      }
      proxy.src = url;
    };
    // `play()` overrides `preload="none"` and starts a download that `pause()` and `load()` don't
    // stop (up to a full copy of the file). Emptying the element does; `src` comes back in a later
    // task, so the menu still names the file.
    const empty = () => {
      proxy.pause();
      proxy.removeAttribute('src');
      proxy.load();
      setTimeout(setSource, 0);
    };
    const onPlay = () => {
      empty();
      const handle = handleRef.current;
      if (handle?.paused) void handle.play().catch(() => undefined);
    };
    const onLoaded = () => {
      if (!errorState) return;
      errorState = false;
      empty();
      // The CDN let the credentialed request through, so the menu items are back.
      reportSeamlessFallback('proxy-loaded');
    };
    const onVolumeChange = () => {
      const handle = handleRef.current;
      if (handle && proxy.muted !== handle.muted) callbacksRef.current.onMenuMuted(proxy.muted);
    };
    const onRateChange = () => {
      // A change of speed would change the audio's pitch.
      if (proxy.playbackRate !== 1) proxy.playbackRate = 1;
    };
    const onFullscreenChange = () => {
      // Should the menu's Full Screen get through (below): the proxy is an empty <video>, and the
      // bar's button is the player's full screen.
      if (document.fullscreenElement === proxy) void document.exitFullscreen();
    };
    // The menu titles Show or Hide Controls from `controls`, and its choice writes it. The bar is the
    // controls, so the attribute is there only while a menu is open: otherwise the browser's own
    // controls would be live, unseen, on the picture (Safari's include a full-screen button).
    let menuPinned: boolean | null = null;
    const writeControls = (on: boolean) => {
      if (proxy.controls === on) return;
      proxy.controls = on;
      attributes.takeRecords();
    };
    // Safari's menu Full Screen can't be greyed out, but an open popover can't go full screen. While a
    // menu is open the proxy is one, held where it was: WebKit hit-tests again after this event to
    // find what the menu is for.
    let menuAt: { x: number; y: number; style: string } | null = null;
    const onContextMenu = (event: MouseEvent) => {
      menuPinned = pinnedRef.current;
      writeControls(menuPinned);
      if (menuAt) return;
      const box = proxy.getBoundingClientRect();
      menuAt = { x: event.clientX, y: event.clientY, style: proxy.style.cssText };
      Object.assign(proxy.style, {
        position: 'fixed',
        left: `${box.left}px`,
        top: `${box.top}px`,
        margin: '0',
        border: '0',
        padding: '0',
      });
      proxy.popover = 'manual';
      proxy.showPopover();
      // Capture: ahead of the browser's controls, live in the proxy while `controls` is set.
      document.addEventListener('pointermove', onMenuClosed, true);
      document.addEventListener('pointerdown', onMenuClosed, true);
    };
    const onMenuClosed = (event?: PointerEvent) => {
      if (!menuAt) return;
      // WebKit sends a move where the pointer already is when the page's layout changes.
      if (event?.type === 'pointermove' && event.clientX === menuAt.x && event.clientY === menuAt.y)
        return;
      document.removeEventListener('pointermove', onMenuClosed, true);
      document.removeEventListener('pointerdown', onMenuClosed, true);
      writeControls(false);
      proxy.hidePopover();
      proxy.removeAttribute('popover');
      proxy.style.cssText = menuAt.style;
      menuAt = null;
    };
    const attributes = new MutationObserver((changes) => {
      for (const change of changes) {
        if (change.attributeName === 'controls') {
          // The item flips what its menu showed, whatever has since become of the attribute.
          const pinned = menuPinned === null ? proxy.controls : !menuPinned;
          menuPinned = null;
          writeControls(false);
          callbacksRef.current.onMenuControls(pinned);
        }
        if (change.attributeName === 'loop') handleRef.current?.engine?.setLoop(proxy.loop);
      }
    });

    setSource();
    proxy.addEventListener('play', onPlay);
    proxy.addEventListener('loadedmetadata', onLoaded);
    proxy.addEventListener('progress', onLoaded);
    proxy.addEventListener('volumechange', onVolumeChange);
    proxy.addEventListener('ratechange', onRateChange);
    proxy.addEventListener('fullscreenchange', onFullscreenChange);
    proxy.addEventListener('contextmenu', onContextMenu);
    attributes.observe(proxy, { attributes: true, attributeFilter: ['controls', 'loop'] });
    return () => {
      proxy.removeEventListener('play', onPlay);
      proxy.removeEventListener('loadedmetadata', onLoaded);
      proxy.removeEventListener('progress', onLoaded);
      proxy.removeEventListener('volumechange', onVolumeChange);
      proxy.removeEventListener('ratechange', onRateChange);
      proxy.removeEventListener('fullscreenchange', onFullscreenChange);
      proxy.removeEventListener('contextmenu', onContextMenu);
      onMenuClosed();
      attributes.disconnect();
      writeControls(false);
      proxy.removeAttribute('src');
      proxy.load();
    };
  }, [url, errorStateProxy]);

  return (
    <>
      <canvas ref={canvasRef} aria-hidden className={className} style={style} />
      <video
        ref={proxyRef}
        data-seamless-proxy=""
        // Inline, not classes: the proxy covering the picture is what the menu and the overlays rely on.
        style={{ position: 'absolute', opacity: 0, cursor: 'pointer', maxWidth: 'none' }}
        loop
        playsInline
        disablePictureInPicture
        draggable={draggable}
        onDragStart={onDragStart}
        onClick={onClick}
      />
    </>
  );
}
