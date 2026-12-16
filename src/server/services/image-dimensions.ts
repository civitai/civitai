import { isProbeableMediaKey } from '@civitai/shared/media-key';
import pLimit from 'p-limit';
import { maxImageFileSize } from '~/server/common/constants';
import { logToAxiom } from '~/server/logging/client';
import { tryComputeImageBlurhash } from '~/server/utils/image-blurhash';
import { probeStoredImageWithBytes } from '~/server/utils/stored-image-probe';

const FORMAT_TO_MIME: Record<string, string> = {
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
};

// The blurhash decodes the full raster in-process for formats without shrink-on-load (PNG, GIF),
// so above this the row gets header dimensions and no hash.
const MAX_BLURHASH_PIXELS = 40_000_000;

/** Caps concurrent `createImage` fills per process; the rest queue unbounded in memory. */
export const limitCreateTimeProbes = pLimit(3);

export type ImageDimensions = {
  width: number;
  height: number;
  hash: string | null;
  mimeType: string | null;
};

/**
 * Null when the image can't be read. Only a bare upload key (`isProbeableMediaKey`) is read;
 * other `Image.url` shapes are not treated as upload-store objects.
 */
export async function probeImageDimensions(url: string): Promise<ImageDimensions | null> {
  if (!isProbeableMediaKey(url)) return null;
  try {
    const { probe, bytes } = await probeStoredImageWithBytes(url, { maxBytes: maxImageFileSize });
    const blur =
      probe.width * probe.height <= MAX_BLURHASH_PIXELS
        ? await tryComputeImageBlurhash(bytes, { source: 'image-dimensions-probe' })
        : null;
    return {
      width: probe.width,
      height: probe.height,
      hash: blur?.hash ?? null,
      mimeType: FORMAT_TO_MIME[probe.format] ?? null,
    };
  } catch (e) {
    void logToAxiom({
      type: 'warning',
      name: 'image-dimensions-probe',
      message: (e as Error).message,
      url,
    });
    return null;
  }
}
