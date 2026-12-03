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
