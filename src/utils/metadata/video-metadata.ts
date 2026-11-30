import { readVideoTags } from '~/utils/metadata/video-tags';

type VideoContainer = 'mp4' | 'webm';
type MetadataValue = string | Record<string, unknown>;

// AVIF and HEIC share the ISO BMFF `ftyp` box with mp4; their major brand marks them as images.
const IMAGE_FTYP_BRANDS = new Set(['avif', 'avis', 'heic', 'heix', 'heim', 'heis', 'mif1', 'msf1']);

export async function detectVideoContainer(blob: Blob): Promise<VideoContainer | undefined> {
  if (blob.size < 8) return undefined;
  try {
    const head = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
    if (new DataView(head.buffer).getUint32(0) === 0x1a45dfa3) return 'webm';
    if (String.fromCharCode(...head.subarray(4, 8)) !== 'ftyp') return undefined;
    if (IMAGE_FTYP_BRANDS.has(String.fromCharCode(...head.subarray(8, 12)))) return undefined;
    return 'mp4';
  } catch {}
  return undefined;
}

/** Normalize container tags for the shared generation metadata parsers. */
export async function readVideoMetadata(blob: Blob): Promise<Record<string, MetadataValue>> {
  const tags = await readVideoTags(blob);
  const metadata: Record<string, MetadataValue> = { ...tags };
  if (tags.extraMetadata) {
    try {
      const parsed = JSON.parse(tags.extraMetadata);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
        metadata.extraMetadata = parsed;
    } catch {}
  }
  return metadata;
}
