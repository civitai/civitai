import { Alert, Button, Group, Stack, Text } from '@mantine/core';
import { IconRefresh } from '@tabler/icons-react';
import { useState } from 'react';
import {
  AGENT_REVIEW_POLL_MS,
  MAX_CONSECUTIVE_POLL_ERRORS,
  isOnsiteReviewRequest,
} from '~/components/Apps/AgentReviewPanel';
import { ReasonGatedField } from '~/components/Apps/ReasonGatedActionModal';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import {
  HOLD_REASON_MAX,
  HOLD_REASON_MIN,
} from '~/shared/constants/publish-request-holds.constants';
import {
  AGENT_REVIEW_RUNNING_REFUSAL,
  type AgentReviewApproveGate,
  agentReviewApproveGate,
  agentReviewOverrideReasonValid,
} from '~/shared/utils/agent-review-approve-gate';
import { showErrorNotification } from '~/utils/notifications';
import { trpc } from '~/utils/trpc';

type GateState = AgentReviewApproveGate | 'off' | 'loading';

/**
 * Mirrors the server's `checkAgentReviewBeforeApprove`; change the two together. Off where the
 * agentic lane is off for this moderator.
 */
export function useAgentReviewApproveGate(
  request: Parameters<typeof isOnsiteReviewRequest>[0] & { id: string },
  pending: boolean
) {
  const features = useFeatureFlags();
  const laneOn = pending && !!features?.appBlocksAgenticReview && isOnsiteReviewRequest(request);
  const [overrideReason, setOverrideReason] = useState('');
  // Same query key as the agent review panel's run list, so both read one cache entry.
  const runsQuery = trpc.blocks.listAgentReviews.useQuery(
    { publishRequestId: request.id },
    {
      enabled: laneOn,
      retry: false,
      refetchInterval: (query) =>
        query.state.data?.[0]?.status === 'running' &&
        (query.state.fetchFailureCount ?? 0) < MAX_CONSECUTIVE_POLL_ERRORS
          ? AGENT_REVIEW_POLL_MS
          : false,
    }
  );
  const newest = runsQuery.data?.[0] ?? null;
  // A run list that cannot be read is left to the server, with the override offered.
  const gate: GateState = !laneOn
    ? 'off'
    : runsQuery.isSuccess
    ? agentReviewApproveGate(newest)
    : runsQuery.isError
    ? 'override'
    : 'loading';
  const blocked =
    gate === 'loading' ||
    gate === 'running' ||
    (gate === 'override' && !agentReviewOverrideReasonValid(overrideReason));
  return {
    gate,
    newestStatus: newest?.status ?? null,
    newestSectionsOk: newest?.sectionsOk ?? null,
    blocked,
    overrideReason,
    setOverrideReason,
    approveInput:
      gate === 'override' ? { agentReviewOverrideReason: overrideReason.trim() } : undefined,
  };
}

function overrideMessage(newestStatus: string | null, sectionsOk: boolean | null): string {
  if (newestStatus == null) return 'No agentic review has run for this version.';
  if (newestStatus === 'complete' && sectionsOk !== true)
    return 'An analysis in the agentic review did not complete.';
  if (newestStatus === 'failed') return 'The agentic review failed.';
  if (newestStatus === 'cost-capped')
    return 'The agentic review stopped at its cost cap before it finished.';
  return `The agentic review did not finish (${newestStatus}).`;
}

type NoticeProps = {
  publishRequestId: string;
  state: ReturnType<typeof useAgentReviewApproveGate>;
  disabled?: boolean;
};

/** Nothing, and no re-run mutation, unless the gate is holding Approve. */
export function AgentReviewApproveNotice(props: NoticeProps) {
  if (props.state.gate !== 'running' && props.state.gate !== 'override') return null;
  return <AgentReviewApproveNoticeBody {...props} />;
}

function AgentReviewApproveNoticeBody({ publishRequestId, state, disabled }: NoticeProps) {
  const utils = trpc.useUtils();
  const startMut = trpc.blocks.startAgentReview.useMutation({
    onSuccess: async () => {
      await Promise.all([
        utils.blocks.listAgentReviews.invalidate({ publishRequestId }),
        utils.blocks.getAgentReview.invalidate({ publishRequestId }),
      ]);
    },
    onError: (e) => {
      showErrorNotification({
        title: 'Could not re-run the agentic review',
        error: new Error(e.message),
      });
      void utils.blocks.listAgentReviews.invalidate({ publishRequestId });
    },
  });

  if (state.gate === 'running')
    return (
      <Alert color="blue" variant="light" data-testid="apps-review-approve-agent-running">
        {AGENT_REVIEW_RUNNING_REFUSAL}
      </Alert>
    );
  if (state.gate !== 'override') return null;
  return (
    <Alert color="red" variant="light" data-testid="apps-review-approve-agent-gate">
      <Stack gap="xs">
        <Group justify="space-between" wrap="nowrap" gap="xs">
          <Text size="sm">{overrideMessage(state.newestStatus, state.newestSectionsOk)}</Text>
          <Button
            size="xs"
            variant="light"
            leftSection={<IconRefresh size={14} />}
            loading={startMut.isPending}
            disabled={disabled}
            onClick={() => startMut.mutate({ publishRequestId })}
            data-testid="apps-review-approve-agent-rerun"
          >
            Re-run
          </Button>
        </Group>
        <ReasonGatedField
          value={state.overrideReason}
          onChange={state.setOverrideReason}
          disabled={disabled}
          minLength={HOLD_REASON_MIN}
          maxLength={HOLD_REASON_MAX}
          label="Approve anyway: reason (required)"
          placeholder="Why it is safe to approve without a completed agentic review. Not shown to the developer."
          testId="apps-review-approve-agent-override-reason"
          minRows={2}
          maxRows={6}
        />
      </Stack>
    </Alert>
  );
}
