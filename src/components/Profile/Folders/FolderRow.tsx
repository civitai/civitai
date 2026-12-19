import { ActionIcon, Stack, Text } from '@mantine/core';
import { IconChevronLeft, IconChevronRight } from '@tabler/icons-react';
import { useRef } from 'react';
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
  const scroll = (direction: number) =>
    scroller.current?.scrollBy({ left: direction * 336, behavior: 'smooth' });

  return (
    <Stack gap="xs">
      {row.name && (
        <Text fw={700} size="lg" c="var(--mantine-color-bright)">
          {row.name}
        </Text>
      )}
      <div className="relative">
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
        {row.folders.length > 2 && (
          <>
            <ActionIcon
              className="absolute -left-3 top-1/2 z-30 -translate-y-1/2 @max-sm:hidden"
              size="xl"
              radius="xl"
              variant="filled"
              color="dark"
              aria-label="Scroll folders left"
              onClick={() => scroll(-1)}
            >
              <IconChevronLeft size={20} />
            </ActionIcon>
            <ActionIcon
              className="absolute -right-3 top-1/2 z-30 -translate-y-1/2 @max-sm:hidden"
              size="xl"
              radius="xl"
              variant="filled"
              color="dark"
              aria-label="Scroll folders right"
              onClick={() => scroll(1)}
            >
              <IconChevronRight size={20} />
            </ActionIcon>
          </>
        )}
      </div>
    </Stack>
  );
}
