import { Stack, Text } from '@mantine/core';
import type { DragEndEvent } from '@dnd-kit/core';
import { DndContext, PointerSensor, rectIntersection, useSensor, useSensors } from '@dnd-kit/core';
import { rectSortingStrategy, SortableContext } from '@dnd-kit/sortable';
import type { ReactNode } from 'react';
import { SortableItem } from '~/components/ImageUpload/SortableItem';
import { folderItemKey } from '~/components/Profile/Folders/folder.utils';
import type { ShowcaseStagedItem } from '~/components/Profile/Folders/folder-showcase';

/** The folder card's items in order, dragged to reorder; the first is the card's cover. */
export function FolderCardOrder({
  items,
  renderThumb,
  onMove,
}: {
  items: ShowcaseStagedItem[];
  renderThumb: (item: ShowcaseStagedItem) => ReactNode;
  onMove: (fromKey: string, toKey: string) => void;
}) {
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 8 } }));
  const onDragEnd = ({ active, over }: DragEndEvent) => {
    if (over && active.id !== over.id) onMove(String(active.id), String(over.id));
  };

  return (
    <Stack gap={4}>
      <Text size="xs" c="dimmed">
        Folder card order: drag to reorder. The first is the cover.
      </Text>
      <DndContext sensors={sensors} collisionDetection={rectIntersection} onDragEnd={onDragEnd}>
        <SortableContext items={items.map(folderItemKey)} strategy={rectSortingStrategy}>
          <div className="flex flex-wrap gap-2">
            {items.map((item, index) => (
              <SortableItem key={folderItemKey(item)} id={folderItemKey(item)} cursor="grab">
                <div
                  className="relative size-16 overflow-hidden rounded-md border-2 border-yellow-5 bg-gray-2 dark:bg-dark-5"
                  aria-label={index === 0 ? 'Cover' : `Card item ${index + 1}`}
                >
                  {renderThumb(item)}
                  <span className="pointer-events-none absolute left-0.5 top-0.5 rounded bg-black/70 px-1 text-[10px] font-bold text-white">
                    {index === 0 ? 'Cover' : index + 1}
                  </span>
                </div>
              </SortableItem>
            ))}
          </div>
        </SortableContext>
      </DndContext>
    </Stack>
  );
}
