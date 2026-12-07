/**
 * The one magic-byte image sniffer, shared by client and server code (pure: no Node or DOM
 * imports, takes a `Uint8Array`, which a Node `Buffer` also is).
 *
 * Callers deliberately accept different things, so each states its own rules rather than the
 * module picking one set for everybody:
 *   - `sniffSaveBytesImage` (SAVE_IMAGE bytes, client): PNG / WebP / JPEG, full PNG signature.
 *   - `detectImageType` (bundle screenshots): PNG / WebP / JPEG, full PNG signature, and the
 *     WebP markers matched with the high bit cleared (see `webpFourCcIgnoresHighBit`).
 *   - `sniffSupportedImage` (block image upload): JPEG / PNG / GIF / WebP, 4-byte PNG prefix,
 *     and nothing shorter than 12 bytes.
 *   - `sniffUploadMediaMimeType` (image/video upload routes): every UPLOAD_MEDIA_MIME_TYPES format.
 *   - `sniffVideoMimeType` (cover video, published video outputs): MP4 / WebM only.
 * Pinned across all of them by `image-sniffer-characterisation.test.ts`.
 */

export type ImageMagicFormat = 'jpeg' | 'png' | 'gif' | 'webp';
/** Formats a caller gets only by listing them in `formats`. */
export type MediaMagicFormat = ImageMagicFormat | 'avif' | 'mp4' | 'webm';

export type ImageSniffOptions = {
  /** The formats this caller accepts. Anything else, even a recognisable image, returns null. */
  formats: readonly MediaMagicFormat[];
  /** `full`: the 8-byte PNG signature. `prefix`: only its first 4 bytes (`\x89PNG`). */
  pngSignature: 'full' | 'prefix';
  /** Refuse any input shorter than this, whatever its format. */
  minLength?: number;
  /**
   * Compare the WebP `RIFF` / `WEBP` markers with each byte's high bit cleared, so `0xd2` matches
   * `R`. Exists ONLY to keep `detectImageType`'s accepted set unchanged: it compared them through
   * Node's `Buffer#toString('ascii')`, which clears the high bit. Not a rule to copy.
   */
  webpFourCcIgnoresHighBit?: boolean;
};

const PNG_FULL = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const PNG_PREFIX = PNG_FULL.slice(0, 4);
const JPEG_SOI = [0xff, 0xd8, 0xff];
const GIF8 = [0x47, 0x49, 0x46, 0x38]; // "GIF8" — covers GIF87a and GIF89a
const RIFF = [0x52, 0x49, 0x46, 0x46]; // "RIFF"
const WEBP = [0x57, 0x45, 0x42, 0x50]; // "WEBP" fourCC at byte 8
const FTYP = [0x66, 0x74, 0x79, 0x70]; // "ftyp" box type at byte 4 (ISO BMFF: MP4, AVIF, HEIC, MOV)
const EBML = [0x1a, 0x45, 0xdf, 0xa3]; // Matroska / WebM container header
const WEBM_DOCTYPE = [0x77, 0x65, 0x62, 0x6d]; // "webm"
/** How far into an EBML header to look for the `webm` DocType. */
const EBML_HEADER_SCAN = 64;

const AVIF_BRANDS = new Set(['avif', 'avis']);
/** Generic HEIF brands: AVIF only when `avif` is also among the compatible brands. */
const HEIF_GENERIC_BRANDS = new Set(['mif1', 'msf1']);
/**
 * An ftyp counts as MP4 when its major brand or one of its compatible brands is listed: encoders
 * often put a newer brand (iso5, iso6, mp71) first and list isom/mp42 after it. MOV and HEIC list
 * none of these.
 */
const MP4_BRANDS = new Set(['isom', 'iso2', 'mp41', 'mp42', 'avc1', 'dash', 'M4V ']);
/** Real ftyp boxes list a handful of brands; the declared box size is the uploader's to set. */
export const FTYP_MAX_COMPATIBLE_BRANDS = 16;

function ascii4(b: Uint8Array, offset: number): string {
  return String.fromCharCode(b[offset], b[offset + 1], b[offset + 2], b[offset + 3]);
}

/** The ftyp major brand, and the compatible brands within the declared box size. */
export function ftypBrands(b: Uint8Array): { major: string; compatible: string[] } | null {
  if (b.length < 12 || !matchesAt(b, FTYP, 4)) return null;
  const boxSize = ((b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3]) >>> 0;
  const end = Math.min(boxSize, b.length, 16 + 4 * FTYP_MAX_COMPATIBLE_BRANDS);
  const compatible: string[] = [];
  for (let i = 16; i + 4 <= end; i += 4) compatible.push(ascii4(b, i));
  return { major: ascii4(b, 8), compatible };
}

function isAvif(b: Uint8Array): boolean {
  const brands = ftypBrands(b);
  if (!brands) return false;
  if (AVIF_BRANDS.has(brands.major)) return true;
  return HEIF_GENERIC_BRANDS.has(brands.major) && brands.compatible.includes('avif');
}

function isWebm(b: Uint8Array): boolean {
  if (!matchesAt(b, EBML)) return false;
  const end = Math.min(b.length, EBML_HEADER_SCAN) - WEBM_DOCTYPE.length;
  for (let i = EBML.length; i <= end; i++) if (matchesAt(b, WEBM_DOCTYPE, i)) return true;
  return false;
}

function matchesAt(b: Uint8Array, sig: readonly number[], offset = 0, mask = 0xff): boolean {
  if (b.length < offset + sig.length) return false;
  for (let i = 0; i < sig.length; i++) if ((b[offset + i] & mask) !== sig[i]) return false;
  return true;
}

function isFormat(b: Uint8Array, format: MediaMagicFormat, opts: ImageSniffOptions): boolean {
  switch (format) {
    case 'jpeg':
      return matchesAt(b, JPEG_SOI);
    case 'png':
      return matchesAt(b, opts.pngSignature === 'full' ? PNG_FULL : PNG_PREFIX);
    case 'gif':
      return matchesAt(b, GIF8);
    case 'webp': {
      // RIFF alone is also WAV/AVI; the WEBP fourCC is what makes it an image.
      const mask = opts.webpFourCcIgnoresHighBit ? 0x7f : 0xff;
      return matchesAt(b, RIFF, 0, mask) && matchesAt(b, WEBP, 8, mask);
    }
    case 'avif':
      return isAvif(b);
    case 'mp4': {
      const brands = ftypBrands(b);
      return !!brands && [brands.major, ...brands.compatible].some((x) => MP4_BRANDS.has(x));
    }
    case 'webm':
      return isWebm(b);
  }
}

/** The caller-allowed format the bytes' signature matches, or null. Typed to the caller's own set. */
export function sniffImageFormat<F extends MediaMagicFormat>(
  bytes: Uint8Array,
  opts: ImageSniffOptions & { formats: readonly F[] }
): F | null {
  if (opts.minLength !== undefined && bytes.length < opts.minLength) return null;
  for (const format of opts.formats) {
    if (isFormat(bytes, format, opts)) return format;
  }
  return null;
}

const UPLOAD_MEDIA_FORMAT_MIME = {
  png: 'image/png',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  avif: 'image/avif',
  gif: 'image/gif',
  mp4: 'video/mp4',
  webm: 'video/webm',
} as const satisfies Record<MediaMagicFormat, string>;
const UPLOAD_MEDIA_FORMATS = Object.keys(UPLOAD_MEDIA_FORMAT_MIME) as MediaMagicFormat[];

/**
 * The content type an uploaded object's bytes actually are, from UPLOAD_MEDIA_MIME_TYPES, or null
 * when they match none of them. Upload routes store this rather than the client-declared type.
 */
export function sniffUploadMediaMimeType(bytes: Uint8Array): string | null {
  const format = sniffImageFormat(bytes, { formats: UPLOAD_MEDIA_FORMATS, pngSignature: 'full' });
  return format ? UPLOAD_MEDIA_FORMAT_MIME[format] : null;
}

/** `video/mp4` or `video/webm` when the bytes are that container, else null (images included). */
export function sniffVideoMimeType(bytes: Uint8Array): 'video/mp4' | 'video/webm' | null {
  const format = sniffImageFormat(bytes, { formats: ['mp4', 'webm'], pngSignature: 'full' });
  return format === 'mp4' || format === 'webm' ? UPLOAD_MEDIA_FORMAT_MIME[format] : null;
}
