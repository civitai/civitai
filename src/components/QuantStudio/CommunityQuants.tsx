import { ActionIcon, Badge, Button, Group, Loader, Stack, Text } from '@mantine/core';
import { IconDownload, IconPlus, IconRefresh, IconTrash } from '@tabler/icons-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { openConfirm } from '~/components/Dialog/Common/ConfirmDialog';
import { Tooltip } from '~/components/MantineOverlays';
import { NextLink as Link } from '~/components/NextLink/NextLink';
import { quantStudioNewHref } from '~/shared/constants/quant-studio.constants';
import type { QuantShareStatus } from '~/shared/constants/quant-studio.constants';
import { showErrorNotification } from '~/utils/notifications';
import { formatKBytes } from '~/utils/number-helpers';

type CommunityQuant = {
  id: number;
  format: string;
  sizeKB: number;
  status: Exclude<QuantShareStatus, 'removed'>;
  createdAt: string;
  user: { id: number; username: string | null };
};

async function readError(response: Response, fallback: string) {
  const body = (await response.json().catch(() => null)) as { error?: string } | null;
  return new Error(body?.error ?? fallback);
}

async function fetchCommunityQuants(versionId: number) {
  const response = await fetch(`/api/v1/model-versions/${versionId}/quants`);
  if (!response.ok) throw await readError(response, 'Failed to load community quants');
  return (await response.json()) as CommunityQuant[];
}

/**
 * The quants shared on this version's page (Quant Studio). Fetched only once `open`; ready rows
 * download through the models download route, expired ones link back to the Studio.
 */
export function CommunityQuants({
  versionId,
  open,
  canRemove,
  canQuantize,
}: {
  versionId: number;
  open: boolean;
  /** The model's creator or a moderator. */
  canRemove: boolean;
  /** Offer "Make another format": the primary file is one Quant Studio takes. */
  canQuantize: boolean;
}) {
  const queryClient = useQueryClient();
  const queryKey = ['community-quants', versionId];
  const { data, isLoading, isError, error } = useQuery({
    queryKey,
    queryFn: () => fetchCommunityQuants(versionId),
    enabled: open,
    staleTime: 60 * 1000,
  });

  const removeMutation = useMutation({
    mutationFn: async (id: number) => {
      const response = await fetch(`/api/v1/quants/${id}`, { method: 'DELETE' });
      if (!response.ok) throw await readError(response, 'Failed to remove this quant');
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey }),
    onError: (error: Error) => showErrorNotification({ title: 'Could not remove', error }),
  });

  const confirmRemove = (quant: CommunityQuant) =>
    openConfirm({
      title: 'Remove this quant?',
      message: (
        <Text size="sm">
          The {quant.format} copy by @{quant.user.username} will no longer be listed on this page.
        </Text>
      ),
      labels: { confirm: 'Remove', cancel: 'Cancel' },
      confirmProps: { color: 'red' },
      onConfirm: () => removeMutation.mutate(quant.id),
    });

  if (isLoading)
    return (
      <Group justify="center" p="sm">
        <Loader size="sm" />
      </Group>
    );
  if (isError)
    return (
      <Text size="sm" c="red" p="sm">
        {error.message}
      </Text>
    );

  return (
    <Stack gap="xs">
      {!data?.length ? (
        <Text size="sm" c="dimmed">
          No one has shared a quantized copy of this version yet.
        </Text>
      ) : (
        data.map((quant) => (
          <div key={quant.id}>
            <Group justify="space-between" wrap="nowrap" gap="sm">
              <div className="min-w-0">
                <Text size="sm">
                  <Text span fw={600}>
                    {quant.format}
                  </Text>{' '}
                  <Text span size="xs" c="dimmed">
                    · {quant.sizeKB > 0 ? formatKBytes(quant.sizeKB) : '–'}
                  </Text>
                </Text>
                <Text size="xs" c="dimmed" truncate>
                  by{' '}
                  <Link href={`/user/${quant.user.username}`} className="hover:underline">
                    @{quant.user.username}
                  </Link>
                </Text>
              </div>
              <Group gap="xs" wrap="nowrap" className="shrink-0">
                {quant.status === 'available' ? (
                  <>
                    <Badge size="sm" color="green" variant="light">
                      Ready
                    </Badge>
                    <Button
                      component="a"
                      href={`/api/download/models/${versionId}?quantId=${quant.id}`}
                      size="compact-sm"
                      variant="light"
                      leftSection={<IconDownload size={14} />}
                    >
                      Download
                    </Button>
                  </>
                ) : (
                  <>
                    <Badge size="sm" color="red" variant="light">
                      Expired
                    </Badge>
                    <Button
                      component={Link}
                      href={quantStudioNewHref(versionId, quant.format)}
                      size="compact-sm"
                      variant="light"
                      color="yellow"
                      leftSection={<IconRefresh size={14} />}
                    >
                      Re-create
                    </Button>
                  </>
                )}
                {canRemove && (
                  <Tooltip label="Remove from this page">
                    <ActionIcon
                      variant="subtle"
                      color="red"
                      aria-label="Remove"
                      loading={removeMutation.isPending && removeMutation.variables === quant.id}
                      onClick={() => confirmRemove(quant)}
                    >
                      <IconTrash size={16} />
                    </ActionIcon>
                  </Tooltip>
                )}
              </Group>
            </Group>
            {quant.status === 'expired' && (
              <Text size="xs" c="dimmed" mt={4}>
                Re-creating brings it back for everyone, credited to @{quant.user.username}. You pay
                for the re-run.
              </Text>
            )}
          </div>
        ))
      )}
      <Group justify="space-between" gap="xs">
        <Text size="xs" c="dimmed">
          Same download rules as the original. One shared copy per format.
        </Text>
        {canQuantize && (
          <Button
            component={Link}
            href={quantStudioNewHref(versionId)}
            size="compact-sm"
            variant="default"
            leftSection={<IconPlus size={14} />}
          >
            Make another format
          </Button>
        )}
      </Group>
    </Stack>
  );
}
