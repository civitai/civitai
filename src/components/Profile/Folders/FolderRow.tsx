import { ActionIcon, Group, Stack, Text } from '@mantine/core';
import { IconChevronLeft, IconChevronRight } from '@tabler/icons-react';
import { useEffect, useRef, useState } from 'react';
import type { FolderCardActions } from '~/components/Profile/Folders/FolderCard';
import { FolderCard } from '~/components/Profile/Folders/FolderCard';
import type { ProfileFolderRow } from '~/server/services/profile-folders.service';

export function FolderRow({
  row,
  user,
  isOwner,
  actions,
}: {
  row: Pick<ProfileFolderRow, 'name' | 'folders'>;
  user: { id: number; username: string };
  isOwner: boolean;
  actions?: FolderCardActions;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const [canScroll, setCanScroll] = useState({ back: false, forward: false });
  const scroll = (direction: number) =>
    scroller.current?.scrollBy({ left: direction * 336, behavior: 'smooth' });

  useEffect(() => {
    const node = scroller.current;
    if (!node) return;
    const update = () =>
      setCanScroll({
        back: node.scrollLeft > 0,
        forward: node.scrollLeft < node.scrollWidth - node.clientWidth - 1,
      });
    update();
    const resizeObserver = new ResizeObserver(update);
    resizeObserver.observe(node);
    node.addEventListener('scroll', update, { passive: true });
    return () => {
      resizeObserver.disconnect();
      node.removeEventListener('scroll', update);
    };
  }, [row.folders.length]);

  return (
    <Stack gap="xs">
      {/* The arrows sit above the cards, not over them: each card has its own image arrows. */}
      {(row.name || canScroll.back || canScroll.forward) && (
        <Group justify="space-between" wrap="nowrap" className="min-h-8">
          {row.name ? (
            <Text fw={700} size="lg" c="var(--mantine-color-bright)">
              {row.name}
            </Text>
          ) : (
            <span />
          )}
          {(canScroll.back || canScroll.forward) && (
            <Group gap="xs" wrap="nowrap" className="@max-sm:hidden">
              <ActionIcon
                size="lg"
                radius="xl"
                variant="default"
                aria-label="Scroll folders left"
                disabled={!canScroll.back}
                onClick={() => scroll(-1)}
              >
                <IconChevronLeft size={18} />
              </ActionIcon>
              <ActionIcon
                size="lg"
                radius="xl"
                variant="default"
                aria-label="Scroll folders right"
                disabled={!canScroll.forward}
                onClick={() => scroll(1)}
              >
                <IconChevronRight size={18} />
              </ActionIcon>
            </Group>
          )}
        </Group>
      )}
      <div ref={scroller} className="flex snap-x gap-4 overflow-x-auto pb-2">
        {row.folders.map((folder) => (
          <FolderCard
            key={folder.id}
            folder={folder}
            user={user}
            isOwner={isOwner}
            actions={actions}
          />
        ))}
      </div>
    </Stack>
  );
}
