import { Button, Group, Text } from '@mantine/core';
import { showErrorNotification } from '~/utils/notifications';
import { trpc } from '~/utils/trpc';

/**
 * On /apps/activity, under an app the viewer lets spend: shown only while they let it publish
 * its outputs to its shared grid without asking, and turns that off. Not flag-gated, so an
 * opt-in can always be withdrawn.
 */
export function AppPublishStandingControl({ appBlockId }: { appBlockId: string }) {
  const utils = trpc.useUtils();
  const { data } = trpc.blocks.listMyPublishStanding.useQuery();
  const optOut = trpc.blocks.optOutPublishStanding.useMutation({
    onSuccess: () => utils.blocks.listMyPublishStanding.invalidate(),
    onError: (e) =>
      showErrorNotification({ title: 'Could not change this', error: new Error(e.message) }),
  });
  if (!data?.appBlockIds.includes(appBlockId)) return null;
  return (
    <Group justify="space-between" gap="xs" wrap="nowrap" data-testid="app-publish-standing">
      <Text size="xs">Publishes to its shared grid without asking.</Text>
      <Button
        size="compact-xs"
        variant="subtle"
        loading={optOut.isPending}
        onClick={() => optOut.mutate({ appBlockId })}
        data-testid="app-publish-standing-off"
      >
        Turn off
      </Button>
    </Group>
  );
}
