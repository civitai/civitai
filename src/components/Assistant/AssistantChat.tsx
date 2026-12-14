import type { CardProps } from '@mantine/core';
import { Card } from '@mantine/core';
import type { CSSProperties } from 'react';
import { useCurrentUserSettings } from '~/components/UserSettings/hooks';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { CivBotChat } from '~/components/Assistant/CivBotChat';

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
      }}
      p={0}
      {...cardProps}
    >
      <CivBotChat personality={assistantPersonality ?? 'civbot'} />
    </Card>
  );
}
