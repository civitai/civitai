import { describe, expect, it } from 'vitest';
import type { PcmChunk } from '~/components/EdgeMedia/seamless-loop/audio-schedule';
import {
  ChunkMerger,
  lateFrames,
  placeAudioFrame,
  QuantumClock,
  renderQuantum,
  truncateQueue,
} from '~/components/EdgeMedia/seamless-loop/audio-schedule';

const FRAME = 1024;
const QUANTUM = 128;

/**
 * A clip of `passLength` samples as an AAC decoder hands it over: frames of 1024 samples, the
 * first one priming (timestamp −1024, discarded by the edit list) and the last one padded past the
 * end. Sample k of the clip is `k + 1`, so a misplaced sample is visible by value.
 */
function decodedFrames(passLength: number) {
  const frames: { timestampFrames: number; samples: Float32Array }[] = [];
  for (let ts = -FRAME; ts < passLength; ts += FRAME) {
    frames.push({
      timestampFrames: ts,
      samples: Float32Array.from({ length: FRAME }, (_, i) => (ts + i >= 0 ? ts + i + 1 : -1)),
    });
  }
  return frames;
}

/** Places and merges `passes` passes from context frame `t0`, as the audio pump does. */
function schedule(passLength: number, t0: number, passes: number, seamOffset = 0) {
  const merger = new ChunkMerger(4096 + 8192);
  const chunks: PcmChunk[] = [];
  for (let n = 0; n < passes; n++) {
    const passStart = t0 + n * (passLength + seamOffset);
    for (const frame of decodedFrames(passLength)) {
      const placed = placeAudioFrame({
        passStart,
        passLength,
        minFrame: passStart,
        timestampFrames: frame.timestampFrames,
        frameLength: FRAME,
      });
      if (!placed) continue;
      chunks.push(...merger.add(placed.start, [frame.samples], placed.offset, placed.length, 4096));
    }
  }
  const rest = merger.flush();
  if (rest) chunks.push(rest);
  return chunks;
}

/** Renders `[from, to)` quantum by quantum through the worklet's copy step. */
function render(chunks: PcmChunk[], from: number, to: number) {
  const queue = [...chunks];
  const out = new Float32Array(to - from);
  for (let f0 = from; f0 < to; f0 += QUANTUM) {
    const quantum = [new Float32Array(QUANTUM)];
    renderQuantum(queue, f0, quantum);
    out.set(quantum[0].subarray(0, Math.min(QUANTUM, to - f0)), f0 - from);
  }
  return { out };
}

describe('the seamless loop audio schedule', () => {
  // Not a multiple of the frame or the quantum, as no real clip is.
  const passLength = 10_000;
  const t0 = 777;

  it('plays every pass as the clip, sample for sample, with the next starting at the next sample', () => {
    const { out } = render(schedule(passLength, t0, 3), t0, t0 + 3 * passLength);
    const expected = Float32Array.from({ length: 3 * passLength }, (_, k) => (k % passLength) + 1);
    expect(Array.from(out)).toEqual(Array.from(expected));
  });

  it('shows a misplaced pass, so the check above can fail', () => {
    // The ±1024 positive control: each pass starts 1024 samples late, leaving silence at the seam.
    const { out } = render(schedule(passLength, t0, 2, 1024), t0, t0 + 2 * passLength);
    expect(out[passLength]).toBe(0);
    expect(out[passLength + 1024]).toBe(1);
  });

  it('plays each quantum once when the reported currentFrame repeats, as Chrome’s sometimes does', () => {
    const queue = schedule(passLength, t0, 1);
    const clock = new QuantumClock();
    // Measured in Chrome: one value twice, then a skip of two quanta.
    const reported = [t0, t0 + QUANTUM, t0 + QUANTUM, t0 + 3 * QUANTUM, t0 + 4 * QUANTUM];
    const out = new Float32Array(reported.length * QUANTUM);
    reported.forEach((currentFrame, i) => {
      const quantum = [new Float32Array(QUANTUM)];
      renderQuantum(queue, clock.start(currentFrame, QUANTUM), quantum);
      out.set(quantum[0], i * QUANTUM);
    });
    expect(Array.from(out)).toEqual(Array.from({ length: out.length }, (_, k) => k + 1));
  });

  it('starts mid-pass at the seek or unmute point, keeping the passes after it on their schedule', () => {
    const passStart = t0;
    const minFrame = passStart + 4321;
    const placed = decodedFrames(passLength)
      .map((frame) =>
        placeAudioFrame({
          passStart,
          passLength,
          minFrame,
          timestampFrames: frame.timestampFrames,
          frameLength: FRAME,
        })
      )
      .filter((p) => p !== null);
    expect(placed[0]?.start).toBe(minFrame);
    const last = placed[placed.length - 1];
    expect(last && last.start + last.length).toBe(passStart + passLength);
  });

  it('merges contiguous frames into chunks of the asked size, and breaks them at a gap', () => {
    const merger = new ChunkMerger(10_000);
    const frame = [Float32Array.from({ length: 100 }, (_, i) => i)];
    expect(merger.add(0, frame, 0, 100, 250)).toEqual([]);
    expect(merger.add(100, frame, 0, 100, 250)).toEqual([]);
    const [full] = merger.add(200, frame, 0, 100, 250);
    expect(full).toMatchObject({ start: 0, length: 300 });
    // A frame that doesn't continue the pending chunk flushes it first.
    merger.add(300, frame, 0, 100, 1000);
    const [flushed] = merger.add(450, frame, 0, 100, 1000);
    expect(flushed).toMatchObject({ start: 300, length: 100 });
  });

  it('counts the frames a chunk missed by arriving after its start, and nothing for one on time', () => {
    const chunk: PcmChunk = { start: 1000, length: 500, channels: [new Float32Array(500)] };
    expect(lateFrames(chunk, 900)).toBe(0);
    expect(lateFrames(chunk, 1128)).toBe(128);
    expect(lateFrames(chunk, 9999)).toBe(500);
  });

  it('ends at the truncation frame when Loop is unchecked', () => {
    const queue = truncateQueue(schedule(passLength, t0, 2), t0 + passLength);
    const { out } = render(queue, t0, t0 + passLength + 512);
    expect(out[passLength - 1]).toBe(passLength);
    expect(Array.from(out.subarray(passLength))).toEqual(new Array(512).fill(0));
  });
});
