import { EdgeMedia2 } from '~/components/EdgeMedia/EdgeMedia';
import { getSkipValue } from '~/components/EdgeMedia/EdgeMedia.util';
import { MediaHash } from '~/components/ImageHash/ImageHash';
import type { MediaType } from '~/shared/utils/prisma/enums';

export type SpotlightCoverMedia = {
  id: number;
  url: string;
  type: MediaType;
  width: number | null;
  height: number | null;
  hash: string | null;
  metadata: MixedObject | null;
};

/** A hero tile's cover, image or video, filling its (relative) parent. */
export function SpotlightCover({
  cover,
  alt,
  width,
  priority,
}: {
  cover: SpotlightCoverMedia;
  alt: string;
  width: number;
  /** The page's likely largest image: load it now and ahead of the rest. See `EdgeImage`. */
  priority?: boolean;
}) {
  return (
    <>
      <MediaHash {...cover} className="absolute inset-0" />
      <EdgeMedia2
        src={cover.url}
        type={cover.type}
        metadata={cover.metadata}
        skip={getSkipValue(cover)}
        name={cover.id.toString()}
        alt={alt}
        imageId={cover.id}
        width={width}
        sourceWidth={cover.width}
        priority={priority}
        placeholder="empty"
        className="absolute inset-0 size-full object-cover"
        // EdgeVideo adds `relative` to its wrapper, which beats a plain `absolute`.
        wrapperProps={{ className: '!absolute inset-0' }}
      />
    </>
  );
}
