import { Anchor, Button, Checkbox, Group, Stack, Text } from '@mantine/core';
import Link from 'next/link';
import { useState } from 'react';
import {
  describePublishStandingNotice,
  publishStandingOfferLabel,
} from '~/components/AppBlocks/publishStandingConsent';

/**
 * The publish confirm's body where the "don't ask again" opt-in is offered: today's sentence and
 * the opt-in, unchecked by default. The handler reads the choice when the viewer presses Publish.
 */
export function PublishConfirmBody({
  message,
  appName,
  onStandingChange,
}: {
  message: string;
  appName: string | null;
  onStandingChange: (checked: boolean) => void;
}) {
  const [checked, setChecked] = useState(false);
  return (
    <Stack gap="sm">
      <Text size="sm">{message}</Text>
      <Checkbox
        size="sm"
        label={publishStandingOfferLabel(appName)}
        checked={checked}
        onChange={(e) => {
          setChecked(e.currentTarget.checked);
          onStandingChange(e.currentTarget.checked);
        }}
        data-testid="block-publish-standing-checkbox"
      />
    </Stack>
  );
}

/**
 * The notice after a publish without asking: what was published, a link to each image, and a
 * way to turn it off at once.
 */
export function PublishStandingNoticeBody({
  imageIds,
  appName,
  onTurnOff,
}: {
  imageIds: number[];
  appName: string | null;
  onTurnOff: () => void;
}) {
  const [turnedOff, setTurnedOff] = useState(false);
  return (
    <Stack gap={4} data-testid="block-publish-standing-notice">
      <Text size="sm">{describePublishStandingNotice(imageIds.length, appName)}</Text>
      <Group gap="xs">
        {imageIds.map((id, i) => (
          <Anchor
            key={id}
            component={Link}
            href={`/images/${id}`}
            target="_blank"
            size="sm"
            data-testid="block-publish-standing-notice-link"
          >
            Image {i + 1}
          </Anchor>
        ))}
      </Group>
      <Group justify="flex-end">
        <Button
          size="compact-sm"
          variant="subtle"
          disabled={turnedOff}
          onClick={() => {
            setTurnedOff(true);
            onTurnOff();
          }}
          data-testid="block-publish-standing-turn-off"
        >
          {turnedOff ? 'Turned off' : 'Turn off'}
        </Button>
      </Group>
    </Stack>
  );
}
