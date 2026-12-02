import { useState } from 'react';
import { Alert, Anchor, Button, Card, Group, Stack, Text } from '@mantine/core';
import { trpc } from '~/utils/trpc';

/**
 * The listing editor's Source panel for an on-site app: make its source repo on Civitai public
 * (linked as the listing's Source) or private again. Each change asks for a confirm first, and the
 * server refuses a history its secret scan flags; its message is shown as it is.
 */
export function AppSourcePublishPanel({ appListingId }: { appListingId: string }) {
  const utils = trpc.useUtils();
  const state = trpc.appListings.getSourcePublishState.useQuery({ appListingId }, { retry: false });
  const [confirming, setConfirming] = useState<boolean | null>(null);
  const mutation = trpc.appListings.setSourcePublic.useMutation({
    onSettled: () => {
      setConfirming(null);
      void utils.appListings.getSourcePublishState.invalidate({ appListingId });
    },
  });

  const data = state.data;
  if (!data?.hasSourceRepo) return null;
  const isPublic = data.isPublic === true;

  return (
    <Card withBorder data-testid="app-source-publish-panel">
      <Stack gap="xs">
        <Text fw={600}>Source code</Text>
        {isPublic ? (
          <Text size="sm">
            Public: anyone can read it at{' '}
            <Anchor href={data.url ?? undefined} target="_blank" rel="noopener noreferrer">
              {data.url}
            </Anchor>
            {data.linked ? ', and your store listing links it as its Source.' : '.'}
          </Text>
        ) : (
          <Text size="sm">
            Private: only you and your collaborators can read it.
            {data.canPublish
              ? ' You can make it public and have your store listing link it as its Source.'
              : ' It can be made public once the app is live in the App Store.'}
          </Text>
        )}

        {confirming !== null ? (
          <Alert color={confirming ? 'yellow' : 'gray'} data-testid="app-source-publish-confirm">
            <Stack gap="xs">
              <Text size="sm">
                {confirming
                  ? 'Anyone will be able to read this app’s source code and its whole history. Who can change it stays the same. Civitai checks the history for secrets first.'
                  : 'The source becomes private again and your store listing stops linking it.'}
              </Text>
              <Group gap="xs">
                <Button
                  size="xs"
                  loading={mutation.isPending}
                  onClick={() => mutation.mutate({ appListingId, public: confirming })}
                >
                  {confirming ? 'Make it public' : 'Make it private'}
                </Button>
                <Button
                  size="xs"
                  variant="default"
                  disabled={mutation.isPending}
                  onClick={() => setConfirming(null)}
                >
                  Cancel
                </Button>
              </Group>
            </Stack>
          </Alert>
        ) : isPublic ? (
          <Group>
            <Button size="xs" variant="default" onClick={() => setConfirming(false)}>
              Make source private
            </Button>
          </Group>
        ) : data.canPublish ? (
          <Group>
            <Button size="xs" onClick={() => setConfirming(true)}>
              Make source public
            </Button>
          </Group>
        ) : null}

        {mutation.error ? (
          <Alert color="red" data-testid="app-source-publish-error">
            {mutation.error.message}
          </Alert>
        ) : null}
      </Stack>
    </Card>
  );
}
