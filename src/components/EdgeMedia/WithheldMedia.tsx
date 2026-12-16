import { IconPhotoOff } from '@tabler/icons-react';
import clsx from 'clsx';

/**
 * Stands in for an image whose media can't be shown: by default one the server sent without its
 * media (`url` null), as a block withholds it. `compact` drops the label, for a thumbnail too small
 * to hold it.
 */
export function WithheldMedia({
  className,
  compact,
  label = 'Media unavailable',
}: {
  className?: string;
  compact?: boolean;
  label?: string;
}) {
  return (
    <div
      className={clsx(
        'flex size-full flex-col items-center justify-center gap-1 bg-gray-2 text-sm text-dark-2 dark:bg-dark-6',
        !compact && 'min-h-32',
        className
      )}
    >
      <IconPhotoOff size={compact ? 20 : 32} stroke={1.5} />
      {!compact && <span>{label}</span>}
    </div>
  );
}
