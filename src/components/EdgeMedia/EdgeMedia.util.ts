import { MediaType } from '~/shared/utils/prisma/enums';
import { MAX_ANIMATION_DURATION_SECONDS } from '~/server/common/constants';
import { videoMetadataSchema } from '~/server/schema/media.schema';

export function shouldAnimateByDefault({
  type,
  metadata,
  forceDisabled,
}: {
  type: MediaType;
  metadata?: MixedObject | null;
  forceDisabled?: boolean;
}) {
  if (forceDisabled) return false;

  const parsed = videoMetadataSchema.safeParse(metadata);
  if (!parsed.success || !parsed.data.duration) return type === MediaType.video;

  return parsed.data.duration <= MAX_ANIMATION_DURATION_SECONDS;
}

export function getSkipValue({
  type,
  metadata,
  thumbnailUrl,
}: {
  type: MediaType;
  metadata?: MixedObject | null;
  thumbnailUrl?: string | null;
}) {
  const parsed = videoMetadataSchema.safeParse(metadata);
  if (!parsed.success) return undefined;

  const meta = parsed.data;
  if (type !== MediaType.video || !meta || !meta.duration || thumbnailUrl) return undefined;

  return meta.duration > MAX_ANIMATION_DURATION_SECONDS ? meta.thumbnailFrame ?? 4 : undefined;
}

export const shouldDisplayHtmlControls = ({
  type,
  metadata,
}: {
  type: MediaType;
  metadata?: MixedObject | null;
}) => {
  const parsed = videoMetadataSchema.safeParse(metadata);
  if (!parsed.success) return false;

  const meta = parsed.data;

  if (type !== MediaType.video || !meta || !meta.duration) return false;

  return meta.duration > MAX_ANIMATION_DURATION_SECONDS;
};

const COVER_MAX_WIDTH = 1200;
const COVER_FALLBACK_WIDTH = 320;

function sizeOf(width: unknown, height: unknown) {
  return typeof width === 'number' && typeof height === 'number' && width > 0 && height > 0
    ? { width, height }
    : undefined;
}

/**
 * The width to ask the image CDN for so a picture still fills a box `boxWidth` px wide and
 * `boxAspect` (width / height) after `object-cover` crops it. The CDN keeps the source's shape, so
 * a source wider than the box comes back too short at the box's width and is stretched to fill the
 * height: ask for that much more width. The size is the image row's own, else its metadata's; with
 * neither, a fixed 320. A video is transcoded at the width asked for, so it is not stretched: the
 * extra width would cost far more there than on a still. The result is not snapped to the CDN's
 * width ladder here; `getEdgeUrl` does that.
 */
export function coverRequestWidth(
  image: {
    type?: unknown;
    width?: unknown;
    height?: unknown;
    metadata?: { width?: unknown; height?: unknown } | null;
  },
  boxWidth: number,
  boxAspect: number
) {
  if (image.type === MediaType.video) return boxWidth;
  const size =
    sizeOf(image.width, image.height) ?? sizeOf(image.metadata?.width, image.metadata?.height);
  if (!size) return COVER_FALLBACK_WIDTH;
  const stretch = Math.max(1, size.width / size.height / boxAspect);
  return Math.min(COVER_MAX_WIDTH, Math.round(boxWidth * stretch));
}
