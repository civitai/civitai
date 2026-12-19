import { keepPreviousData } from '@tanstack/react-query';
import { useMemo } from 'react';
import { GENERATION_DISPUTE_STATE_MAX_IDS } from '@civitai/shared/generation-dispute';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import type { WorkflowData } from '~/shared/orchestrator/workflow-data';
import type { RouterOutput } from '~/types/router';
import { trpc } from '~/utils/trpc';

/** The requests a state read asks about: only those with a blocked output, and none with the flag off. */
export const disputeWorkflowIds = (
  workflows: readonly { id: string; blockedCount: number }[],
  enabled: boolean
): string[] =>
  enabled
    ? workflows
        .filter((w) => w.blockedCount > 0)
        .map((w) => w.id)
        .slice(0, GENERATION_DISPUTE_STATE_MAX_IDS)
    : [];

/**
 * The viewer's disputes for the loaded requests that have a blocked output, whether their disputes are
 * turned off, and the disputes left today. Asks nothing when the flag is off or no loaded request has
 * a blocked output, so an ordinary queue open costs nothing.
 */
export function useGenerationDisputes(workflows: WorkflowData[]) {
  const features = useFeatureFlags();
  const enabled = !!features.generationBlockDisputes;
  const workflowIds = useMemo(() => disputeWorkflowIds(workflows, enabled), [enabled, workflows]);
  const { data } = trpc.orchestrator.getGenerationDisputes.useQuery(
    { workflowIds },
    {
      enabled: workflowIds.length > 0,
      retry: false,
      placeholderData: keepPreviousData,
      // The global staleTime is Infinity; opening the queue re-checks (moderators rule elsewhere).
      refetchOnMount: 'always',
    }
  );
  return useMemo(() => disputesView(enabled, data), [enabled, data]);
}

/**
 * The viewer's dispute state as the generator uses it; null with the flag off whatever was read, and
 * null until it is read. Null is what every dispute surface treats as "disputes are not on".
 */
export function disputesView(enabled: boolean, data: DisputeData | null | undefined) {
  if (!enabled || !data) return null;
  return {
    byWorkflow: new Map(data.disputes.map((d) => [d.workflowId, d])),
    revokedUntil: data.revokedUntil,
    limit: data.limit,
  };
}

type DisputeData = NonNullable<RouterOutput['orchestrator']['getGenerationDisputes']>;

export type GenerationDisputes = NonNullable<ReturnType<typeof useGenerationDisputes>>;
