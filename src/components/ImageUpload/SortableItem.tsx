import type { ComponentPropsWithRef, CSSProperties, ReactElement, ReactNode } from 'react';
import { cloneElement, createContext, useContext } from 'react';
import { useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import type { UniqueIdentifier } from '@dnd-kit/core';
import clsx from 'clsx';

type SortableHandleState = Pick<
  ReturnType<typeof useSortable>,
  'attributes' | 'listeners' | 'setActivatorNodeRef' | 'isDragging'
> & { disabled: boolean };

const SortableHandleContext = createContext<SortableHandleState | null>(null);

/**
 * By default the whole element is the drag target, which needs `touch-action: none` on it, so a
 * phone can't scroll a list from over its items. With `withHandle`, only a `SortableItemHandle`
 * inside the element starts a drag and the rest of it scrolls normally.
 */
export function SortableItem({
  disabled,
  children,
  id,
  cursor = 'pointer',
  withHandle = false,
}: {
  disabled?: boolean;
  children: ReactElement<ComponentPropsWithRef<'div'>>;
  id: UniqueIdentifier;
  cursor?: CSSProperties['cursor'];
  withHandle?: boolean;
}) {
  // `disabled` has to reach dnd-kit, not only the cursor: without it the row stays draggable and
  // reorders while a caller believes it has switched dragging off. dnd-kit derives both
  // `aria-disabled` and the dropped listeners from this one value, so it is also what makes the
  // state observable.
  const sortable = useSortable({ id, disabled });

  const {
    attributes,
    listeners,
    isDragging,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
  } = sortable;

  const style: CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition,
    zIndex: isDragging ? 1 : undefined,
    ...(!withHandle && {
      cursor: isDragging ? 'grabbing' : !disabled ? cursor : 'auto',
      touchAction: 'none',
    }),
  };

  const element = cloneElement(children, {
    ref: setNodeRef,
    style: { ...style, ...(children.props?.style || {}) },
    ...(!withHandle && { ...attributes, ...listeners }),
  });
  if (!withHandle) return element;

  return (
    <SortableHandleContext.Provider
      value={{ attributes, listeners, setActivatorNodeRef, isDragging, disabled: !!disabled }}
    >
      {element}
    </SortableHandleContext.Provider>
  );
}

/** The drag grip for a `SortableItem withHandle`; outside one it renders its children inert. */
export function SortableItemHandle({
  label,
  className,
  children,
}: {
  label: string;
  className?: string;
  children: ReactNode;
}) {
  const sortable = useContext(SortableHandleContext);
  if (!sortable) return <>{children}</>;

  const { attributes, listeners, setActivatorNodeRef, isDragging, disabled } = sortable;
  return (
    <div
      ref={setActivatorNodeRef}
      className={clsx('flex shrink-0 items-center justify-center', className)}
      style={{ touchAction: 'none', cursor: disabled ? 'auto' : isDragging ? 'grabbing' : 'grab' }}
      {...attributes}
      aria-label={label}
      {...listeners}
    >
      {children}
    </div>
  );
}
