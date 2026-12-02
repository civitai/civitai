import { Button, Center, Group, Loader, Stack, Text } from '@mantine/core';
import dynamic from 'next/dynamic';

// Menu.Dropdown mounts children only while open; `keepMounted` on the menu would load this chunk
// per card.
export const LazyImageMenuItems = dynamic(
  () => import('~/components/Image/ContextMenu/ImageMenuItems').then((m) => m.ImageMenuItems),
  {
    // A failed load is shared by every menu until `retry`, so the fallback must offer one. Retry
    // refetches the same chunk URL, which cannot help once a deploy has removed it: reload can.
    loading: ({ error, retry }) =>
      error ? (
        <Stack gap={6} p="sm" align="center">
          <Text size="xs" c="dimmed">
            Couldn&apos;t load this menu.
          </Text>
          <Group gap={6}>
            <Button size="compact-xs" variant="light" onClick={() => retry?.()}>
              Retry
            </Button>
            <Button size="compact-xs" variant="subtle" onClick={() => window.location.reload()}>
              Reload page
            </Button>
          </Group>
        </Stack>
      ) : (
        <Center p="sm">
          <Loader size="xs" />
        </Center>
      ),
  }
);
