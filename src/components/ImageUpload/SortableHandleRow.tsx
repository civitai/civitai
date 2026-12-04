import type { ReactNode } from 'react';
import { Group } from '@mantine/core';
import { useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import clsx from 'clsx';

// Unlike `SortableItem`, only the handle starts a drag, so a touch on the rest of the row scrolls.
export function SortableHandleRow({
  id,
  disabled = false,
  handle,
  handleLabel,
  className,
  children,
}: {
  id: string;
  disabled?: boolean;
  handle: ReactNode;
  handleLabel?: string;
  className?: string;
  children: ReactNode;
}) {
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id, disabled });
  return (
    <Group
      ref={setNodeRef}
      gap="sm"
      wrap="nowrap"
      align="center"
      className={clsx(className, isDragging && 'relative z-10 opacity-80')}
      style={{ transform: CSS.Transform.toString(transform), transition }}
    >
      <div
        ref={setActivatorNodeRef}
        className={clsx('shrink-0', !disabled && 'cursor-grab')}
        style={{ touchAction: 'none' }}
        {...attributes}
        aria-label={handleLabel}
        {...listeners}
      >
        {handle}
      </div>
      <div className="min-w-0 flex-1">{children}</div>
    </Group>
  );
}
