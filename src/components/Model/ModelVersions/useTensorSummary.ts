import { useQuery } from '@tanstack/react-query';
import { buildTensorMetadataUrl, type ModelTensorSummary } from '~/utils/model-tensor-metadata';

async function fetchTensorSummary(fileId: number) {
  const response = await fetch(buildTensorMetadataUrl(fileId, { summaryOnly: true }));
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { error?: string } | null;
    throw new Error(body?.error ?? 'Failed to load tensor metadata');
  }

  return (await response.json()) as ModelTensorSummary;
}

/** A model file's tensor summary (server-cached), shared by every reader of the same file. */
export function useTensorSummary(fileId: number | undefined) {
  return useQuery({
    queryKey: ['model-file-tensor-metadata', fileId, 'summary'],
    queryFn: () => fetchTensorSummary(fileId!),
    enabled: !!fileId,
    staleTime: Infinity,
    gcTime: 30 * 60 * 1000,
  });
}
