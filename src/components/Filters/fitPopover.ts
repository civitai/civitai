import type { PopoverProps } from '@mantine/core';
import type { CSSProperties } from 'react';

/**
 * For a filters `Popover` whose `Popover.Dropdown` is a flex column holding a `ScrollArea.Autosize`
 * (`mih={0}`) above a footer: caps the dropdown at the room left on the side it opens, so the
 * footer stays on screen. `flip` only picks the roomier side; it never shrinks the dropdown.
 * Also fits a menu with no footer that is taller than the room (e.g. the image context menu).
 */
export const fitPopoverMiddlewares: PopoverProps['middlewares'] = {
  flip: true,
  shift: true,
  size: {
    padding: 8,
    apply({ availableHeight, elements }) {
      elements.floating.style.maxHeight = `${Math.max(0, Math.floor(availableHeight))}px`;
    },
  },
};

export const fitDropdownStyle: CSSProperties = { display: 'flex', flexDirection: 'column' };
