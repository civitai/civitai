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
  type AgentReviewApproveGate,
  agentReviewApproveGate,
  agentReviewOverrideReasonValid,
  agentReviewRunningRefusal,
} from '~/shared/utils/agent-review-approve-gate';
import { countFlaggingFindings } from '~/shared/utils/agent-review-findings';
import { useStartAgentReview } from '~/components/Apps/useStartAgentReview';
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
        agentReviewApproveGate(query.state.data?.[0]) === 'running' &&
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
    newest,
    newestStatus: newest?.status ?? null,
    newestSectionsOk: newest?.sectionsOk ?? null,
    flaggingFindings: countFlaggingFindings(newest?.severities),
    blocked,
    overrideReason,
    setOverrideReason,
    approveInput:
      gate === 'override' ? { agentReviewOverrideReason: overrideReason.trim() } : undefined,
  };
}

function overrideMessage({
  newestStatus,
  newestSectionsOk,
  flaggingFindings: n,
}: ReturnType<typeof useAgentReviewApproveGate>): string {
  if (newestStatus == null) return 'No agentic review has run for this version.';
  if (newestStatus === 'complete' && newestSectionsOk === true && n === 0)
    return 'The impersonation check did not complete.';
  if (newestStatus === 'complete')
    return newestSectionsOk === true
      ? `The agentic review has ${n} finding${
          n === 1 ? '' : 's'
        } rated medium or worse, or not rated.`
      : 'An analysis in the agentic review did not complete.';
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
  const startMut = useStartAgentReview(publishRequestId);

  if (state.gate === 'running')
    return (
      <Alert color="blue" variant="light" data-testid="apps-review-approve-agent-running">
        {agentReviewRunningRefusal(state.newest)}
      </Alert>
    );
  if (state.gate !== 'override') return null;
  return (
    <Alert color="red" variant="light" data-testid="apps-review-approve-agent-gate">
      <Stack gap="xs">
        <Group justify="space-between" wrap="nowrap" gap="xs">
          <Text size="sm">{overrideMessage(state)}</Text>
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
          placeholder="Why it is safe to approve despite the above. Not shown to the developer."
          testId="apps-review-approve-agent-override-reason"
          minRows={2}
          maxRows={6}
        />
      </Stack>
    </Alert>
  );
}
