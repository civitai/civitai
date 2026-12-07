import { Button, Text } from '@mantine/core';
import { IconLock } from '@tabler/icons-react';
import { LoginRedirect } from '~/components/LoginRedirect/LoginRedirect';

/** Shown in place of an image's generation data to a signed-out viewer. */
export function GenerationDataSignIn() {
  return (
    <div className="flex flex-col items-start gap-2" data-testid="generation-data-sign-in">
      <Text size="sm" c="dimmed">
        Generation data is visible to signed-in users.
      </Text>
      <LoginRedirect reason="view-generation-data">
        <Button size="xs" variant="light" leftSection={<IconLock size={14} />}>
          Sign in to see generation data
        </Button>
      </LoginRedirect>
    </div>
  );
}
