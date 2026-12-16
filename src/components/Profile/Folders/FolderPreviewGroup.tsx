import { Button, Center, Group, Loader, Stack, Text } from '@mantine/core';
import { useElementSize } from '@mantine/hooks';
import { getColumnCount } from '~/components/MasonryColumns/masonry.utils';
import {
  folderPreviewCardMin,
  folderPreviewCount,
  folderPreviewGap,
} from '~/components/Profile/Folders/folder-preview';

export const folderGridStyle = {
  display: 'grid',
  gridTemplateColumns: `repeat(auto-fill, minmax(${folderPreviewCardMin}px, 1fr))`,
  gap: folderPreviewGap,
};

/** One type's preview on a folder page: its newest items in whole rows of the grid. */
export function FolderPreviewGroup<T>({
  title,
  count,
  items,
  loading,
  onSeeAll,
  render,
}: {
  title: string;
  count: number;
  items: T[];
  loading: boolean;
  onSeeAll: () => void;
  render: (items: T[]) => React.ReactNode;
}) {
  const { ref, width } = useElementSize();
  const columns = getColumnCount(width, folderPreviewCardMin, Infinity, folderPreviewGap);
  const shown = items.slice(0, folderPreviewCount({ loaded: items.length, count, columns }));

  return (
    <Stack gap="xs" ref={ref}>
      <Group justify="space-between">
        <Text fw={700} size="lg" c="var(--mantine-color-bright)">
          {title}
        </Text>
        {!loading && columns > 0 && count > shown.length && (
          <Button variant="subtle" size="compact-sm" onClick={onSeeAll}>
            See all {count}
          </Button>
        )}
      </Group>
      {loading || !columns ? (
        <Center py="md">
          <Loader size="sm" />
        </Center>
      ) : shown.length === 0 ? (
        // The feeds leave out what this viewer's browsing level or hidden preferences hide.
        <Text size="sm" c="dimmed">
          None of these are available to you with your current browsing settings.
        </Text>
      ) : (
        <div style={folderGridStyle}>{render(shown)}</div>
      )}
    </Stack>
  );
}
