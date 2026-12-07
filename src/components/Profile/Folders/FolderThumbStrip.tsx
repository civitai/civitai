import { ScrollArea } from '@mantine/core';
import clsx from 'clsx';
import { useEffect, useRef } from 'react';
import type { FolderItem } from '~/components/Profile/Folders/folder.utils';
import { folderItemKey } from '~/components/Profile/Folders/folder.utils';
import { FolderThumb } from '~/components/Profile/Folders/FolderThumb';

export function FolderThumbStrip({
  items,
  shownAt,
  onSelect,
}: {
  items: FolderItem[];
  shownAt: number;
  onSelect: (index: number) => void;
}) {
  const viewport = useRef<HTMLDivElement>(null);
  const row = useRef<HTMLDivElement>(null);
  const lastShown = useRef(shownAt);
  useEffect(() => {
    if (lastShown.current === shownAt) return;
    lastShown.current = shownAt;
    // The scrollbar stays hidden until hovered, so the strip follows the card to its thumbnail.
    const thumb = row.current?.children[shownAt] as HTMLElement | undefined;
    if (thumb && viewport.current)
      viewport.current.scrollTo({
        left: thumb.offsetLeft - (viewport.current.clientWidth - thumb.offsetWidth) / 2,
        behavior: 'smooth',
      });
  }, [shownAt]);

  return (
    <ScrollArea type="hover" scrollbars="x" scrollbarSize={6} viewportRef={viewport}>
      <div ref={row} className="relative flex gap-1.5 pb-2">
        {items.map((item, i) => (
          <button
            key={folderItemKey(item)}
            type="button"
            onClick={() => onSelect(i)}
            aria-label={`Show item ${i + 1}`}
            aria-current={i === shownAt}
            className={clsx(
              'relative size-11 shrink-0 overflow-hidden rounded border-2',
              i === shownAt ? 'border-blue-5' : 'border-transparent opacity-70 hover:opacity-100'
            )}
          >
            <FolderThumb item={item} />
          </button>
        ))}
      </div>
    </ScrollArea>
  );
}
