import type * as Mediabunny from 'mediabunny';
import type { SeamlessAudioStats } from '~/components/EdgeMedia/seamless-loop/audio-schedule';
import {
  ChunkMerger,
  placeAudioFrame,
  SEAMLESS_AUDIO_PROCESSOR,
} from '~/components/EdgeMedia/seamless-loop/audio-schedule';
import type { SequentialReader } from '~/components/EdgeMedia/seamless-loop/sequential-reader';
import {
  HttpError,
  SizeMismatchError,
} from '~/components/EdgeMedia/seamless-loop/sequential-reader';
import { VideoRenderer } from '~/components/EdgeMedia/seamless-loop/video-renderer';
import { workerUrl } from '~/utils/worker-url';

type MB = typeof Mediabunny;

let mediabunny: Promise<MB> | undefined;
/** The demuxer and decoders, a chunk of its own; the detail view prefetches it for a video. */
export const loadMediabunny = () => (mediabunny ??= import('mediabunny'));

export type FallbackReason =
  | 'import'
  | 'deadline'
  | 'eligibility'
  | 'read'
  | 'size'
  | 'decode'
  | 'watchdog'
  | 'context-lost'
  | 'proxy-loaded';

export class SeamlessFallback extends Error {
  name = 'SeamlessFallback';
  constructor(readonly reason: FallbackReason, message: string) {
    super(message);
  }
}

export type EngineEvent =
  | 'loadedmetadata'
  | 'loadeddata'
  | 'canplay'
  | 'play'
  | 'playing'
  | 'pause'
  | 'waiting'
  | 'timeupdate'
  | 'seeked'
  | 'volumechange'
  | 'ended';

const OPEN_DEADLINE_MS = 10_000;
/** How far ahead of the clock audio is posted to the worklet. */
const AUDIO_AHEAD_S = 1.5;
/** Audio queued before the clock starts, and before it resumes after a stall. */
const START_AHEAD_S = 0.3;
const RESUME_AHEAD_S = 0.8;
/** The clock holds when less than this is queued: a stall, as a media element waits. */
const STALL_BELOW_S = 0.15;
/** After an unmute, how far past the clock the audio joins. */
const UNMUTE_JOIN_S = 0.15;
/**
 * The picture follows the browser's estimate of the audio being heard, which jumps by tens of ms
 * (Firefox throughout, Chrome as a context starts). It runs at real-time speed and closes the gap
 * to the estimate with a time constant, at no more than a fraction of real time; a gap larger than
 * the snap is a jump the picture takes at once.
 */
const PICTURE_SLEW = 0.05;
const PICTURE_TAU_S = 0.5;
const PICTURE_SNAP_S = 0.25;
/** Back from a hidden tab, a queued frame this far behind the clock means the pump is stale. */
const STALE_FRAME_S = 0.5;
const RESYNC_AHEAD_S = 0.3;
const WATCHDOG_MS = 3000;
const AAC_FRAME = 1024;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A decoded frame waiting for its time; its decoder memory is released once drawn or dropped. */
type QueuedFrame = { t: number; sample: Mediabunny.VideoSample; pass: number };

/**
 * A looping player that schedules every audio sample and video frame on one clock, so the end of
 * the clip runs straight into its start. Audio leaves through an AudioWorklet at exact context
 * frames (`src/workers/seamless-audio.worklet.ts`); video is drawn into `canvas` as the clock
 * reaches each frame. Muted, the clock is `performance.now()` and no audio is decoded.
 *
 * Positions are seconds since pass 0 began; pass n starts at n·D, D being the shorter track's end.
 */
export class SeamlessLoopEngine {
  private loop = true;

  private mb!: MB;
  private input: Mediabunny.Input | null = null;
  private videoTrack!: Mediabunny.InputVideoTrack;
  private audioTrack: Mediabunny.InputAudioTrack | null = null;
  private videoSink!: Mediabunny.VideoSampleSink;
  private audioSink: Mediabunny.AudioBufferSink | null = null;
  private opened: Promise<void> | null = null;
  private disposed = false;
  private D = 0;
  private frameS = 0;
  private audioFirst = 0;

  private ctx: AudioContext | null = null;
  private audioReady: Promise<void> | null = null;
  private gain: GainNode | null = null;
  private output: AudioWorkletNode | null = null;
  private sampleRate = 0;
  private muted: boolean;
  private volume: number;

  private mode: 'muted' | 'audio';
  private perf0: number | null = null;
  private frozenAt: number | null = 0;
  private ctxT0: number | null = null;
  private picture: { perf: number; t: number } | null = null;
  private holding = true;
  private switching = false;
  private userPaused = true;
  private started = false;
  private afterSeek = false;
  private ended = false;
  private holdSince = 0;
  /** Set by `play`, cleared by `pause`: a pause while the file is still opening wins. */
  private wantPlaying = false;
  private videoPumpDone = false;
  private audioPumpDone = false;

  private queue: QueuedFrame[] = [];
  private wake: (() => void) | null = null;
  private videoGen = 0;
  private audioGen = 0;
  private scheduledUntil = 0;
  /** The context time an unmute's audio joins at: silence before it is planned, not a stall. */
  private audioJoinAt: number | null = null;
  private lastPass = 0;
  private lastDrawAt = 0;
  private lastResync = 0;
  private resyncUntil = 0;
  private lastTimeUpdate = 0;
  private showNextFrame = false;
  private starvedFrames = 0;
  private frameRequest = 0;
  private monitor: ReturnType<typeof setInterval> | undefined;
  private statsTimer: ReturnType<typeof setInterval> | undefined;
  private readonly renderer: VideoRenderer | null;

  /** Milliseconds from `open` to the first frame drawn and to playing, for the start-up event. */
  readonly timings: { firstFrameMs?: number; playingMs?: number } = {};
  private openedAt = 0;

  constructor(
    private readonly reader: SequentialReader,
    private readonly canvas: HTMLCanvasElement,
    private readonly emit: (event: EngineEvent) => void,
    private readonly onFallback: (fallback: SeamlessFallback) => void,
    { muted, volume }: { muted: boolean; volume: number }
  ) {
    this.muted = muted;
    this.volume = volume;
    this.mode = muted ? 'muted' : 'audio';
    this.renderer = VideoRenderer.create(canvas);
    canvas.addEventListener('webglcontextlost', this.onContextLost);
  }

  // ---- The media-element-like surface the handle reads.

  get paused() {
    return this.userPaused;
  }
  get duration() {
    return this.D || NaN;
  }
  get currentTime() {
    const pos = this.position();
    if (!this.D) return 0;
    return Math.max(0, pos - Math.max(0, this.passOf(pos)) * this.D);
  }
  get isMuted() {
    return this.muted;
  }
  get level() {
    return this.volume;
  }
  get hasAudio() {
    return !!this.audioTrack;
  }
  get ready() {
    return this.started || this.queue.length > 0;
  }
  get videoSize() {
    return {
      width: this.videoTrack?.displayWidth ?? 0,
      height: this.videoTrack?.displayHeight ?? 0,
    };
  }

  /** Opens the file: the chunk, the container and the eligibility checks, within one deadline. */
  open() {
    this.opened ??= Promise.race([
      this.openInput(),
      sleep(OPEN_DEADLINE_MS).then(() => {
        throw new SeamlessFallback('deadline', 'Import and open took over 10 s');
      }),
    ]).catch((error) => {
      const fallback = toFallback(error);
      this.fail(fallback);
      throw fallback;
    });
    return this.opened;
  }

  private async openInput() {
    if (!this.renderer) throw new SeamlessFallback('eligibility', 'No WebGL 2');
    this.openedAt = performance.now();
    this.reader.start();
    this.mb = await loadMediabunny().catch((e: unknown) => {
      throw new SeamlessFallback('import', String(e));
    });
    const MB = this.mb;
    const reader = this.reader;
    this.input = new MB.Input({
      formats: [MB.MP4, MB.WEBM],
      source: new MB.CustomSource({
        getSize: () => reader.size,
        read: (start, end) => reader.read(start, end),
        maxCacheSize: 16 * 1024 * 1024,
      }),
    });
    const videoTracks = await this.input.getVideoTracks();
    const audioTracks = await this.input.getAudioTracks();
    if (videoTracks.length !== 1 || audioTracks.length > 1) {
      throw new SeamlessFallback(
        'eligibility',
        `${videoTracks.length} video, ${audioTracks.length} audio tracks`
      );
    }
    this.videoTrack = videoTracks[0];
    this.audioTrack = audioTracks[0] ?? null;
    if (!(await this.videoTrack.canDecode()))
      throw new SeamlessFallback('eligibility', 'Video codec');
    if (this.audioTrack && !(await this.audioTrack.canDecode())) {
      throw new SeamlessFallback('eligibility', 'Audio codec');
    }
    const videoEnd = await this.videoTrack.computeDuration();
    const audioEnd = this.audioTrack ? await this.audioTrack.computeDuration() : videoEnd;
    const frame = 1 / Math.max(1, (await this.videoTrack.computePacketStats(48)).averagePacketRate);
    // Uploads whose tracks end apart don't loop cleanly; they keep the media element.
    if (Math.abs(videoEnd - audioEnd) > frame + 1e-6) {
      throw new SeamlessFallback('eligibility', 'Track ends differ by more than a frame');
    }
    this.D = Math.min(videoEnd, audioEnd);
    this.frameS = frame;
    if (!Number.isFinite(this.D) || this.D < 0.25)
      throw new SeamlessFallback('eligibility', 'Loop under 0.25 s');
    this.audioFirst = this.audioTrack ? Math.min(0, await this.audioTrack.getFirstTimestamp()) : 0;
    // At the file's own resolution, as the media element decodes it; the browser scales the canvas.
    // The decoder's frames are drawn directly and released, so only the few queued ones are held.
    const width = this.videoTrack.displayWidth;
    const height = this.videoTrack.displayHeight;
    this.videoSink = new MB.VideoSampleSink(this.videoTrack);
    this.audioSink = this.audioTrack ? new MB.AudioBufferSink(this.audioTrack) : null;
    this.canvas.width = width;
    this.canvas.height = height;
    if (this.mode === 'audio') {
      await this.prepareAudio();
      await this.scheduleAudioStart();
    }
    // Disposed while opening: `dispose` has run, so nothing started from here would be stopped.
    if (this.disposed) return;
    this.monitor = setInterval(() => this.tick(), 25);
    void this.videoPump(0, 0);
    this.frameRequest = requestAnimationFrame(this.render);
    // Last, so a seek from its handler (the resume store) supersedes the pumps started above.
    this.emit('loadedmetadata');
  }

  /** Starts or resumes playback. Rejects as a media element does when sound isn't allowed yet. */
  async play() {
    if (this.disposed) return;
    this.wantPlaying = true;
    await this.open();
    if (this.mode === 'audio' && !(await this.contextRunning())) {
      throw new DOMException('Sound needs a user gesture first', 'NotAllowedError');
    }
    // That check resumed the context; a scheduled clock stays held until enough audio is queued.
    // An unscheduled one is suspended by `scheduleAudioStart`, which needs it running first.
    if (this.holding && this.ctxT0 !== null) await this.ctx?.suspend();
    await this.scheduleAudioStart();
    if (this.ended) {
      this.ended = false;
      await this.seek(0);
    }
    if (!this.wantPlaying || !this.userPaused) return;
    this.userPaused = false;
    this.emit('play');
    if (this.started) await this.releaseClock();
    else this.startWhenReady();
  }

  /** Loop unchecked: play to the end of this pass and stop there, to the sample. */
  setLoop(loop: boolean) {
    if (loop === this.loop) return;
    this.loop = loop;
    const ctx = this.ctx;
    if (!loop && this.mode === 'audio' && ctx && this.ctxT0 !== null && this.D) {
      const sr = this.sampleRate;
      const pass = Math.max(0, this.passOf(this.position()));
      const frame = Math.round(this.ctxT0 * sr) + (pass + 1) * Math.round(this.D * sr);
      this.output?.port.postMessage({ type: 'truncate', frame });
    }
    if (loop) {
      const pos = this.position();
      const n = Math.max(0, this.passOf(pos));
      // A pump that stopped at the end of its pass carries on; samples it re-posts match what is
      // already queued frame for frame.
      if (this.videoPumpDone) this.restartVideo(n, pos - n * this.D);
      if (this.audioPumpDone && this.mode === 'audio') void this.audioPump(pos);
    }
  }

  pause() {
    this.wantPlaying = false;
    if (this.userPaused) return;
    this.userPaused = true;
    void this.holdClock();
    this.emit('pause');
  }

  setMuted(muted: boolean) {
    if (muted === this.muted) return;
    this.muted = muted;
    if (!muted && this.mode === 'muted') void this.unmute();
    this.applyGain();
    this.emit('volumechange');
  }

  setVolume(volume: number) {
    this.volume = volume;
    this.applyGain();
    this.emit('volumechange');
  }

  /** Seeks within the loop, keeping the pass, so the loop points after it stay exact. */
  async seek(target: number) {
    if (!this.D || this.disposed) return;
    target = Math.min(Math.max(0, target), this.D - 0.001);
    const wasPaused = this.userPaused;
    this.userPaused = true;
    await this.holdClock();
    this.audioGen++;
    this.output?.port.postMessage({ type: 'clear' });
    this.scheduledUntil = 0;
    const n = Math.max(0, this.passOf(this.position()));
    const newPos = n * this.D + target;
    if (this.mode === 'muted') this.frozenAt = newPos;
    else if (this.ctx) this.ctxT0 = this.ctx.currentTime + 0.05 - newPos;
    this.restartVideo(n, target);
    this.showNextFrame = true;
    this.afterSeek = true;
    if (this.mode === 'audio') void this.audioPump(newPos);
    this.userPaused = wasPaused;
    this.emit('seeked');
    this.emit('timeupdate');
  }

  /** Stops for good: decoders, the audio context and the frame loop. The file stays with the registry. */
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.videoGen++;
    this.audioGen++;
    this.wake?.();
    clearInterval(this.monitor);
    clearInterval(this.statsTimer);
    cancelAnimationFrame(this.frameRequest);
    this.canvas.removeEventListener('webglcontextlost', this.onContextLost);
    this.renderer?.dispose();
    this.dropQueue();
    this.output?.disconnect();
    void this.ctx?.close();
    this.input?.dispose();
  }

  // ---- The clock.

  private passOf(pos: number) {
    return Math.floor(pos / this.D);
  }

  /** The context time being heard now: `getOutputTimestamp()` maps the output clock to the page's. */
  private audibleTime() {
    const ctx = this.ctx;
    if (!ctx) return 0;
    const ts = ctx.getOutputTimestamp?.();
    const estimate =
      ts?.contextTime !== undefined && ts.performanceTime
        ? ts.contextTime + (performance.now() - ts.performanceTime) / 1000
        : ctx.currentTime - (ctx.outputLatency || ctx.baseLatency || 0);
    return Math.min(estimate, ctx.currentTime);
  }

  /** The heard context time the picture shows: `audibleTime` with its jumps slewed out. */
  private pictureTime() {
    const raw = this.audibleTime();
    const running = this.ctx?.state === 'running';
    const now = performance.now();
    const last = this.picture;
    let t = raw;
    if (running && last) {
      const dt = (now - last.perf) / 1000;
      const predicted = last.t + dt;
      const gap = raw - predicted;
      const limit = PICTURE_SLEW * dt;
      const step = gap * (1 - Math.exp(-dt / PICTURE_TAU_S));
      t =
        Math.abs(gap) > PICTURE_SNAP_S ? raw : predicted + Math.max(-limit, Math.min(limit, step));
    }
    this.picture = running ? { perf: now, t } : null;
    return t;
  }

  private position() {
    if (this.mode === 'muted') {
      if (this.frozenAt !== null) return this.frozenAt;
      return this.perf0 === null ? 0 : (performance.now() - this.perf0) / 1000;
    }
    return this.ctxT0 === null ? 0 : this.pictureTime() - this.ctxT0;
  }

  private async holdClock() {
    if (this.holding || this.switching) return;
    this.holding = true;
    this.holdSince = performance.now();
    this.picture = null;
    if (this.mode === 'audio' && this.ctx) {
      this.switching = true;
      await this.ctx.suspend();
      this.switching = false;
    } else {
      this.frozenAt = this.position();
    }
  }

  private async releaseClock() {
    if (!this.holding || this.switching) return;
    if (this.mode === 'audio' && this.ctx) {
      this.switching = true;
      await this.ctx.resume();
      this.switching = false;
      this.picture = null;
    } else {
      const at = this.frozenAt ?? 0;
      this.perf0 = performance.now() - at * 1000;
      this.frozenAt = null;
    }
    this.holding = false;
    this.afterSeek = false;
    this.lastDrawAt = performance.now();
    if (!this.started) {
      this.started = true;
      this.timings.playingMs = Math.round(performance.now() - this.openedAt);
    }
    this.emit('playing');
  }

  private async contextRunning() {
    const ctx = this.ctx;
    if (!ctx) return false;
    if (ctx.state === 'running') return true;
    await Promise.race([ctx.resume().catch(() => undefined), sleep(300)]);
    // `resume` changes the state; TypeScript keeps the narrowing from before the await.
    return (ctx.state as AudioContextState) === 'running';
  }

  // ---- Audio.

  /** The audio context and its output, made once per player. */
  private prepareAudio() {
    return (this.audioReady ??= this.startAudio());
  }

  /**
   * A muted start makes its context before the clock runs rather than in the unmute's click: the
   * constructor holds the main thread for 70–100 ms in Chrome and Edge. It stays suspended until the
   * unmute; a page that has had a click makes it running.
   */
  private prepareAudioMuted() {
    if (this.audioReady || !this.audioTrack) return;
    let ready = this.prepareAudio();
    const ctx = this.ctx;
    if (ctx?.state === 'running') ready = Promise.all([ready, ctx.suspend()]).then(() => undefined);
    // A failure surfaces when the unmute awaits it.
    ready.catch(() => undefined);
    this.audioReady = ready;
  }

  private async startAudio() {
    const track = this.audioTrack;
    if (!track || this.ctx || this.disposed) return;
    // The context runs at the track's rate: every measurement ran that way.
    const ctx = new AudioContext({ sampleRate: track.sampleRate, latencyHint: 'playback' });
    this.ctx = ctx;
    this.sampleRate = ctx.sampleRate;
    await ctx.audioWorklet.addModule(workerUrl('seamless-audio.worklet.js'));
    if (this.disposed) return;
    this.output = new AudioWorkletNode(ctx, SEAMLESS_AUDIO_PROCESSOR, {
      numberOfInputs: 0,
      outputChannelCount: [track.numberOfChannels],
    });
    this.gain = ctx.createGain();
    this.output.connect(this.gain).connect(ctx.destination);
    this.applyGain();
    this.output.port.onmessage = ({ data }: MessageEvent<SeamlessAudioStats>) => {
      // Frames the worklet had to play as silence are a stall: hold, as when waiting on the network.
      if (data.starvedFrames > this.starvedFrames && !this.holding && this.started) {
        this.emit('waiting');
        void this.holdClock();
      }
      this.starvedFrames = data.starvedFrames;
    };
    this.statsTimer = setInterval(() => this.output?.port.postMessage({ type: 'stats' }), 1000);
  }

  /** An unmuted start's first schedule, once the context may run (autoplay, or the click after it). */
  private async scheduleAudioStart() {
    const ctx = this.ctx;
    if (this.mode !== 'audio' || !ctx || this.ctxT0 !== null) return;
    if (!(await this.contextRunning())) return;
    await ctx.suspend();
    this.ctxT0 = ctx.currentTime + 0.05;
    void this.audioPump(0);
  }

  /** Unmute: the picture follows the audio clock from now, anchored so nothing jumps. */
  private async unmute() {
    await this.open();
    if (this.mode !== 'muted') return;
    await this.prepareAudio().catch((e: unknown) => this.fail(toFallback(e)));
    const ctx = this.ctx;
    if (!ctx || !(await this.contextRunning())) return;
    const now = this.position();
    this.picture = null;
    this.ctxT0 = this.pictureTime() - now;
    // Audio joins a moment later at exactly the matching sample.
    this.audioJoinAt = this.ctxT0 + now + UNMUTE_JOIN_S;
    this.mode = 'audio';
    this.frozenAt = null;
    if (this.holding) await ctx.suspend();
    void this.audioPump(now + UNMUTE_JOIN_S);
  }

  private applyGain() {
    if (this.gain) this.gain.gain.value = this.muted ? 0 : this.volume;
  }

  private async audioPump(fromPos: number) {
    const sink = this.audioSink;
    const ctx = this.ctx;
    const output = this.output;
    if (!sink || !ctx || !output || this.ctxT0 === null) return;
    const gen = ++this.audioGen;
    const live = () => !this.disposed && gen === this.audioGen;
    this.audioPumpDone = false;
    const sr = this.sampleRate;
    const DS = Math.round(this.D * sr);
    const T0S = Math.round(this.ctxT0 * sr);
    const merger = new ChunkMerger(Math.round(0.5 * sr) + 8192);
    const post = (chunks: ReturnType<ChunkMerger['add']>) => {
      for (const chunk of chunks) {
        output.port.postMessage(
          { type: 'chunk', chunk },
          chunk.channels.map((c) => c.buffer)
        );
        this.scheduledUntil = Math.max(this.scheduledUntil, (chunk.start + chunk.length) / sr);
      }
    };
    try {
      for (let n = this.passOf(fromPos); live(); n++) {
        const passStart = T0S + n * DS;
        const into = n === this.passOf(fromPos) ? fromPos - n * this.D : 0;
        const minFrame = passStart + Math.max(0, Math.round(into * sr));
        // Mid-stream, decode from a little before the target so the decoder has warmed up.
        const fromTs = into > 0.05 ? into - (2 * AAC_FRAME) / sr : this.audioFirst;
        for await (const { buffer, timestamp } of sink.buffers(fromTs, this.D)) {
          if (!live()) return;
          const placed = placeAudioFrame({
            passStart,
            passLength: DS,
            minFrame,
            timestampFrames: Math.round(timestamp * sr),
            frameLength: Math.round(buffer.duration * sr),
          });
          if (!placed) continue;
          while (live() && placed.start / sr - ctx.currentTime > AUDIO_AHEAD_S) await sleep(50);
          if (!live()) return;
          const channels = Array.from({ length: buffer.numberOfChannels }, (_, c) =>
            buffer.getChannelData(c)
          );
          // Short chunks while little is queued (start, a seek, a stall), full ones after.
          const target = this.scheduledUntil - ctx.currentTime < 0.5 ? 0.1 : 0.5;
          post(
            merger.add(
              placed.start,
              channels,
              placed.offset,
              placed.length,
              Math.round(target * sr)
            )
          );
        }
        // With Loop unchecked, nothing past the end of this pass is scheduled.
        if (!this.loop) break;
      }
      const rest = merger.flush();
      if (rest && live()) post([rest]);
      if (live()) this.audioPumpDone = true;
    } catch (error) {
      if (live()) this.fail(toFallback(error));
    }
  }

  // ---- Video.

  private dropQueue() {
    for (const frame of this.queue) frame.sample.close();
    this.queue.length = 0;
  }

  private restartVideo(pass: number, into: number) {
    this.dropQueue();
    this.wake?.();
    this.wake = null;
    this.lastPass = pass;
    void this.videoPump(pass, into);
  }

  private async videoPump(fromPass: number, fromTs: number) {
    const gen = ++this.videoGen;
    const live = () => !this.disposed && gen === this.videoGen;
    this.videoPumpDone = false;
    try {
      for (let n = fromPass; live(); n++) {
        for await (const sample of this.videoSink.samples(n === fromPass ? fromTs : 0, this.D)) {
          if (!live()) {
            sample.close();
            return;
          }
          this.queue.push({ t: n * this.D + sample.timestamp, sample, pass: n });
          if (this.keepsUpHidden()) this.releasePassedFrames();
          while (live() && this.queue.length >= 3) await new Promise<void>((r) => (this.wake = r));
        }
        if (!this.loop) {
          this.videoPumpDone = true;
          return;
        }
      }
    } catch (error) {
      if (live()) this.fail(toFallback(error));
    }
  }

  private draw(frame: QueuedFrame) {
    this.renderer?.draw(frame.sample);
  }

  private readonly onContextLost = () =>
    this.fail(new SeamlessFallback('context-lost', 'The WebGL context was lost'));

  /**
   * A hidden tab gets no animation frames, but one playing sound keeps its timers. Frames are then
   * released undrawn as their time passes, so the decoder stays at the clock: the resync on return
   * decodes from the keyframe, the whole clip in a file with one keyframe.
   */
  private keepsUpHidden() {
    return (
      document.visibilityState === 'hidden' &&
      this.mode === 'audio' &&
      !this.muted &&
      this.volume > 0 &&
      this.started &&
      !this.holding &&
      !this.userPaused
    );
  }

  private releasePassedFrames() {
    const pos = this.position();
    let released = false;
    while (this.queue.length && this.queue[0].t <= pos) {
      this.queue.shift()?.sample.close();
      released = true;
    }
    if (!released) return;
    this.lastDrawAt = performance.now();
    this.wake?.();
    this.wake = null;
  }

  private readonly render = (vsync: number) => {
    if (this.disposed) return;
    this.frameRequest = requestAnimationFrame(this.render);
    const now = performance.now();
    if (this.timings.firstFrameMs === undefined && this.queue.length) {
      // Before the clock runs, show the first decoded frame, as a media element does.
      this.draw(this.queue[0]);
      this.timings.firstFrameMs = Math.round(now - this.openedAt);
      this.emit('loadeddata');
      this.emit('canplay');
    }
    if (this.showNextFrame && this.queue.length) {
      this.draw(this.queue[0]);
      this.showNextFrame = false;
    }
    if (!this.started || this.holding) return;
    // The clock at this frame's vsync, not when the callback runs: at 60 fps on a 60 Hz screen the
    // callback's jitter makes two frames due at one vsync and none at the next. The frame shown is
    // the one nearest that time.
    const pos = this.position() - (now - vsync) / 1000 + this.frameS / 2;
    // Back from a silent hidden tab (no animation frames meanwhile) the queue holds old frames:
    // restart the video just ahead of the clock instead of decoding through every missed frame.
    if (
      this.queue.length &&
      pos - this.queue[0].t > STALE_FRAME_S &&
      now - this.lastResync > 1000
    ) {
      this.lastResync = now;
      this.lastDrawAt = now;
      this.resyncUntil = now + 1500;
      const target = pos + RESYNC_AHEAD_S;
      const n = Math.max(0, this.passOf(target));
      this.restartVideo(n, target - n * this.D);
      return;
    }
    // Frames whose time has passed: only the latest is drawn, and each is released.
    let drawn: QueuedFrame | undefined;
    while (this.queue.length && this.queue[0].t <= pos) {
      drawn?.sample.close();
      drawn = this.queue.shift();
    }
    if (drawn) {
      this.draw(drawn);
      drawn.sample.close();
      this.lastDrawAt = now;
      if (drawn.pass > this.lastPass) {
        this.lastPass = drawn.pass;
        this.reportPass(drawn.pass);
      }
      this.wake?.();
      this.wake = null;
    }
    if (now - this.lastTimeUpdate > 250) {
      this.lastTimeUpdate = now;
      this.emit('timeupdate');
    }
  };

  /** In development builds, each pass's scheduled start, for the acceptance meter. */
  private reportPass(pass: number) {
    if (process.env.NODE_ENV === 'production') return;
    const contextTime =
      this.mode === 'audio' && this.ctxT0 !== null ? this.ctxT0 + pass * this.D : null;
    window.dispatchEvent(new CustomEvent('seamlessloop:pass', { detail: { pass, contextTime } }));
  }

  private tick() {
    if (this.disposed || !this.started || this.userPaused) return;
    const now = performance.now();
    const ctx = this.ctx;
    const audioAhead =
      this.mode === 'audio' && ctx && this.audioSink
        ? this.scheduledUntil - ctx.currentTime
        : Infinity;
    if (!this.holding) {
      if (this.keepsUpHidden()) this.releasePassedFrames();
      const videoStarved =
        this.queue.length === 0 && now - this.lastDrawAt > 150 && now > this.resyncUntil;
      const joining = !!ctx && this.audioJoinAt !== null && ctx.currentTime < this.audioJoinAt;
      if (
        (audioAhead < STALL_BELOW_S && !this.audioPumpDone && !joining) ||
        (videoStarved && !this.videoPumpDone)
      ) {
        this.emit('waiting');
        void this.holdClock();
        return;
      }
      if (!this.loop && this.position() >= (this.passOf(this.position()) + 1) * this.D - 0.002) {
        this.ended = true;
        this.pause();
        this.emit('ended');
      }
      return;
    }
    // Fall back only for what isn't the network: the picture stopped while the whole file is in.
    if (this.reader.complete && this.queue.length === 0 && now - this.holdSince > WATCHDOG_MS) {
      this.fail(new SeamlessFallback('watchdog', 'No new frame for 3 s with the file downloaded'));
      return;
    }
    const need = this.afterSeek ? START_AHEAD_S : RESUME_AHEAD_S;
    if (audioAhead > need && this.queue.length >= 2) void this.releaseClock();
  }

  /** The first release: called by `play` once the first frames and audio are in. */
  startWhenReady() {
    const check = () => {
      if (this.disposed || this.started) return;
      const ctx = this.ctx;
      const audioAhead =
        this.mode === 'audio' && ctx && this.audioSink
          ? this.scheduledUntil - ctx.currentTime
          : Infinity;
      if (!this.userPaused && this.queue.length >= 2 && audioAhead > START_AHEAD_S) {
        if (this.mode === 'muted') this.prepareAudioMuted();
        void this.releaseClock();
        return;
      }
      setTimeout(check, 20);
    };
    check();
  }

  private fail(fallback: SeamlessFallback) {
    if (this.disposed) return;
    this.onFallback(fallback);
    this.dispose();
  }
}

/** The download's own errors are `read`; anything else that stops the player is the file's. */
function toFallback(error: unknown, otherwise: FallbackReason = 'decode'): SeamlessFallback {
  if (error instanceof SeamlessFallback) return error;
  if (error instanceof SizeMismatchError) return new SeamlessFallback('size', error.message);
  const message = error instanceof Error ? error.message : String(error);
  const network =
    error instanceof HttpError ||
    error instanceof TypeError ||
    (error instanceof DOMException && error.name === 'AbortError');
  return new SeamlessFallback(network ? 'read' : otherwise, message);
}
