import { keepPreviousData } from '@tanstack/react-query';
import { useMemo } from 'react';
import { POSTED_OUTPUTS_MAX_IDS } from '~/shared/constants/generation.constants';
import type { WorkflowData } from '~/shared/orchestrator/workflow-data';
import { trpc } from '~/utils/trpc';

/** The loaded queue outputs that are on one of the viewer's published posts. */
export function usePostedOutputIds(workflows: WorkflowData[]) {
  const chunks = useMemo(() => {
    const ids = workflows.flatMap((workflow) =>
      workflow.succeededOutput.map((output) => output.id)
    );
    const result: string[][] = [];
    for (let i = 0; i < ids.length; i += POSTED_OUTPUTS_MAX_IDS)
      result.push(ids.slice(i, i + POSTED_OUTPUTS_MAX_IDS));
    return result;
  }, [workflows]);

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

  const posted = queries.flatMap((query) => query.data ?? []).join(',');
  return useMemo(() => new Set(posted ? posted.split(',') : []), [posted]);
}
