import sharp from 'sharp';

/**
 * How the impersonation check hands the listing's icon and cover to the vision model.
 *
 * Listing media is served as WebP with its alpha kept (`listingMediaEdgeUrl`), and the store draws
 * it over the card behind it. The model gets no card: an image with any transparency is flattened
 * HERE onto a background that contrasts with what is drawn on it (white behind dark art, black
 * behind light art) and sent as a PNG data URL, so the model reads the art as a person would see
 * it. An opaque image is sent by its URL, as before.
 *
 * Kept free of server, database and model-client imports, so the offline evaluation
 * (`scripts/impersonation-eval`) prepares its images through this same function.
 */

/** Fetches an image's bytes; throws when it cannot. */
export type FetchImageBytes = (url: string) => Promise<Buffer>;

export type FlattenedImage = { dataUrl: string; background: 'white' | 'black' };

/**
 * Alpha-weighted mean luminance (0..255) of the visible pixels at and above which the art counts
 * as LIGHT and goes on black. Below it, the art is dark and goes on white.
 */
export const LIGHT_ART_LUMINANCE = 128;

/**
 * Largest image decoded (width × height). Listing media from the CDN is at most 1200 px wide; this
 * bounds the raw RGBA buffer the luminance pass allocates for anything larger. Over it, sharp
 * throws and the image is sent by its URL.
 */
export const MAX_INPUT_PIXELS = 4096 * 4096;

/**
 * Flatten an image with transparency onto a contrasting background, as a PNG data URL. Returns
 * null for an image with no transparent pixel (it is sent as it is). Throws when the bytes are
 * not a decodable image. Animated images are read from their first frame.
 */
export async function flattenTransparentImage(bytes: Buffer): Promise<FlattenedImage | null> {
  const image = () => sharp(bytes, { limitInputPixels: MAX_INPUT_PIXELS });
  const { isOpaque } = await image().stats();
  if (isOpaque) return null;

  const { data, info } = await image().ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  let weight = 0;
  let sum = 0;
  for (let i = 0; i < data.length; i += info.channels) {
    const a = data[i + 3];
    if (a === 0) continue;
    // Rec. 601 luma, weighted by how visible the pixel is.
    sum += (0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]) * a;
    weight += a;
  }
  // Nothing visible at all: white, like a page.
  const background = weight > 0 && sum / weight >= LIGHT_ART_LUMINANCE ? 'black' : 'white';

  const png = await image()
    .flatten({ background: background === 'white' ? '#ffffff' : '#000000' })
    .png()
    .toBuffer();
  return { dataUrl: `data:image/png;base64,${png.toString('base64')}`, background };
}

/**
 * The URL to send the model for one listing image: a flattened data URL when the image has
 * transparency, else the image's own URL. Any failure (fetch, decode) falls back to the image's
 * own URL, which is what the model was sent before this existed.
 */
export async function visionImageUrl(url: string, fetchBytes: FetchImageBytes): Promise<string> {
  try {
    const flat = await flattenTransparentImage(await fetchBytes(url));
    return flat ? flat.dataUrl : url;
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn(
      `[impersonation-check] image sent unflattened (${url}): ${
        err instanceof Error ? err.message : String(err)
      }`
    );
    return url;
  }
}
