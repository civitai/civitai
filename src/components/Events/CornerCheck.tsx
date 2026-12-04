import { IconCheck } from '@tabler/icons-react';
import clsx from 'clsx';

/** A white check on a filled circle in a tile's top-right corner: green for owned, blue for picked. */
export function CornerCheck({ color, testId }: { color: 'green' | 'blue'; testId?: string }) {
  return (
    <span
      className={clsx(
        'absolute right-2 top-2 z-[1] grid size-5 place-items-center rounded-full text-white',
        color === 'green' ? 'bg-green-7' : 'bg-blue-6'
      )}
      aria-hidden
      data-testid={testId}
    >
      <IconCheck size={14} stroke={3} />
    </span>
  );
}
