import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Text } from '@mantine/core';
import { openConfirm } from '~/components/Dialog/Common/ConfirmDialog';
import type { QuantShareStatus } from '~/shared/constants/quant-studio.constants';
import { quantFormatLabel } from '~/shared/constants/quant-studio.constants';
import { showErrorNotification } from '~/utils/notifications';

export type CommunityQuant = {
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

export const quantDownloadHref = (versionId: number, quantId: number) =>
  `/api/download/models/${versionId}?quantId=${quantId}`;

/** The quants shared on a version (Quant Studio), and the creator's / a moderator's remove action. */
export function useCommunityQuants(versionId: number, enabled: boolean) {
  const queryClient = useQueryClient();
  const queryKey = ['community-quants', versionId];
  const { data } = useQuery({
    queryKey,
    queryFn: () => fetchCommunityQuants(versionId),
    enabled,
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

  const remove = (quant: CommunityQuant) =>
    openConfirm({
      title: 'Remove this quant?',
      message: (
        <Text size="sm">
          The {quantFormatLabel(quant.format)} copy by @{quant.user.username} will no longer be
          listed on this page.
        </Text>
      ),
      labels: { confirm: 'Remove', cancel: 'Cancel' },
      confirmProps: { color: 'red' },
      onConfirm: () => removeMutation.mutate(quant.id),
    });

  return { quants: enabled ? data ?? [] : [], remove };
}
