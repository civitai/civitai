import { Alert, Button, Card, Group, Stack, Text, Title } from '@mantine/core';
import { IconBrandGithub } from '@tabler/icons-react';
import { showErrorNotification, showSuccessNotification } from '~/utils/notifications';
import { trpc } from '~/utils/trpc';

/**
 * The app owner's GitHub Actions link: the GitHub repository whose workflows may submit this app
 * with a personal API key (the `civitai/app-submit-action` Action). A refused submit from another
 * repository shows up here as a proposal the owner can link.
 *
 * Owner only: for anyone else the query is refused and the panel renders nothing.
 */
export function ActionsRepositoryLinkPanel({ appBlockId }: { appBlockId: string }) {
  const utils = trpc.useUtils();
  const query = trpc.blocks.getActionsRepositoryLink.useQuery({ appBlockId }, { retry: false });
  const onDone = async (message: string) => {
    await utils.blocks.getActionsRepositoryLink.invalidate({ appBlockId });
    showSuccessNotification({ message });
  };
  const confirm = trpc.blocks.confirmActionsRepositoryLink.useMutation({
    onSuccess: (repo) => onDone(`Linked ${repo.repository}`),
    onError: (error) => showErrorNotification({ error: new Error(error.message) }),
  });
  const unlink = trpc.blocks.unlinkActionsRepository.useMutation({
    onSuccess: () => onDone('Repository unlinked'),
    onError: (error) => showErrorNotification({ error: new Error(error.message) }),
  });

  if (!query.data) return null;
  const { available, linked, proposal } = query.data;

  return (
    <Card withBorder>
      <Stack gap="sm">
        <Group gap="xs">
          <IconBrandGithub size={18} />
          <Title order={4}>Submit from GitHub Actions</Title>
        </Group>
        <Text size="sm" c="dimmed">
          A personal API key can submit this app only from the GitHub repository linked here, using
          the civitai/app-submit-action Action. A key used anywhere else can&apos;t submit it.
        </Text>
        {!available ? (
          <Text size="sm">Linking a repository isn&apos;t available yet.</Text>
        ) : (
          <>
            {linked ? (
              <Group justify="space-between">
                <Text size="sm">
                  Linked: <code>{linked.repository}</code> (repository id {linked.repositoryId})
                </Text>
                <Button
                  size="xs"
                  variant="default"
                  color="red"
                  loading={unlink.isPending}
                  onClick={() => unlink.mutate({ appBlockId })}
                >
                  Unlink
                </Button>
              </Group>
            ) : (
              <Text size="sm">No repository is linked.</Text>
            )}
            {proposal && (
              <Alert color="yellow" variant="light">
                <Stack gap="xs">
                  <Text size="sm">
                    A GitHub Actions run of <code>{proposal.repository}</code> (repository id{' '}
                    {proposal.repositoryId}) tried to submit this app with your API key and was
                    refused. Link it only if this is your repository.
                  </Text>
                  <Group>
                    <Button
                      size="xs"
                      loading={confirm.isPending}
                      onClick={() =>
                        confirm.mutate({ appBlockId, repositoryId: proposal.repositoryId })
                      }
                    >
                      Link {proposal.repository}
                    </Button>
                  </Group>
                </Stack>
              </Alert>
            )}
          </>
        )}
      </Stack>
    </Card>
  );
}
