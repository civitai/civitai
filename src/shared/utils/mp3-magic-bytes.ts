/** Shared by client and server: keep it free of Node-only imports. */

const ID3_HEADER_BYTES = 10;

function startsWithId3(u8: Uint8Array) {
  return u8.length >= 3 && u8[0] === 0x49 && u8[1] === 0x44 && u8[2] === 0x33;
}

/** An MPEG audio frame header starts here: 11 sync bits, a real version and a real layer. */
export function isMpegFrameSync(u8: Uint8Array): boolean {
  if (u8.length < 2 || u8[0] !== 0xff || (u8[1] & 0xe0) !== 0xe0) return false;
  const layer = (u8[1] >> 1) & 0x03;
  const version = (u8[1] >> 3) & 0x03;
  return layer !== 0 && version !== 1;
}

/** An ID3v2 tag or an MPEG frame header: enough for a picker, not proof of audio. */
export function isMp3(u8: Uint8Array): boolean {
  return startsWithId3(u8) || isMpegFrameSync(u8);
}

/**
 * The byte length of the ID3v2 tag `u8` opens with (header, body and footer), or 0 if it opens with
 * none. A player skips the tag and plays whatever follows it, whatever that is.
 */
export function id3TagLength(u8: Uint8Array): number {
  if (!startsWithId3(u8) || u8.length < ID3_HEADER_BYTES) return 0;
  if (u8[3] === 0xff || u8[4] === 0xff) return 0;
  const sizeBytes = u8.subarray(6, 10);
  // Synchsafe: 7 bits per byte, so a set high bit is not a tag.
  if (sizeBytes.some((b) => b & 0x80)) return 0;
  const size = (sizeBytes[0] << 21) | (sizeBytes[1] << 14) | (sizeBytes[2] << 7) | sizeBytes[3];
  const hasFooter = (u8[5] & 0x10) !== 0;
  return ID3_HEADER_BYTES + size + (hasFooter ? ID3_HEADER_BYTES : 0);
}

// kbps, by header index
const BITRATES = {
  v1l1: [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448],
  v1l2: [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
  v1l3: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  v2l1: [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
  v2l23: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
};
const SAMPLE_RATES = {
  3: [44100, 48000, 32000],
  2: [22050, 24000, 16000],
  0: [11025, 12000, 8000],
};

/** One MPEG audio frame's length in bytes and in seconds, or undefined if no frame starts here. */
function readMpegFrame(u8: Uint8Array, at: number) {
  if (at + 4 > u8.length || !isMpegFrameSync(u8.subarray(at, at + 2))) return undefined;
  const version = (u8[at + 1] >> 3) & 0x03; // 3: MPEG 1, 2: MPEG 2, 0: MPEG 2.5
  const layer = 4 - ((u8[at + 1] >> 1) & 0x03);
  const bitrateIndex = u8[at + 2] >> 4;
  const sampleRate = SAMPLE_RATES[version as 0 | 2 | 3]?.[(u8[at + 2] >> 2) & 0x03];
  const padding = (u8[at + 2] >> 1) & 0x01;
  const table =
    version === 3
      ? [BITRATES.v1l1, BITRATES.v1l2, BITRATES.v1l3][layer - 1]
      : layer === 1
      ? BITRATES.v2l1
      : BITRATES.v2l23;
  const bitrate = table[bitrateIndex];
  // A free-format (0) or reserved (15) bitrate gives no frame length to step by.
  if (!bitrate || !sampleRate) return undefined;
  const samples = layer === 1 ? 384 : layer === 3 && version !== 3 ? 576 : 1152;
  const bytes =
    layer === 1
      ? (Math.floor((12 * bitrate * 1000) / sampleRate) + padding) * 4
      : Math.floor(((samples / 8) * bitrate * 1000) / sampleRate) + padding;
  return { bytes, seconds: samples / sampleRate };
}

/**
 * An MP3's length in seconds, summed over the frames after its ID3v2 tag until the first bytes that
 * are not a frame header. Undefined when no frame follows the tag.
 */
export function readMp3Duration(u8: Uint8Array): number | undefined {
  let at = id3TagLength(u8);
  let seconds = 0;
  let frames = 0;
  // A frame cut off by the end of the file is not counted.
  for (
    let frame = readMpegFrame(u8, at);
    frame && at + frame.bytes <= u8.length;
    frame = readMpegFrame(u8, at)
  ) {
    seconds += frame.seconds;
    frames += 1;
    at += frame.bytes;
  }
  return frames ? seconds : undefined;
}
