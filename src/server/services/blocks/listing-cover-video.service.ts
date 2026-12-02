import { TRPCError } from '@trpc/server';

import type { PersistListingAssetImageInput } from '~/server/schema/blocks/offsite-listing.schema';
import type { LISTING_COVER_VIDEO_ALLOWED_MIME } from '~/server/schema/blocks/app-listing.schema';
import {
  listingAssetTooLargeReason,
  listingCoverVideoReason,
  MAX_LISTING_COVER_VIDEO_SIZE_BYTES,
} from '~/server/schema/blocks/app-listing.schema';
import type { VideoDimensions } from '~/server/services/video-dimensions';
import { sniffImageFormat } from '~/shared/utils/image-magic-bytes';

/**
 * How much of the stored object is read to identify its container. An MP4's `ftyp` box and a
 * WebM's EBML header both sit at the very start; this is the whole read — the size comes from
 * the ranged response's `Content-Range` total, never from the client.
 */
const CONTAINER_SNIFF_BYTES = 64 * 1024;

const VIDEO_FORMAT_TO_MIME = {
  mp4: 'video/mp4',
  webm: 'video/webm',
} as const satisfies Record<string, (typeof LISTING_COVER_VIDEO_ALLOWED_MIME)[number]>;

const UNREADABLE = "That video couldn't be read. Try a different MP4 or WebM.";

/**
 * Does the persist input SAY it is a video? Only a routing hint: the video path below verifies
 * the container from the stored bytes, and the image path decodes them, so a client that lies in
 * either direction is refused by the path it chose.
 */
export function declaresVideo(input: Pick<PersistListingAssetImageInput, 'mimeType'>): boolean {
  return !!input.mimeType && input.mimeType.toLowerCase().startsWith('video/');
}

/**
 * Materialise an uploaded MP4/WebM into a `video` `Image` row for use as a listing COVER, with
 * every persisted value measured server-side:
 *
 *   - container and byte size from a ranged read of the stored object (never the declared ones);
 *   - width / height / running time from the site's existing video probe (`probeVideoDimensions`,
 *     the orchestrator's ffprobe — the same one post uploads use);
 *   - the entity tag of the object those values came from, so the attach gate re-checks that the
 *     key still holds the same bytes.
 *
 * `type: 'video'` is the point: `createImage` sends a video row down the VIDEO scan path (frames
 * extracted and each one scanned), not the single-image scan. The cover rules (byte cap, running
 * time, aspect / width) are checked here AND again at attach (`validateListingImage`), which is the
 * gate for a row this path did not create. Whether the row may be anything but a cover is decided
 * there too: icons and screenshots refuse a video.
 */
export async function persistListingCoverVideo(opts: {
  input: PersistListingAssetImageInput;
  userId: number;
  /** The site's video probe. A parameter so a test can answer for it; callers pass nothing. */
  probeVideo?: (key: string) => Promise<VideoDimensions | null>;
}): Promise<{ imageId: number }> {
  const { input, userId } = opts;
  const { readStoredObjectPrefix, StoredImageProbeError } = await import(
    '~/server/utils/stored-image-probe'
  );

  let prefix: Awaited<ReturnType<typeof readStoredObjectPrefix>>;
  try {
    prefix = await readStoredObjectPrefix(input.url, { maxBytes: CONTAINER_SNIFF_BYTES });
  } catch (err) {
    if (!(err instanceof StoredImageProbeError)) throw err;
    if (err.reason === 'store-unavailable') {
      throw new TRPCError({
        code: 'INTERNAL_SERVER_ERROR',
        message: "We couldn't read that upload back to check it. Try again.",
      });
    }
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message:
        err.reason === 'missing'
          ? "We couldn't find that upload — upload the video again."
          : UNREADABLE,
    });
  }

  if (prefix.sizeBytes > MAX_LISTING_COVER_VIDEO_SIZE_BYTES) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: `that video is over the ${
        MAX_LISTING_COVER_VIDEO_SIZE_BYTES / 1024 / 1024
      } MiB limit for a cover video`,
    });
  }
  const format = sniffImageFormat(prefix.bytes, {
    formats: ['mp4', 'webm'] as const,
    pngSignature: 'full',
  });
  if (!format) throw new TRPCError({ code: 'BAD_REQUEST', message: UNREADABLE });
  const mimeType = VIDEO_FORMAT_TO_MIME[format];

  const probeVideo =
    opts.probeVideo ?? (await import('~/server/services/video-dimensions')).probeVideoDimensions;
  const dims = await probeVideo(input.url);
  if (!dims) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message:
        "We couldn't read that video's size and length. Try again, or upload a different MP4 or WebM.",
    });
  }
  const tooLarge = listingAssetTooLargeReason('That video', dims.width, dims.height);
  if (tooLarge) throw new TRPCError({ code: 'BAD_REQUEST', message: `${tooLarge}.` });
  const videoReason = listingCoverVideoReason({
    mimeType,
    sizeBytes: prefix.sizeBytes,
    durationSeconds: dims.duration ?? null,
  });
  if (videoReason) throw new TRPCError({ code: 'BAD_REQUEST', message: videoReason });

  const { createImage } = await import('~/server/services/image.service');
  const image = await createImage({
    url: input.url,
    clientUrl: true,
    name: input.name ?? undefined,
    type: 'video',
    width: dims.width,
    height: dims.height,
    mimeType,
    metadata: { size: prefix.sizeBytes, duration: dims.duration },
    // The stored object's reading (server-owned keys, written only through this argument):
    // its entity tag, and `animated: true` — a cover video is motion by design. The recorded
    // reading is what keeps the attach gate from measuring these bytes as an IMAGE.
    storedObjectReading: { etag: prefix.etag, animated: true },
    userId,
  });
  return { imageId: image.id };
}
