import type { CardProps } from '@mantine/core';
import { ActionIcon, Card, Group, Text } from '@mantine/core';
import {
  IconLayoutSidebarRightCollapse,
  IconLayoutSidebarRightExpand,
  IconX,
} from '@tabler/icons-react';
import type { CSSProperties } from 'react';
import { useCurrentUserSettings } from '~/components/UserSettings/hooks';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { CivBotChat } from '~/components/Assistant/CivBotChat';
import { Tooltip } from '~/components/MantineOverlays';
import { useAssistantDockStore, useAssistantPanelStore } from '~/store/assistant-panel.store';

export function AssistantChat({
  width,
  height,
  ...cardProps
}: Omit<CardProps, 'children'> & {
  width?: CSSProperties['width'];
  height?: CSSProperties['height'];
}) {
  const currentUser = useCurrentUser();
  const features = useFeatureFlags();
  const { assistantPersonality } = useCurrentUserSettings();

  if (!currentUser || !features.assistant) return null;

  const name = assistantPersonality === 'civchan' ? 'CivChan' : 'CivBot';
  return (
    <Card
      shadow="md"
      withBorder
      radius={16}
      style={{
        width,
        zIndex: 200,
        overflow: 'hidden',
        height,
        display: 'flex',
        flexDirection: 'column',
      }}
      p={0}
      {...cardProps}
    >
      <ChatHeader name={name} />
      <div className="min-h-0 flex-1">
        <CivBotChat personality={assistantPersonality ?? 'civbot'} />
      </div>
    </Card>
  );
}

/** The panel's own controls: dock it beside the page or back to the popup, and close it. */
function ChatHeader({ name }: { name: string }) {
  const docked = useAssistantDockStore((state) => state.docked);
  const dockLabel = docked ? 'Back to a popup' : 'Open as a side panel';
  return (
    <Group
      justify="space-between"
      gap="xs"
      px="sm"
      py={4}
      className="border-b border-solid border-gray-3 dark:border-dark-4"
    >
      <Text size="sm" fw={600}>
        {name}
      </Text>
      <Group gap={4}>
        <Tooltip label={dockLabel} withinPortal>
          <ActionIcon
            variant="subtle"
            color="gray"
            aria-label={dockLabel}
            className="max-sm:hidden"
            onClick={() => useAssistantDockStore.setState({ docked: !docked })}
          >
            {docked ? (
              <IconLayoutSidebarRightCollapse size={18} />
            ) : (
              <IconLayoutSidebarRightExpand size={18} />
            )}
          </ActionIcon>
        </Tooltip>
        <ActionIcon
          variant="subtle"
          color="gray"
          aria-label={`Close ${name}`}
          onClick={() => useAssistantPanelStore.setState({ opened: false })}
        >
          <IconX size={18} />
        </ActionIcon>
      </Group>
    </Group>
  );
}
