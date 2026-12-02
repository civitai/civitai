import { useState } from 'react';
import { Alert, Anchor, Button, Card, Code, Group, Stack, Text } from '@mantine/core';
import { trpc } from '~/utils/trpc';

/**
 * The listing editor's Source panel for an on-site app: publish its source as a read-only source
 * view on Civitai (linked as the listing's Source), publish its latest version, or unpublish it.
 * Each change asks for a confirm first; the server refuses files its secret scan flags, and
 * its message is shown as it is. Only the owner may publish; a moderator may only unpublish.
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

  const lift = trpc.appListings.liftSourceTakedown.useMutation({
    onSettled: () => void utils.appListings.getSourcePublishState.invalidate({ appListingId }),
  });

  const data = state.data;
  if (!data?.hasSourceRepo) return null;
  const published = data.publishedSha !== null;
  const behind = published && data.headSha !== null && data.headSha !== data.publishedSha;

  return (
    <Card withBorder data-testid="app-source-publish-panel">
      <Stack gap="xs">
        <Text fw={600}>Source code</Text>
        {published ? (
          <Text size="sm">
            Public on Civitai at{' '}
            <Anchor href={data.url ?? undefined} target="_blank" rel="noopener noreferrer">
              {data.url}
            </Anchor>{' '}
            (commit <Code>{data.publishedSha!.slice(0, 10)}</Code>, read only)
            {data.linked ? '; your store listing links it as its Source.' : '.'}
            {behind ? ' Your latest changes are not published yet.' : ''}
          </Text>
        ) : (
          <Text size="sm">
            Private: only you and your collaborators can read it.
            {data.canPublish
              ? ' You can publish it as a read-only page on Civitai that your store listing links as its Source.'
              : ''}
          </Text>
        )}

        {data.takedown ? (
          <Alert color="red" data-testid="app-source-takedown">
            <Stack gap="xs">
              <Text size="sm">
                A moderator took this source down on{' '}
                {new Date(data.takedown.at).toLocaleDateString()}
                {data.takedown.reason ? `: ${data.takedown.reason}` : ''}. It cannot be made public
                again until a moderator lifts that.
              </Text>
              {data.canLift ? (
                <Group>
                  <Button
                    size="xs"
                    loading={lift.isPending}
                    onClick={() => lift.mutate({ appListingId })}
                  >
                    Lift takedown
                  </Button>
                </Group>
              ) : null}
            </Stack>
          </Alert>
        ) : null}

        {confirming !== null ? (
          <Alert color={confirming ? 'yellow' : 'gray'} data-testid="app-source-publish-confirm">
            <Stack gap="xs">
              <Text size="sm">
                {confirming
                  ? 'Anyone who can see your app in the store will be able to read its code on Civitai, as it is now. Who can change it stays the same. Civitai checks its files for secrets first.'
                  : 'The source page comes down and your store listing stops linking it.'}
              </Text>
              <Group gap="xs">
                <Button
                  size="xs"
                  loading={mutation.isPending}
                  onClick={() => mutation.mutate({ appListingId, public: confirming })}
                >
                  {confirming ? 'Publish' : 'Unpublish'}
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
        ) : (
          <Group gap="xs">
            {data.canPublish && (!published || behind) ? (
              <Button size="xs" onClick={() => setConfirming(true)}>
                {published ? 'Publish latest' : 'Make source public'}
              </Button>
            ) : null}
            {published ? (
              <Button size="xs" variant="default" onClick={() => setConfirming(false)}>
                Make source private
              </Button>
            ) : null}
          </Group>
        )}

        {mutation.error ? (
          <Alert color="red" data-testid="app-source-publish-error">
            {mutation.error.message}
          </Alert>
        ) : null}
      </Stack>
    </Card>
  );
}
