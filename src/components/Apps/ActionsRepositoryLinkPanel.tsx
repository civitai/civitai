import { Alert, Anchor, Badge, Button, Card, Group, Stack, Text, Title } from '@mantine/core';
import { IconAlertTriangle, IconBrandGithub } from '@tabler/icons-react';
import { showErrorNotification, showSuccessNotification } from '~/utils/notifications';
import { trpc } from '~/utils/trpc';

const TAG_PREFIX = 'refs/tags/';

/**
 * The app owner's GitHub Actions link: the GitHub repository whose workflows may submit this app
 * with a personal API key (the `civitai/app-submit-action` Action). Each refused run from another
 * repository is listed with its run facts, so the owner can tell their own workflow from someone
 * else's before linking it.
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
  const { available, linked, proposals, multipleRepositories, usedFromUnlinkedRepository } =
    query.data;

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
            {usedFromUnlinkedRepository && (
              <Alert color="red" variant="light" icon={<IconAlertTriangle size={16} />}>
                An API key on this account was used from a repository you did not link. If you
                don&apos;t recognise it, revoke your API keys.
              </Alert>
            )}
            {multipleRepositories && (
              <Alert color="orange" variant="light" icon={<IconAlertTriangle size={16} />}>
                More than one GitHub repository has tried to submit this app. Link only the one you
                own, and revoke your API keys if you don&apos;t recognise the others.
              </Alert>
            )}
            {proposals.map((p) => (
              <Alert key={p.repositoryId} color="yellow" variant="light">
                <Stack gap={4}>
                  <Text size="sm" fw={600}>
                    <code>{p.repository}</code>
                  </Text>
                  <Text size="xs">
                    GitHub owner <code>{p.ownerLogin}</code> · repository id {p.repositoryId}
                  </Text>
                  <Text size="xs">
                    Workflow <code>{p.workflowRef.split('@')[0]}</code> · tag{' '}
                    <code>
                      {p.ref.startsWith(TAG_PREFIX) ? p.ref.slice(TAG_PREFIX.length) : p.ref}
                    </code>{' '}
                    ·{' '}
                    <Anchor
                      href={`https://github.com/${p.repository}/actions/runs/${p.runId}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      size="xs"
                    >
                      the run
                    </Anchor>
                  </Text>
                  <Text size="xs">
                    Tried to submit {new Date(p.proposedAt).toLocaleString()} with{' '}
                    {p.proposedByOwner ? 'your API key' : 'a collaborator’s API key'}, and was
                    refused.
                  </Text>
                  {p.ownedByYourGitHubAccount !== null && (
                    <Badge
                      size="sm"
                      variant="light"
                      color={p.ownedByYourGitHubAccount ? 'green' : 'gray'}
                    >
                      {p.ownedByYourGitHubAccount
                        ? 'Owned by your GitHub account'
                        : 'Not owned by your GitHub account'}
                    </Badge>
                  )}
                  <Group>
                    <Button
                      size="xs"
                      loading={confirm.isPending}
                      onClick={() => confirm.mutate({ appBlockId, repositoryId: p.repositoryId })}
                    >
                      Link {p.repository}
                    </Button>
                  </Group>
                  <Text size="xs" c="dimmed">
                    Link it only if this is your repository and you recognise the run.
                  </Text>
                </Stack>
              </Alert>
            ))}
          </>
        )}
      </Stack>
    </Card>
  );
}
