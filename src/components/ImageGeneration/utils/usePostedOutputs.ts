import { keepPreviousData } from '@tanstack/react-query';
import { useMemo } from 'react';
import { POSTED_OUTPUTS_MAX_IDS } from '~/shared/constants/generation.constants';
import type { WorkflowData } from '~/shared/orchestrator/workflow-data';
import { chunkIds } from '~/utils/array-helpers';
import { trpc } from '~/utils/trpc';

export type OutputPostState = 'posted' | 'entered';

/** The loaded queue outputs that are on one of the viewer's published or scheduled posts, or are their Crucible entries. */
export function usePostedOutputs(workflows: WorkflowData[]) {
  const chunks = useMemo(
    () =>
      chunkIds(
        workflows.flatMap((workflow) => workflow.succeededOutput.map((output) => output.id)),
        POSTED_OUTPUTS_MAX_IDS
      ),
    [workflows]
  );

  const queries = trpc.useQueries((t) =>
    chunks.map((blobIds) =>
      t.orchestrator.getPostedOutputs(
        { blobIds },
        {
          retry: false,
          placeholderData: keepPreviousData,
          // The global staleTime is Infinity; opening the queue re-checks (posts change elsewhere).
          refetchOnMount: 'always',
        }
      )
    )
  );

  const posted = queries.flatMap((query) => query.data ?? []);
  const key = posted.map((p) => `${p.blobId}:${p.entered ? 1 : 0}`).join(',');
  return useMemo(
    () =>
      new Map<string, OutputPostState>(
        posted.map((p) => [p.blobId, p.entered ? 'entered' : 'posted'])
      ),
    // `key` stands for `posted`, a new array on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [key]
  );
}
