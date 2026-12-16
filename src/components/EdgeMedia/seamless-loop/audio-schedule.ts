/**
 * Where each decoded audio frame plays, in context frames, and how frames are merged into the
 * chunks the output worklet receives. Pure, so the sample arithmetic that makes a loop seamless is
 * tested without a browser.
 */

/** A decoded frame's samples placed on the context timeline: `length` samples from `offset`. */
export type PlacedFrame = { start: number; offset: number; length: number };

/**
 * Places one decoded frame inside its pass.
 *
 * - `passStart` is where the pass begins, in context frames; a pass is `passLength` frames long.
 * - `timestampFrames` is the frame's media timestamp in samples (negative for the priming packet).
 * - Samples before `minFrame` (the pass start, or the seek or unmute point) and after the pass end
 *   are trimmed, which removes the encoder's priming and padding.
 */
export function placeAudioFrame({
  passStart,
  passLength,
  minFrame,
  timestampFrames,
  frameLength,
}: {
  passStart: number;
  passLength: number;
  minFrame: number;
  timestampFrames: number;
  frameLength: number;
}): PlacedFrame | null {
  let start = passStart + timestampFrames;
  let offset = 0;
  if (start < minFrame) {
    offset = minFrame - start;
    start = minFrame;
  }
  let length = frameLength - offset;
  const passEnd = passStart + passLength;
  if (start + length > passEnd) length = passEnd - start;
  return length > 0 ? { start, offset, length } : null;
}

/** A run of contiguous samples for the output worklet, one array per channel. */
export type PcmChunk = { start: number; length: number; channels: Float32Array[] };

/** The output worklet's protocol (`src/workers/seamless-audio.worklet.ts`). */
export const SEAMLESS_AUDIO_PROCESSOR = 'seamless-audio';
export type SeamlessAudioMessage =
  | { type: 'chunk'; chunk: PcmChunk }
  | { type: 'clear' }
  | { type: 'truncate'; frame: number }
  | { type: 'stats' };

/** Drops what is queued from context frame `frame` on: Loop was unchecked, so playback ends there. */
export function truncateQueue(queue: PcmChunk[], frame: number): PcmChunk[] {
  return queue
    .filter((chunk) => chunk.start < frame)
    .map((chunk) =>
      chunk.start + chunk.length <= frame
        ? chunk
        : {
            start: chunk.start,
            length: frame - chunk.start,
            channels: chunk.channels.map((c) => c.subarray(0, frame - chunk.start)),
          }
    );
}
export type SeamlessAudioStats = { type: 'stats'; starvedFrames: number; queued: number };

/**
 * Merges contiguous placed frames into chunks. Chrome garbles render quanta when a source starts
 * for every decoded frame during playback, so the output receives a few chunks a second instead.
 *
 * A frame that doesn't continue the pending chunk exactly (a gap, an overlap or a channel change)
 * flushes it first, so a misplaced frame is never silently stitched onto its neighbour.
 */
export class ChunkMerger {
  private pending: { start: number; length: number; channels: Float32Array[] } | null = null;

  constructor(private readonly capacity: number) {}

  /**
   * Adds `length` samples starting at `offset` of each channel, played from context frame `start`.
   * Returns the chunks this completes: the pending one when the frame doesn't continue it, and the
   * merged one once it holds at least `targetLength` samples.
   */
  add(
    start: number,
    channels: Float32Array[],
    offset: number,
    length: number,
    targetLength: number
  ) {
    const done: PcmChunk[] = [];
    const p = this.pending;
    if (
      p &&
      (start !== p.start + p.length ||
        channels.length !== p.channels.length ||
        p.length + length > this.capacity)
    ) {
      const flushed = this.flush();
      if (flushed) done.push(flushed);
    }
    const capacity = Math.max(this.capacity, length);
    this.pending ??= {
      start,
      length: 0,
      channels: channels.map(() => new Float32Array(capacity)),
    };
    const into = this.pending;
    channels.forEach((channel, c) =>
      into.channels[c].set(channel.subarray(offset, offset + length), into.length)
    );
    into.length += length;
    if (into.length >= targetLength) {
      const flushed = this.flush();
      if (flushed) done.push(flushed);
    }
    return done;
  }

  /** The pending samples as a chunk, copied to their exact length, or null when there are none. */
  flush(): PcmChunk | null {
    const p = this.pending;
    this.pending = null;
    if (!p || p.length === 0) return null;
    return {
      start: p.start,
      length: p.length,
      channels: p.channels.map((c) => c.slice(0, p.length)),
    };
  }
}

/**
 * The output worklet's copy step: writes into `out` (one array per output channel, all the same
 * length) the samples of every queued chunk that covers frames `[f0, f0 + out[0].length)`, and
 * silence elsewhere. `queue` is in time order; chunks that ended before `f0` are dropped from its
 * front. Allocates nothing, since it runs on the audio thread every quantum.
 */
export function renderQuantum(queue: PcmChunk[], f0: number, out: Float32Array[]) {
  const n = out[0]?.length ?? 0;
  for (const channel of out) channel.fill(0);
  while (queue.length && queue[0].start + queue[0].length <= f0) queue.shift();
  for (const chunk of queue) {
    if (chunk.start >= f0 + n) break;
    const a = Math.max(f0, chunk.start);
    const b = Math.min(f0 + n, chunk.start + chunk.length);
    if (b <= a) continue;
    for (let k = 0; k < out.length; k++) {
      const source = chunk.channels[Math.min(k, chunk.channels.length - 1)];
      for (let f = a; f < b; f++) out[k][f - f0] = source[f - chunk.start];
    }
  }
}

/**
 * The worklet's frame clock. Chrome sometimes runs a quantum with the previous quantum's
 * `currentFrame` (the value repeats, then skips ahead), far more often while the main thread changes
 * the audio graph; rendering at that frame plays the previous quantum again in this one's place.
 * Frames only move forward, so each quantum starts at least one quantum after the last.
 */
export class QuantumClock {
  private next: number | null = null;

  /** The first frame of the quantum about to render. */
  start(currentFrame: number, length: number) {
    const f0 = this.now(currentFrame);
    this.next = f0 + length;
    return f0;
  }

  /** The first frame not yet rendered. */
  now(currentFrame: number) {
    return this.next === null ? currentFrame : Math.max(currentFrame, this.next);
  }
}

/**
 * How many of a chunk's frames had already played (as silence) when it reached the worklet at
 * `currentFrame`: audio the player delivered too late. Anything but 0 is a stall.
 */
export function lateFrames(chunk: PcmChunk, currentFrame: number) {
  return Math.max(0, Math.min(chunk.start + chunk.length, currentFrame) - chunk.start);
}
