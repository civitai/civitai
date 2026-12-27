import {
  AudioBufferSink,
  AudioBufferSource,
  BufferTarget,
  CanvasSource,
  Mp4OutputFormat,
  Output,
  WebMOutputFormat,
} from 'mediabunny';
import { afterEach, beforeAll, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../../test/component-setup';
import { claimPlayback } from '~/components/Audio/exclusive-playback';
import { EdgeVideo } from '~/components/EdgeMedia/EdgeVideo';
import { SeamlessLoopEngine } from '~/components/EdgeMedia/seamless-loop/seamless-loop-engine';
import { SequentialReader } from '~/components/EdgeMedia/seamless-loop/sequential-reader';

// A full URL passes through `useEdgeUrl` unchanged; the test serves it.
const URL_ = 'https://media.test/loop.webm';
const FPS = 10;
const SECONDS = 1;

/**
 * A 1 s clip encoded here, VP9 + Opus in WebM, since the CI Chromium has no H.264/AAC: ten frames
 * of different colours, and a tone.
 */
async function makeClip() {
  const canvas = new OffscreenCanvas(64, 64);
  const g = canvas.getContext('2d');
  if (!g) throw new Error('no 2d context');
  const output = new Output({ format: new WebMOutputFormat(), target: new BufferTarget() });
  const video = new CanvasSource(canvas, { codec: 'vp9', bitrate: 200_000 });
  const audio = new AudioBufferSource({ codec: 'opus', bitrate: 64_000 });
  output.addVideoTrack(video, { frameRate: FPS });
  output.addAudioTrack(audio);
  await output.start();
  for (let i = 0; i < SECONDS * FPS; i++) {
    g.fillStyle = `hsl(${i * 36} 80% 50%)`;
    g.fillRect(0, 0, 64, 64);
    await video.add(i / FPS, 1 / FPS);
  }
  const sampleRate = 48_000;
  const tone = new AudioBuffer({ length: sampleRate * SECONDS, numberOfChannels: 1, sampleRate });
  tone
    .getChannelData(0)
    .forEach((_, i, data) => (data[i] = 0.2 * Math.sin((2 * Math.PI * 440 * i) / sampleRate)));
  await audio.add(tone);
  await output.finalize();
  const buffer = output.target.buffer;
  if (!buffer) throw new Error('no output');
  return new Uint8Array(buffer);
}

/** `seconds` of picture only at `fps`, each frame a different colour; or one frame, rotated. */
async function makePicture({
  fps,
  seconds,
  width = 64,
  height = 64,
  rotation,
  paint,
}: {
  fps: number;
  seconds: number;
  width?: number;
  height?: number;
  rotation?: 90;
  paint?: (g: OffscreenCanvasRenderingContext2D) => void;
}) {
  const canvas = new OffscreenCanvas(width, height);
  const g = canvas.getContext('2d');
  if (!g) throw new Error('no 2d context');
  // MP4, which records a rotation; WebM doesn't.
  const output = new Output({
    format: rotation ? new Mp4OutputFormat() : new WebMOutputFormat(),
    target: new BufferTarget(),
  });
  const video = new CanvasSource(canvas, { codec: 'vp9', bitrate: 200_000 });
  output.addVideoTrack(video, { frameRate: fps, rotation });
  await output.start();
  for (let i = 0; i < seconds * fps; i++) {
    g.fillStyle = `hsl(${(i * 360) / (seconds * fps)} 80% 50%)`;
    g.fillRect(0, 0, width, height);
    paint?.(g);
    await video.add(i / fps, 1 / fps);
  }
  await output.finalize();
  const buffer = output.target.buffer;
  if (!buffer) throw new Error('no output');
  return new Uint8Array(buffer);
}

let clip: Uint8Array;

/** The network for `url`: byte ranges of `file`, as the CDN serves them. */
function serve(file: Uint8Array, url = URL_) {
  const real = globalThis.fetch;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) !== url) return real(input, init);
    const range = /bytes=(\d+)-(\d*)/.exec(new Headers(init?.headers).get('Range') ?? '');
    const start = range ? Number(range[1]) : 0;
    const end = range?.[2] ? Number(range[2]) + 1 : file.byteLength;
    return new Response(file.slice(start, end), {
      status: range ? 206 : 200,
      headers: { 'Content-Length': String(end - start) },
    });
  });
}

/** CI's run doesn't build public/workers, so the worklet's source is served in its place. */
function serveWorklet() {
  const addModule = AudioWorklet.prototype.addModule;
  vi.spyOn(AudioWorklet.prototype, 'addModule').mockImplementation(function (
    this: AudioWorklet,
    url: string | URL,
    options?: WorkletOptions
  ) {
    const source = String(url).includes('seamless-audio.worklet')
      ? '/src/workers/seamless-audio.worklet.ts'
      : url;
    return addModule.call(this, source, options);
  });
}

/** Sound needs a gesture on the page first. */
async function allowSound() {
  const gesture = document.body.appendChild(document.createElement('button'));
  await userEvent.click(gesture);
  gesture.remove();
}

/** Each read of the audio yields its first decoded buffer `ms` late, as a slow decoder or link does. */
function holdFirstAudio(ms: number) {
  const buffers = AudioBufferSink.prototype.buffers;
  vi.spyOn(AudioBufferSink.prototype, 'buffers').mockImplementation(async function* (
    this: AudioBufferSink,
    ...args: Parameters<AudioBufferSink['buffers']>
  ) {
    let first = true;
    for await (const buffer of buffers.apply(this, args)) {
      if (first) await new Promise((r) => setTimeout(r, ms));
      first = false;
      yield buffer;
    }
  });
}

/** Records when each frame is drawn into `canvas` (or any player canvas), and its timestamp. */
function recordDraws(canvas?: HTMLCanvasElement) {
  const draws: { at: number; ts: number; canvas: HTMLCanvasElement | OffscreenCanvas }[] = [];
  const texImage2D = WebGL2RenderingContext.prototype.texImage2D as (...a: unknown[]) => void;
  vi.spyOn(WebGL2RenderingContext.prototype, 'texImage2D').mockImplementation(function (
    this: WebGL2RenderingContext,
    ...args: unknown[]
  ) {
    const frame = args[5];
    if ((!canvas || this.canvas === canvas) && frame instanceof VideoFrame)
      draws.push({ at: performance.now(), ts: frame.timestamp / 1e6, canvas: this.canvas });
    texImage2D.apply(this, args);
  });
  return draws;
}

const player = (size = clip.byteLength, url = URL_) => (
  <EdgeVideo src={url} controls autoPlay seamlessLoop={{ size }} imageId={1} />
);

beforeAll(async () => {
  clip = await makeClip();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  sessionStorage.clear();
});

describe('the seamless loop player in EdgeVideo', () => {
  test('loops: it draws more frames than one pass holds', async () => {
    serve(clip);
    const draws = recordDraws();
    renderWithProviders(player());
    const canvas = await vi.waitFor(
      () => {
        const found = document.querySelector('canvas');
        if (!found) throw new Error('no canvas yet');
        return found;
      },
      { timeout: 10_000 }
    );
    await vi.waitFor(
      () => {
        expect(draws.filter((d) => d.canvas === canvas).length).toBeGreaterThan(SECONDS * FPS);
      },
      { timeout: 10_000, interval: 100 }
    );
    expect(document.querySelector('video:not([data-seamless-proxy])')).toBeNull();
  });

  test('the picture is the proxy <video>: a menu Play reaches the player and leaves it unloaded', async () => {
    serve(clip);
    renderWithProviders(player());
    const pause = await vi.waitFor(
      () => {
        const button = document.querySelector<HTMLButtonElement>('button[aria-label="Pause"]');
        if (!button) throw new Error('not playing yet');
        return button;
      },
      { timeout: 10_000 }
    );
    const canvas = document.querySelector('canvas');
    if (!canvas) throw new Error('no canvas');
    // A hit test only sees what is in the viewport.
    canvas.scrollIntoView({ block: 'center', inline: 'center' });
    const box = canvas.getBoundingClientRect();
    const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    expect(hit).toBeInstanceOf(HTMLVideoElement);
    const proxy = hit as HTMLVideoElement;
    expect(proxy.hasAttribute('data-seamless-proxy')).toBe(true);
    expect(proxy.getAttribute('src')).toBe(URL_);

    await userEvent.click(pause);
    await vi.waitFor(() =>
      expect(document.querySelector('button[aria-label="Play"]')).not.toBeNull()
    );

    // What the browser's menu does: play the element itself.
    void proxy.play().catch(() => undefined);
    await vi.waitFor(() =>
      expect(document.querySelector('button[aria-label="Pause"]')).not.toBeNull()
    );
    await vi.waitFor(() => expect(proxy.getAttribute('src')).toBe(URL_));
    expect(proxy.paused).toBe(true);
    expect(proxy.readyState).toBe(HTMLMediaElement.HAVE_NOTHING);
    // A pause alone either holds data or sits loading at readyState 0.
    expect(proxy.networkState).not.toBe(HTMLMediaElement.NETWORK_LOADING);
  });

  test('the menu’s Show Controls keeps the bar up until its Hide Controls', async () => {
    serve(clip);
    renderWithProviders(player());
    const seek = await vi.waitFor(
      () => {
        const input = document.querySelector('input[aria-label="Seek"]');
        if (!input || !document.querySelector('button[aria-label="Pause"]'))
          throw new Error('not playing yet');
        return input;
      },
      { timeout: 10_000 }
    );
    const bar = seek.closest('.inset-x-0');
    const proxy = document.querySelector<HTMLVideoElement>('video[data-seamless-proxy]');
    if (!bar || !proxy) throw new Error('no bar or proxy');
    // What Safari's menu does: its title reads `controls` as it opens, and its item flips it.
    const chooseControlsItem = () => {
      proxy.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      const title = proxy.controls ? 'Hide Controls' : 'Show Controls';
      proxy.controls = !proxy.controls;
      return title;
    };

    expect(chooseControlsItem()).toBe('Show Controls');
    await vi.waitFor(() => expect(proxy.controls).toBe(false));
    // Longer than the bar waits for a still mouse.
    await new Promise((r) => setTimeout(r, 3000));
    expect(bar.classList.contains('opacity-0')).toBe(false);

    expect(chooseControlsItem()).toBe('Hide Controls');
    await vi.waitFor(() => expect(bar.classList.contains('opacity-0')).toBe(true), {
      timeout: 5000,
    });
    expect(proxy.controls).toBe(false);
  });

  test('the menu’s Full Screen does nothing while the menu stays the video’s', async () => {
    serve(clip);
    renderWithProviders(player());
    await vi.waitFor(
      () => {
        if (!document.querySelector('button[aria-label="Pause"]'))
          throw new Error('not playing yet');
      },
      { timeout: 10_000 }
    );
    const proxy = document.querySelector<HTMLVideoElement>('video[data-seamless-proxy]');
    if (!proxy) throw new Error('no proxy');
    proxy.scrollIntoView({ block: 'center', inline: 'center' });
    const before = proxy.getBoundingClientRect().toJSON();
    const x = before.left + before.width / 2;
    const y = before.top + before.height / 2;
    const changes: (Element | null)[] = [];
    const onChange = () => changes.push(document.fullscreenElement);
    document.addEventListener('fullscreenchange', onChange);
    onTestFinished(() => document.removeEventListener('fullscreenchange', onChange));

    proxy.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: x, clientY: y })
    );
    // WebKit hit-tests where the menu opened, after the event, to find what it is for.
    expect(document.elementFromPoint(x, y)).toBe(proxy);
    expect(proxy.getBoundingClientRect().toJSON()).toEqual(before);
    // The menu's Full Screen: the element itself, from a gesture that leaves the pointer still.
    let entered: Promise<boolean> | undefined;
    document.addEventListener(
      'keydown',
      () =>
        (entered = proxy.requestFullscreen().then(
          () => true,
          () => false
        )),
      { once: true }
    );
    await userEvent.keyboard('a');
    expect(await entered).toBe(false);

    // A move where the pointer already is (WebKit's, on a layout change) isn't the menu closing.
    document.dispatchEvent(new PointerEvent('pointermove', { clientX: x, clientY: y }));
    expect(proxy.matches(':popover-open')).toBe(true);
    document.dispatchEvent(new PointerEvent('pointermove', { clientX: x + 5, clientY: y }));
    expect(proxy.matches(':popover-open')).toBe(false);
    expect(proxy.getBoundingClientRect().toJSON()).toEqual(before);
    expect(changes).toEqual([]);
  });

  test('one sound at a time: unmuting the player pauses a song, and a song pauses the player', async () => {
    serve(clip);
    serveWorklet();
    await allowSound();
    const song = { isConnected: true, paused: false, pause: vi.fn() };
    claimPlayback(song);
    renderWithProviders(player());
    const unmute = await vi.waitFor(
      () => {
        const button = document.querySelector<HTMLButtonElement>('button[aria-label="Unmute"]');
        if (!button || !document.querySelector('button[aria-label="Pause"]'))
          throw new Error('not playing yet');
        return button;
      },
      { timeout: 10_000 }
    );
    expect(song.pause).not.toHaveBeenCalled();

    // Not a pointer click: the bar stops taking them once it hides during playback.
    unmute.click();
    await vi.waitFor(() => expect(song.pause).toHaveBeenCalled());

    claimPlayback({ isConnected: true, paused: false, pause: vi.fn() });
    await vi.waitFor(() =>
      expect(document.querySelector('button[aria-label="Play"]')).not.toBeNull()
    );
  });

  test('a clip without sound plays for a viewer who unmuted an earlier one', async () => {
    const url = 'https://media.test/silent.webm';
    const silent = await makePicture({ fps: FPS, seconds: SECONDS });
    serve(silent, url);
    const draws = recordDraws();
    renderWithProviders(
      <EdgeVideo
        src={url}
        controls
        autoPlay
        muted={false}
        seamlessLoop={{ size: silent.byteLength }}
        imageId={1}
      />
    );
    await vi.waitFor(() => expect(draws.length).toBeGreaterThan(SECONDS * FPS), {
      timeout: 10_000,
      interval: 100,
    });
    expect(document.querySelector('button[aria-label="Pause"]')).not.toBeNull();
  });

  test('falls back to today’s <video loop> when the file can’t be decoded', async () => {
    // Its own URL: the page keeps a downloaded file per URL, and the clip's is still there.
    const url = 'https://media.test/garbage.webm';
    const garbage = new Uint8Array(clip.byteLength).fill(7);
    serve(garbage, url);
    renderWithProviders(player(garbage.byteLength, url));
    // The tab remembers the fallback for its session, then renders today's element.
    await vi.waitFor(() => expect(sessionStorage.getItem('seamless-loop-fallback')).toBe('true'), {
      timeout: 12_000,
    });
    await vi.waitFor(() => {
      expect(document.querySelector('canvas')).toBeNull();
      expect(document.querySelector('video')?.loop).toBe(true);
    });
    expect(document.querySelector('[data-seamless-proxy]')).toBeNull();
  }, 20_000);

  test('a browser without WebGL 2 gets today’s element', async () => {
    serve(clip);
    const getContext = HTMLCanvasElement.prototype.getContext as (...a: unknown[]) => unknown;
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (
      this: HTMLCanvasElement,
      ...args: unknown[]
    ) {
      return args[0] === 'webgl2' ? null : getContext.apply(this, args);
    } as typeof HTMLCanvasElement.prototype.getContext);
    renderWithProviders(player());
    await vi.waitFor(() => expect(sessionStorage.getItem('seamless-loop-fallback')).toBe('true'), {
      timeout: 12_000,
    });
    await vi.waitFor(() => {
      expect(document.querySelector('canvas')).toBeNull();
      expect(document.querySelector('video')?.loop).toBe(true);
    });
  });

  test('a lost WebGL context hands the clip to today’s element', async () => {
    serve(clip);
    renderWithProviders(player());
    await vi.waitFor(
      () => {
        if (!document.querySelector('button[aria-label="Pause"]'))
          throw new Error('not playing yet');
      },
      { timeout: 10_000 }
    );
    const canvas = document.querySelector('canvas');
    if (!canvas) throw new Error('no canvas');
    canvas.getContext('webgl2')?.getExtension('WEBGL_lose_context')?.loseContext();
    await vi.waitFor(() => expect(sessionStorage.getItem('seamless-loop-fallback')).toBe('true'));
    await vi.waitFor(() =>
      expect(
        document.querySelector<HTMLVideoElement>('video:not([data-seamless-proxy])')?.loop
      ).toBe(true)
    );
  });

  test('a player disposed while its file opens leaves no audio context open', async () => {
    serve(clip);
    const contexts: AudioContext[] = [];
    vi.stubGlobal(
      'AudioContext',
      class extends AudioContext {
        constructor(options?: AudioContextOptions) {
          super(options);
          contexts.push(this);
        }
      }
    );
    const engine = new SeamlessLoopEngine(
      new SequentialReader(URL_, clip.byteLength),
      document.createElement('canvas'),
      () => undefined,
      () => undefined,
      { muted: false, volume: 1 }
    );
    const opening = engine.open();
    // The slide is gone before the file has opened, as when a viewer moves straight on.
    engine.dispose();
    await opening;
    expect(contexts.map((c) => c.state).filter((state) => state !== 'closed')).toEqual([]);
  });

  test('a canvas whose player was disposed plays a new one, as React’s development double mount does', async () => {
    serve(clip);
    const canvas = document.createElement('canvas');
    const make = (onFallback: () => void) =>
      new SeamlessLoopEngine(
        new SequentialReader(URL_, clip.byteLength),
        canvas,
        () => undefined,
        onFallback,
        { muted: true, volume: 1 }
      );
    make(() => undefined).dispose();
    const draws = recordDraws(canvas);
    let fellBack = false;
    const engine = make(() => (fellBack = true));
    await engine.play();
    await vi.waitFor(() => expect(draws.length).toBeGreaterThan(5), { timeout: 10_000 });
    engine.dispose();
    expect(fellBack).toBe(false);
  });

  test('an unmuted start keeps its clock held until the audio is queued', async () => {
    serve(clip);
    serveWorklet();
    await allowSound();
    // Audio that arrives no faster than it plays, as on a link close to the file's bitrate.
    holdFirstAudio(300);
    let startedAt: number | undefined;
    const engine: SeamlessLoopEngine = new SeamlessLoopEngine(
      new SequentialReader(URL_, clip.byteLength),
      document.createElement('canvas'),
      (event) => {
        if (event === 'playing') startedAt ??= engine.currentTime;
      },
      () => undefined,
      { muted: false, volume: 1 }
    );
    await engine.play();
    await vi.waitFor(() => expect(startedAt).toBeDefined(), { timeout: 10_000 });
    engine.dispose();
    // A clock that ran while it waited starts wherever it had got to, with that much sound lost.
    expect(startedAt).toBeLessThan(0.1);
  });

  test('an unmute during playback joins the sound without a stall', async () => {
    serve(clip);
    serveWorklet();
    await allowSound();
    // A decoder slower to warm up than the player's 25 ms check, which then runs before any audio
    // is queued.
    holdFirstAudio(30);
    const events: string[] = [];
    const engine = new SeamlessLoopEngine(
      new SequentialReader(URL_, clip.byteLength),
      document.createElement('canvas'),
      (event) => events.push(event),
      () => undefined,
      { muted: true, volume: 1 }
    );
    await engine.play();
    await vi.waitFor(() => expect(events).toContain('playing'), { timeout: 10_000 });
    await new Promise((r) => setTimeout(r, 300));
    const unmutedAt = events.length;
    engine.setMuted(false);
    await new Promise((r) => setTimeout(r, 1500));
    engine.dispose();
    // A stall holds the picture, as a media element's `waiting` does.
    expect(events.slice(unmutedAt)).not.toContain('waiting');
  });

  test('an unmute keeps the picture moving when the audio context is slow to make', async () => {
    serve(clip);
    serveWorklet();
    await allowSound();
    vi.stubGlobal(
      'AudioContext',
      class extends AudioContext {
        constructor(options?: AudioContextOptions) {
          super(options);
          // Chrome's constructor holds the main thread for tens of ms.
          const until = performance.now() + 250;
          while (performance.now() < until);
        }
      }
    );
    const canvas = document.createElement('canvas');
    const draws = recordDraws(canvas);
    let playing = false;
    const engine = new SeamlessLoopEngine(
      new SequentialReader(URL_, clip.byteLength),
      canvas,
      (event) => (playing ||= event === 'playing'),
      () => undefined,
      { muted: true, volume: 1 }
    );
    await engine.play();
    await vi.waitFor(() => expect(playing).toBe(true), { timeout: 10_000 });
    await new Promise((r) => setTimeout(r, 300));
    const unmutedAt = performance.now();
    engine.setMuted(false);
    await new Promise((r) => setTimeout(r, 1000));
    engine.dispose();
    const after = draws.filter((d) => d.at > unmutedAt - 150).map((d) => d.at);
    const longest = Math.max(...after.slice(1).map((at, i) => at - after[i]));
    // A 10 fps clip draws every 100 ms; the constructor in the click holds the picture for 250.
    expect(longest).toBeLessThan(200);
  });

  test('an output clock that jumps skips at most one frame in 2 s', async () => {
    serve(clip);
    serveWorklet();
    await allowSound();
    // The estimate of what is heard steps 0.2 s back and forth, as Firefox's jumps by up to 0.12 s.
    vi.spyOn(AudioContext.prototype, 'getOutputTimestamp').mockImplementation(function (
      this: AudioContext
    ) {
      const late = Math.floor(performance.now() / 300) % 2 ? 0.2 : 0;
      return { contextTime: this.currentTime - late, performanceTime: performance.now() };
    });
    const canvas = document.createElement('canvas');
    const draws = recordDraws(canvas);
    let playing = false;
    const engine = new SeamlessLoopEngine(
      new SequentialReader(URL_, clip.byteLength),
      canvas,
      (event) => (playing ||= event === 'playing'),
      () => undefined,
      { muted: false, volume: 1 }
    );
    await engine.play();
    await vi.waitFor(() => expect(playing).toBe(true), { timeout: 10_000 });
    const from = performance.now() + 300;
    await new Promise((r) => setTimeout(r, 2300));
    engine.dispose();
    const shown = draws.filter((d) => d.at > from).map((d) => Math.round(d.ts * FPS));
    const steps = shown.slice(1).map((f, i) => (f - shown[i] + SECONDS * FPS) % (SECONDS * FPS));
    // Followed raw, each step forward skips a frame.
    expect(steps.filter((step) => step !== 1).length).toBeLessThanOrEqual(1);
  });

  test('at the screen’s own frame rate every frame is shown in turn, however late each callback runs', async () => {
    // 60 fps on a 60 Hz screen, as 10 on 10 here: this browser draws WebGL in software, under 60 a
    // second, and on Windows its timers fire up to 16 ms late, which must stay within a vsync.
    const fps = 10;
    const url = 'https://media.test/matched.webm';
    const matched = await makePicture({ fps, seconds: 1 });
    serve(matched, url);
    const canvas = document.createElement('canvas');
    const draws = recordDraws(canvas);
    let playing = false;
    const engine = new SeamlessLoopEngine(
      new SequentialReader(url, matched.byteLength),
      canvas,
      (event) => (playing ||= event === 'playing'),
      () => undefined,
      { muted: true, volume: 1 }
    );
    await engine.play();
    await vi.waitFor(() => expect(playing).toBe(true), { timeout: 10_000 });

    // Vsyncs once a frame, placed so each frame comes due a fifth of the way to the next vsync.
    // Callbacks run 2 ms and 80% of a vsync late in turn, either side of that, as on a busy page.
    const period = 1000 / fps;
    const first = performance.now() - engine.currentTime * 1000 - period / 5;
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      const n = Math.floor((performance.now() - first) / period) + 1;
      const vsync = first + n * period;
      const delay = Math.max(0, vsync + (n % 2 ? 0.8 * period : 2) - performance.now());
      return setTimeout(() => callback(vsync), delay) as unknown as number;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id));
    const from = performance.now() + 2 * period;
    await new Promise((r) => setTimeout(r, 2 * period + 1600));
    engine.dispose();
    const shown = draws.filter((d) => d.at > from).map((d) => Math.round(d.ts * fps));
    const steps = shown.slice(1).map((f, i) => (f - shown[i] + fps) % fps);
    expect(shown.length).toBeGreaterThan(fps);
    // Picked by when the callback runs, a late callback finds two frames due and skips one.
    expect(steps.filter((step) => step !== 1)).toEqual([]);
  });

  test('a video stored rotated is drawn upright', async () => {
    const url = 'https://media.test/rotated.mp4';
    // Stored 64×32, red on the left and blue on the right, to be shown turned 90° clockwise.
    const rotated = await makePicture({
      fps: 10,
      seconds: 1,
      width: 64,
      height: 32,
      rotation: 90,
      paint: (g) => {
        g.fillStyle = 'rgb(255 0 0)';
        g.fillRect(0, 0, 32, 32);
        g.fillStyle = 'rgb(0 0 255)';
        g.fillRect(32, 0, 32, 32);
      },
    });
    serve(rotated, url);
    const canvas = document.createElement('canvas');
    const pixels: number[][] = [];
    const drawArrays = WebGL2RenderingContext.prototype.drawArrays;
    vi.spyOn(WebGL2RenderingContext.prototype, 'drawArrays').mockImplementation(function (
      this: WebGL2RenderingContext,
      ...args: Parameters<WebGL2RenderingContext['drawArrays']>
    ) {
      drawArrays.apply(this, args);
      if (this.canvas !== canvas || pixels.length) return;
      // Rows count from the bottom: the top two points, then the bottom two.
      for (const [x, y] of [
        [8, 56],
        [24, 56],
        [8, 8],
        [24, 8],
      ]) {
        const pixel = new Uint8Array(4);
        this.readPixels(x, y, 1, 1, this.RGBA, this.UNSIGNED_BYTE, pixel);
        pixels.push([...pixel]);
      }
    });
    const engine = new SeamlessLoopEngine(
      new SequentialReader(url, rotated.byteLength),
      canvas,
      () => undefined,
      () => undefined,
      { muted: true, volume: 1 }
    );
    await engine.open();
    await vi.waitFor(() => expect(pixels).toHaveLength(4), { timeout: 10_000 });
    engine.dispose();
    expect([canvas.width, canvas.height]).toEqual([32, 64]);
    const colour = ([r, , b]: number[]) =>
      r > 200 && b < 60 ? 'red' : b > 200 && r < 60 ? 'blue' : '?';
    // Turned clockwise, the frame's left side is the picture's top.
    expect(pixels.map(colour)).toEqual(['red', 'red', 'blue', 'blue']);
  });

  test('back from a hidden tab with sound on, the first frame drawn is the clock’s', async () => {
    serve(clip);
    serveWorklet();
    await allowSound();
    const canvas = document.createElement('canvas');
    const drawn = recordDraws(canvas);
    let playing = false;
    const engine = new SeamlessLoopEngine(
      new SequentialReader(URL_, clip.byteLength),
      canvas,
      (event) => (playing ||= event === 'playing'),
      () => undefined,
      { muted: false, volume: 1 }
    );
    await engine.play();
    await vi.waitFor(() => expect(playing).toBe(true), { timeout: 10_000 });

    // Hidden, as a background tab: no animation frames.
    const frame = window.requestAnimationFrame.bind(window);
    let held: FrameRequestCallback | undefined;
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      held = callback;
      return 0;
    });
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    await new Promise((r) => setTimeout(r, 1200));
    const before = drawn.length;
    visibility.mockRestore();
    vi.stubGlobal('requestAnimationFrame', frame);
    const clock = engine.currentTime;
    if (held) frame(held);
    await vi.waitFor(() => expect(drawn.length).toBeGreaterThan(before), { timeout: 3000 });
    engine.dispose();
    // A resync from a stale queue first draws the frame it restarted at, 0.3 s ahead of the clock.
    const ahead = ((drawn[before].ts - clock + SECONDS * 1.5) % SECONDS) - SECONDS / 2;
    expect(Math.abs(ahead)).toBeLessThan(0.15);
  });

  test('a browser without VideoDecoder gets today’s element, and it autoplays', async () => {
    serve(clip);
    vi.stubGlobal('VideoDecoder', undefined);
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    renderWithProviders(player());
    await vi.waitFor(() => expect(document.querySelector('video')).not.toBeNull());
    expect(document.querySelector('canvas')).toBeNull();
    expect(document.querySelector('[data-seamless-proxy]')).toBeNull();
    // The element attaches a render after mount, once the player choice settles; it still plays.
    await vi.waitFor(() => expect(play).toHaveBeenCalled());
  });

  test('today’s element, chosen after an earlier fallback, lets go of its file when removed', async () => {
    sessionStorage.setItem('seamless-loop-fallback', 'true');
    const view = await renderWithProviders(player());
    const video = await vi.waitFor(() => {
      const found = document.querySelector('video');
      if (!found) throw new Error('no video yet');
      return found;
    });
    expect(video.querySelectorAll('source').length).toBeGreaterThan(0);

    await view.unmount();

    expect(video.querySelectorAll('source')).toHaveLength(0);
  });

  test('a video without the opt-in, as on post pages, gets today’s element', async () => {
    renderWithProviders(<EdgeVideo src={URL_} controls autoPlay imageId={1} />);
    await vi.waitFor(() => expect(document.querySelector('video')).not.toBeNull());
    expect(document.querySelector('canvas')).toBeNull();
    expect(document.querySelector('[data-seamless-proxy]')).toBeNull();
  });
});
