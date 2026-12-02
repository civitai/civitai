import clsx from 'clsx';
import { IconEyeOff } from '@tabler/icons-react';
import { EdgeMedia } from '~/components/EdgeMedia/EdgeMedia';
import type { TreeFarmTree } from './tree-farm.types';
import { canShowTreeImage } from './tree-farm.utils';

/**
 * The tree's picture, only when the server sent a url (`viewable`, the domain ceiling) and the
 * viewer's own browsing level accepts it (`withinViewerLevel`); otherwise a plain tile.
 */
export function TreeFarmTreeImage({
  tree,
  width,
  className,
  alt,
}: {
  tree: TreeFarmTree;
  width: number;
  className?: string;
  alt: string;
}) {
  const { image } = tree;
  if (!image?.viewable || !canShowTreeImage(image))
    return (
      <div
        role="img"
        aria-label="Hidden by your content settings"
        className={clsx(
          'flex aspect-[2/3] w-full items-center justify-center bg-black/30',
          className
        )}
      >
        <IconEyeOff size={32} />
      </div>
    );
  return <EdgeMedia src={image.url} width={width} alt={alt} className={className} />;
}
