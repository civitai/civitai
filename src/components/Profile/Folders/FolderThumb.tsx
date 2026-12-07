import { useBrowsingLevelContext } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { EdgeMedia } from '~/components/EdgeMedia/EdgeMedia';
import { coverRequestWidth } from '~/components/EdgeMedia/EdgeMedia.util';
import { MediaHash } from '~/components/ImageHash/ImageHash';
import type { FolderItem } from '~/components/Profile/Folders/folder.utils';
import { folderItemCover } from '~/components/Profile/Folders/folder.utils';
import { Flags } from '~/shared/utils/flags';
import { MediaType } from '~/shared/utils/prisma/enums';

/** The cover, cropped to fill a box `width` px wide whose shape is `aspect` (width / height). */
export function FolderThumb({
  item,
  width = 96,
  aspect = 1,
}: {
  item: FolderItem;
  width?: number;
  aspect?: number;
}) {
  const { blurLevels } = useBrowsingLevelContext();
  const cover = folderItemCover(item);
  if (!cover?.url) return <span className="block size-full bg-gray-3 dark:bg-dark-4" />;
  if (Flags.hasFlag(blurLevels, cover.nsfwLevel ?? 0))
    return <MediaHash hash={cover.hash} width={cover.width} height={cover.height} />;
  return (
    <EdgeMedia
      src={cover.url}
      type={(cover.type as MediaType) ?? MediaType.image}
      width={coverRequestWidth(cover, width, aspect)}
      anim={false}
      className="size-full object-cover"
    />
  );
}
