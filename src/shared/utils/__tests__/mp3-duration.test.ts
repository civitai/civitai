import { describe, expect, it } from 'vitest';
import { readMp3Duration } from '~/shared/utils/mp3-magic-bytes';

/** An MPEG-1 Layer III frame at 44.1 kHz: 1152 samples, its length set by the bitrate byte. */
function frame(bitrateByte: number, padded = false) {
  const bitrate = { 0x90: 128_000, 0xb0: 192_000 }[bitrateByte]!;
  const bytes = new Uint8Array(Math.floor((144 * bitrate) / 44_100) + (padded ? 1 : 0));
  bytes.set([0xff, 0xfb, bitrateByte | (padded ? 0x02 : 0), 0x00]);
  return bytes;
}
const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};
const id3 = (bodyBytes: number) => {
  const tag = new Uint8Array(10 + bodyBytes);
  tag.set([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, (bodyBytes >> 7) & 0x7f, bodyBytes & 0x7f]);
  return tag;
};
const FRAME_SECONDS = 1152 / 44_100;

describe('readMp3Duration', () => {
  it('adds up every frame, whatever its bitrate', () => {
    const mp3 = concat(frame(0x90), frame(0xb0), frame(0x90));
    expect(readMp3Duration(mp3)).toBeCloseTo(3 * FRAME_SECONDS, 9);
  });

  it('steps over the padding byte a padded frame carries', () => {
    const mp3 = concat(frame(0x90, true), frame(0x90), frame(0x90, true), frame(0x90));
    expect(readMp3Duration(mp3)).toBeCloseTo(4 * FRAME_SECONDS, 9);
  });

  it('reads an MPEG-2 Layer III frame as 576 samples at its own sample rate', () => {
    // MPEG-2, Layer III, 64 kbps at 24 kHz: floor(72 * 64000 / 24000) = 192 bytes.
    const mpeg2 = new Uint8Array(192);
    mpeg2.set([0xff, 0xf3, 0x84, 0x00]);
    expect(readMp3Duration(concat(mpeg2, mpeg2))).toBeCloseTo((2 * 576) / 24_000, 9);
  });

  it('does not count a frame the end of the file cuts off', () => {
    expect(readMp3Duration(concat(frame(0x90), frame(0x90).subarray(0, 100)))).toBeCloseTo(
      FRAME_SECONDS,
      9
    );
  });

  it('starts after the ID3v2 tag and stops at the trailing ID3v1 tag', () => {
    const trailer = new Uint8Array(128);
    trailer.set([0x54, 0x41, 0x47]); // "TAG"
    const mp3 = concat(id3(300), frame(0x90), frame(0x90), trailer);
    expect(readMp3Duration(mp3)).toBeCloseTo(2 * FRAME_SECONDS, 9);
  });

  it('has no length for bytes that are not MP3 frames', () => {
    expect(readMp3Duration(new Uint8Array([0x00, 0x01, 0x02, 0x03, 0x04]))).toBeUndefined();
  });
});
