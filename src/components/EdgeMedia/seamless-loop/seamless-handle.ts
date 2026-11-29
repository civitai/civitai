import type { SeamlessLoopEngine } from '~/components/EdgeMedia/seamless-loop/seamless-loop-engine';

/**
 * The player as a media element, for the code that drives today's `<video>`: `EdgeVideo`'s
 * controls, play effect and resume store, and the sticker clock. It reads and sets the engine's
 * state; `element` is the canvas it draws on, for observers that need a node.
 */
export class SeamlessVideoHandle extends EventTarget {
  engine: SeamlessLoopEngine | null = null;

  constructor(
    readonly element: HTMLElement,
    private wantMuted: boolean,
    private wantVolume: number
  ) {
    super();
  }

  get paused() {
    return this.engine?.paused ?? true;
  }

  play(): Promise<void> {
    return this.engine
      ? this.engine.play()
      : Promise.reject(new DOMException('Not ready', 'AbortError'));
  }

  pause() {
    this.engine?.pause();
  }

  get muted() {
    return this.engine?.isMuted ?? this.wantMuted;
  }

  set muted(muted: boolean) {
    this.wantMuted = muted;
    this.engine?.setMuted(muted);
  }

  get volume() {
    return this.engine?.level ?? this.wantVolume;
  }

  set volume(volume: number) {
    this.wantVolume = volume;
    this.engine?.setVolume(volume);
  }

  get currentTime() {
    return this.engine?.currentTime ?? 0;
  }

  set currentTime(time: number) {
    void this.engine?.seek(time);
  }

  get duration() {
    return this.engine?.duration ?? NaN;
  }

  /** `HAVE_ENOUGH_DATA` once a frame is decoded, `HAVE_METADATA` once the file is open. */
  get readyState() {
    if (this.engine?.ready) return 4;
    return Number.isFinite(this.duration) ? 1 : 0;
  }

  get videoWidth() {
    return this.engine?.videoSize.width ?? 0;
  }

  get videoHeight() {
    return this.engine?.videoSize.height ?? 0;
  }

  /** Read by `EdgeVideo`'s `hasAudio`, which shows the mute control only for clips with sound. */
  get audioTracks() {
    return { length: this.engine?.hasAudio ? 1 : 0 };
  }
}

const byProxy = new WeakMap<Element, SeamlessVideoHandle>();

export function registerProxyHandle(proxy: Element, handle: SeamlessVideoHandle) {
  byProxy.set(proxy, handle);
  return () => {
    if (byProxy.get(proxy) === handle) byProxy.delete(proxy);
  };
}

/**
 * The player behind a `<video data-seamless-proxy>`, for overlays that find the media in the DOM:
 * the proxy has the picture's box, but its own `currentTime` never moves.
 */
export function seamlessHandleOf(element: Element | null) {
  return element ? byProxy.get(element) ?? null : null;
}
