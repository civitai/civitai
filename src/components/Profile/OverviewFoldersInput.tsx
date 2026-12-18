import { ActionIcon, Button, Group, Loader, Stack, Text } from '@mantine/core';
import type { DragEndEvent, Modifier } from '@dnd-kit/core';
import { DndContext, PointerSensor, rectIntersection, useSensor, useSensors } from '@dnd-kit/core';
import { arrayMove, SortableContext, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { IconArrowsMoveVertical, IconPlus, IconX } from '@tabler/icons-react';
import { SortableHandleRow } from '~/components/ImageUpload/SortableHandleRow';
import { overviewFolders } from '~/components/Profile/Folders/folder-rows';
import { profileFolderLimits } from '~/server/schema/profile-folders.schema';
import { trpc } from '~/utils/trpc';

const restrictToVerticalAxis: Modifier = ({ transform }) => ({ ...transform, x: 0 });

/** "Folders on your Overview": the owner's picks for the Folders section, in order. */
export function OverviewFoldersInput({
  userId,
  value = [],
  onChange,
}: {
  userId: number;
  value?: number[];
  onChange: (folderIds: number[]) => void;
}) {
  const { data, isLoading } = trpc.profileFolders.getAll.useQuery({ userId });
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 8 } }));

  if (isLoading) return <Loader size="sm" />;
  const folders = overviewFolders(data?.rows ?? [], undefined);
  if (!folders.length)
    return (
      <Text size="xs" c="dimmed">
        You have no folders yet. Create one on your Folders tab.
      </Text>
    );

  const byId = new Map(folders.map((folder) => [folder.id, folder]));
  const picked = value.filter((id) => byId.has(id));
  const unpicked = folders.filter((folder) => !picked.includes(folder.id));
  const full = picked.length >= profileFolderLimits.foldersPerRow;

  const handleDragEnd = ({ active, over }: DragEndEvent) => {
    if (!over || active.id === over.id) return;
    const ids = picked.map(String);
    onChange(arrayMove(picked, ids.indexOf(String(active.id)), ids.indexOf(String(over.id))));
  };

  return (
    <Stack gap="xs">
      <Text size="sm" fw={500}>
        Folders on your Overview
      </Text>
      {picked.length === 0 ? (
        <Text size="xs" c="dimmed">
          None picked: the section shows all your folders, in your Folders tab&apos;s order.
        </Text>
      ) : (
        <DndContext
          sensors={sensors}
          collisionDetection={rectIntersection}
          onDragEnd={handleDragEnd}
          modifiers={[restrictToVerticalAxis]}
        >
          <SortableContext items={picked.map(String)} strategy={verticalListSortingStrategy}>
            <Stack gap={4}>
              {picked.map((id) => {
                const name = byId.get(id)?.name ?? '';
                return (
                  <SortableHandleRow
                    key={id}
                    id={String(id)}
                    handle={<IconArrowsMoveVertical size={16} />}
                    handleLabel={`Reorder ${name}`}
                    className="rounded-md border border-solid border-gray-3 px-2 py-1 dark:border-dark-4"
                  >
                    <Group justify="space-between" wrap="nowrap">
                      <Text size="sm" lineClamp={1}>
                        {name}
                      </Text>
                      <ActionIcon
                        variant="subtle"
                        color="gray"
                        size="sm"
                        aria-label={`Remove ${name}`}
                        onClick={() => onChange(picked.filter((x) => x !== id))}
                      >
                        <IconX size={14} />
                      </ActionIcon>
                    </Group>
                  </SortableHandleRow>
                );
              })}
            </Stack>
          </SortableContext>
        </DndContext>
      )}
      {unpicked.length > 0 && (
        <Group gap={6}>
          {unpicked.map((folder) => (
            <Button
              key={folder.id}
              size="compact-xs"
              variant="light"
              radius="xl"
              leftSection={<IconPlus size={12} />}
              disabled={full}
              onClick={() => onChange([...picked, folder.id])}
            >
              {folder.name}
            </Button>
          ))}
        </Group>
      )}
    </Stack>
  );
}
