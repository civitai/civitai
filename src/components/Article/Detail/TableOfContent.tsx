import {
  Text,
  Stack,
  Collapse,
  ScrollArea,
  Anchor,
  useMantineTheme,
  useComputedColorScheme,
  rgba,
} from '@mantine/core';
import { useEffect, useRef, useState } from 'react';

import type { NestedHeading } from '~/hooks/useHeadingsData';
import { useIntersectionObserver } from '~/hooks/useHeadingsData';

export function TableOfContent({ headings }: Props) {
  const [activeId, setActiveId] = useState('');
  useIntersectionObserver(setActiveId);
  const viewportRef = useRef<HTMLDivElement>(null);

  // Scroll only the list's own viewport; scrollIntoView would also move the page.
  useEffect(() => {
    const viewport = viewportRef.current;
    const active = activeId
      ? viewport?.querySelector<HTMLElement>(`[data-heading-id="${CSS.escape(activeId)}"]`)
      : null;
    if (!viewport || !active) return;
    const box = viewport.getBoundingClientRect();
    const item = active.getBoundingClientRect();
    if (item.top < box.top) viewport.scrollBy({ top: item.top - box.top, behavior: 'smooth' });
    else if (item.bottom > box.bottom)
      viewport.scrollBy({ top: item.bottom - box.bottom, behavior: 'smooth' });
  }, [activeId]);

  return (
    <ul aria-label="Table of contents" style={{ paddingLeft: 0 }}>
      <ScrollArea.Autosize
        mah="max(120px, min(300px, 50dvh, var(--toc-room, 300px)))"
        data-toc-list
        type="auto"
        viewportRef={viewportRef}
        styles={{ viewport: { overscrollBehavior: 'contain' } }}
      >
        {headings.map((heading, index) => (
          <Heading key={index} activeId={activeId} {...heading} />
        ))}
      </ScrollArea.Autosize>
    </ul>
  );
}

type Props = { headings: NestedHeading[] };

function Heading({
  parentIndex = 1,
  activeId,
  ...heading
}: NestedHeading & { parentIndex?: number; activeId?: string }) {
  const isActive = !!activeId && activeId === heading.id; // || heading.items.some((item) => item.id === activeId);
  const isFirstLevel = parentIndex === 1;
  const labelSize = isFirstLevel ? 'md' : 'sm';
  const theme = useMantineTheme();
  const colorScheme = useComputedColorScheme('dark');

  return (
    <Stack gap={0}>
      <Anchor
        href={`#${heading.id}`}
        data-heading-id={heading.id}
        underline="never"
        variant="text"
        style={{
          padding: theme.spacing.sm,
          paddingLeft: isFirstLevel
            ? theme.spacing.sm
            : `calc(${parentIndex} * ${theme.spacing.sm})`,
          backgroundColor: isActive ? rgba(theme.colors.blue[5], 0.2) : 'transparent',
          color: isActive
            ? colorScheme === 'dark'
              ? theme.colors.blue[2]
              : theme.colors.blue[6]
            : colorScheme === 'dark'
            ? theme.colors.dark[0]
            : theme.black,
        }}
        onClick={(event: React.MouseEvent) => {
          event.preventDefault();

          document.getElementById(heading.id)?.scrollIntoView({
            behavior: 'smooth',
          });
        }}
      >
        <Text component="li" size={labelSize} lineClamp={2} inherit>
          {heading.title}
        </Text>
      </Anchor>
      {heading.items && !!heading.items.length ? (
        // TODO: update to actually open/close when highlighted
        <Collapse in={true}>
          {heading.items.map((item, index) => (
            <Heading key={index} activeId={activeId} parentIndex={parentIndex + 1} {...item} />
          ))}
        </Collapse>
      ) : null}
    </Stack>
  );
}
