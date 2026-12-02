/**
 * Does a decoded raster carry more than one frame?
 *
 * Two signals, because one decoder does not see every animated container:
 *
 *   - `pages` from sharp's `metadata()` — libvips reports the frame count of an
 *     animated WebP or GIF here, and leaves it unset for a single-frame image.
 *   - the PNG chunk stream — libvips decodes an APNG as its default (first) image
 *     and reports NO `pages` for it, so an animated PNG reads as a still to sharp.
 *     An APNG announces itself with an `acTL` chunk before the first `IDAT`, whose
 *     first field is the number of frames; that is what {@link apngFrameCount} reads.
 *
 * Only a frame count above one is "animated": an `acTL` declaring a single frame,
 * or a WebP whose ANIM container holds one frame, renders as a still everywhere.
 */
export function isAnimatedRaster(
  meta: { format?: string | null; pages?: number | null },
  bytes: Uint8Array
): boolean {
  if ((meta.pages ?? 1) > 1) return true;
  return meta.format === 'png' && apngFrameCount(bytes) > 1;
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/**
 * The frame count an APNG's `acTL` chunk declares, or `0` when `bytes` are not a
 * PNG or carry no `acTL` before image data. Walks chunk headers only (never
 * inflates anything) and stops at the first `IDAT`, where the APNG spec requires
 * `acTL` to have appeared; a truncated or malformed stream yields `0` rather than
 * throwing — whether it decodes at all is the caller's decoder's question.
 */
export function apngFrameCount(bytes: Uint8Array): number {
  if (bytes.byteLength < PNG_SIGNATURE.length) return 0;
  for (let i = 0; i < PNG_SIGNATURE.length; i++) if (bytes[i] !== PNG_SIGNATURE[i]) return 0;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = PNG_SIGNATURE.length;
  // 4-byte length + 4-byte type; the 4-byte CRC follows the data.
  while (offset + 8 <= bytes.byteLength) {
    const length = view.getUint32(offset);
    const type = String.fromCharCode(
      bytes[offset + 4],
      bytes[offset + 5],
      bytes[offset + 6],
      bytes[offset + 7]
    );
    if (type === 'IDAT' || type === 'IEND') return 0;
    if (type === 'acTL') {
      if (length < 8 || offset + 12 > bytes.byteLength) return 0;
      return view.getUint32(offset + 8);
    }
    offset += 12 + length;
  }
  return 0;
}
