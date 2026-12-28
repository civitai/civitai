import { Card, Text } from '@mantine/core';
import { useLocalStorage } from '@mantine/hooks';
import { IconChevronDown, IconChevronUp } from '@tabler/icons-react';
import clsx from 'clsx';
import { useEffect, useState, type ReactNode, type SyntheticEvent } from 'react';
import { collapsibleCardStorageKey } from '~/components/Image/DetailV2/image-sidebar-storage';

/**
 * A titled section of the image detail sidebar that can be folded away.
 *
 * The sidebar grew past what fits on a laptop — generation data alone can be a
 * full screen of resources and prompt — and the sticker work adds to it. Folding
 * is per section and remembered, so someone who never reads the prompt stops
 * scrolling past it on every image.
 *
 * Children are not rendered until the section is first open — the expensive ones
 * here are expensive because they query, and a hidden panel that still fetches
 * costs the same as an open one. After that first open they stay mounted and are
 * hidden with CSS: unmounting on collapse would throw away anything the reader
 * has typed into them, and Discussion contains the comment box.
 */
export function CollapsibleCard({
  title,
  icon,
  summary,
  actions,
  storageKey,
  defaultOpen = true,
  rounded = true,
  expandFor,
  onToggle,
  children,
}: {
  title: string;
  icon?: ReactNode;
  /** Shown in place of the title while folded. Its links follow without toggling the card. */
  summary?: ReactNode;
  /** Sits beside the title and outside the toggle — a copy button in a button. */
  actions?: ReactNode;
  /** Distinct per section. Shared across images on purpose: the preference is
   * about the section, not about the image being looked at. */
  storageKey: string;
  defaultOpen?: boolean;
  rounded?: boolean;
  /** Opens a folded section for this value (a link into it); each new value opens it again. */
  expandFor?: number;
  /** The reader opened or folded it (not `expandFor` opening it). */
  onToggle?: (open: boolean) => void;
  children: ReactNode;
}) {
  const [stored, setOpen] = useLocalStorage({
    key: collapsibleCardStorageKey(storageKey),
    defaultValue: defaultOpen,
  });
  // Open from the first render, before the stored choice is rewritten: what is inside reacts on mount
  // (the comment section scrolls to a highlighted comment).
  const [expandedFor, setExpandedFor] = useState<number>();
  const expanding = expandFor !== undefined && expandFor !== expandedFor;
  const open = stored || expanding;
  useEffect(() => {
    if (!expanding) return;
    setOpen(true);
    setExpandedFor(expandFor);
  }, [expanding, expandFor, setOpen]);

  // Sticky once true: a section that has been opened stays mounted for the rest
  // of the page's life, so collapsing it costs the reader nothing they typed.
  const [mounted, setMounted] = useState(open);
  useEffect(() => {
    if (open) setMounted(true);
  }, [open]);

  const Chevron = open ? IconChevronUp : IconChevronDown;
  const toggle = () => {
    setOpen((o) => !o);
    onToggle?.(!open);
  };

  return (
    <Card className={clsx('flex flex-col gap-3', rounded ? 'rounded-xl' : 'rounded-none')}>
      {/* The row toggles everywhere except the actions and a buffer around
          them. It is a div rather than a button because `actions` holds a
          button of its own — the copy control — and a button inside a button is
          invalid markup that swallows its own click. So the row carries the
          role and the keyboard handling instead, and the actions stop the click
          from reaching it. */}
      <div
        role="button"
        tabIndex={0}
        aria-expanded={open}
        aria-label={`${open ? 'Collapse' : 'Expand'} ${title}`}
        onClick={toggle}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' && event.key !== ' ') return;
          // Space scrolls the sidebar otherwise, which on a collapse control is
          // the panel appearing to jump rather than to fold.
          event.preventDefault();
          toggle();
        }}
        className="flex cursor-pointer select-none items-center gap-3"
      >
        {summary && !open ? (
          <div onClick={stopOnLink} onKeyDown={stopOnLink} className="min-w-0 flex-1">
            {summary}
          </div>
        ) : (
          <Text className="flex items-center gap-2 text-xl font-semibold">
            {icon}
            <span>{title}</span>
          </Text>
        )}
        {open && (
          <div
            onClick={(event) => event.stopPropagation()}
            // Keys too, not just clicks. The row toggles on Enter and Space, so
            // the first focusable control put in here would close the card out
            // from under whoever was using it.
            onKeyDown={(event) => event.stopPropagation()}
            // The padding is a buffer, not spacing — the negative margin gives
            // it back. A few pixels either side of the control belong to
            // nothing rather than to the toggle, so overshooting the copy link
            // does nothing instead of folding the section.
            className="-mx-1 flex items-center px-1"
          >
            {actions}
          </div>
        )}
        <Chevron size={18} className="ml-auto shrink-0 opacity-60" />
      </div>
      {mounted && <div className={clsx('flex flex-col gap-3', !open && 'hidden')}>{children}</div>}
    </Card>
  );
}

const stopOnLink = (event: SyntheticEvent) => {
  if ((event.target as Element).closest('a')) event.stopPropagation();
};
