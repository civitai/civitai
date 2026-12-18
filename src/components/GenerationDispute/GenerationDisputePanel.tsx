import { Badge, Button, Text } from '@mantine/core';
import { disputableOutputs, withinDisputeWindow } from '@civitai/shared/generation-dispute';
import { openGenerationDisputeModal } from '~/components/Dialog/triggers/generation-dispute';
import type { GenerationDisputes } from '~/components/GenerationDispute/useGenerationDisputes';
import { formatDate } from '~/utils/date-helpers';
import { pluralize } from '~/shared/utils/pluralize';

/** What the generator offers under a request's hidden outputs: the dispute action, or its state. */
export type DisputeOffer =
  | { kind: 'dispute'; remaining: number | null; limit: number | null }
  | { kind: 'disabled'; why: string }
  /** Blocked for something a new rating cannot change: said, not offered. */
  | { kind: 'notDisputable' }
  | { kind: 'none' };

/**
 * What a request's orange flag does: without disputes (the flag off for this viewer, or their state not
 * read) it opens the old external review form, exactly as before; with them, it opens the in-app
 * dispute while one can be filed, and is hidden otherwise.
 */
export function blockedOutputsAction(
  request: { id: string; createdAt: Date | string; blockedReasons: string[] },
  disputes: GenerationDisputes | null
):
  | { kind: 'legacyForm' }
  | { kind: 'dispute'; offer: Extract<DisputeOffer, { kind: 'dispute' }> }
  | null {
  if (!disputes) return { kind: 'legacyForm' };
  const offer = disputeOffer(request, disputes);
  return offer.kind === 'dispute' ? { kind: 'dispute', offer } : null;
}

export function disputeOffer(
  request: { id: string; createdAt: Date | string; blockedReasons: string[] },
  disputes: GenerationDisputes
): DisputeOffer {
  if (disputes.byWorkflow.has(request.id)) return { kind: 'none' };
  // Past the window the request is about to leave the orchestrator: nothing left to rule on.
  if (!withinDisputeWindow(request.createdAt)) return { kind: 'none' };
  // The server's rule, on the reasons the generator shows: a child-safety block offers nothing at all.
  const covered = disputableOutputs(
    request.blockedReasons.map((blockedReason, i) => ({ id: String(i), blockedReason }))
  );
  if (!covered.ok) return { kind: covered.reason === 'childSafety' ? 'none' : 'notDisputable' };
  if (disputes.revokedUntil)
    return {
      kind: 'disabled',
      why: `Disputes are turned off for your account until ${formatDate(
        disputes.revokedUntil
      )}. Contact support if you think this is a mistake.`,
    };
  const { limit } = disputes;
  if (limit?.remaining === 0)
    return {
      kind: 'disabled',
      why: `You've used all ${limit.limit} disputes for today.${
        limit.nextAt ? ` More are available from ${formatDate(limit.nextAt, 'h:mm A')}.` : ''
      }`,
    };
  return { kind: 'dispute', remaining: limit?.remaining ?? null, limit: limit?.limit ?? null };
}

export const openDisputeFor = (
  request: {
    id: string;
    blockedCount: number;
    transactions: { accountType?: string | null; type?: string }[];
  },
  offer: Extract<DisputeOffer, { kind: 'dispute' }>
) =>
  openGenerationDisputeModal({
    workflowId: request.id,
    hiddenCount: request.blockedCount,
    greenPaid: request.transactions.some(
      (t) => t.type?.toLowerCase() === 'debit' && t.accountType?.toLowerCase() === 'green'
    ),
    remaining: offer.remaining,
    limit: offer.limit,
  });

/** The dispute row under a request's hidden outputs. Renders nothing with the flag off. */
export function GenerationDisputePanel({
  request,
  disputes,
}: {
  request: {
    id: string;
    createdAt: Date | string;
    blockedCount: number;
    blockedReasons: string[];
    transactions: { accountType?: string | null; type?: string }[];
  };
  disputes: GenerationDisputes | null;
}) {
  if (!disputes) return null;
  const dispute = disputes.byWorkflow.get(request.id);
  if (dispute) {
    if (dispute.status === 'Pending')
      return (
        <div className="flex flex-wrap items-center gap-2" style={{ gridColumn: '1 / -1' }}>
          <Badge color="yellow" variant="light">
            Dispute pending
          </Badge>
          <Text size="xs" c="dimmed">
            A moderator will review the whole request.
          </Text>
        </div>
      );
    const refunds = Object.entries(dispute.refunded ?? {}).filter(([, amount]) => amount > 0);
    return (
      <div className="flex flex-col gap-1" style={{ gridColumn: '1 / -1' }}>
        <Badge
          color={
            dispute.status === 'Overturned' ? 'green' : dispute.status === 'Upheld' ? 'red' : 'gray'
          }
          variant="light"
          className="self-start"
        >
          {dispute.status === 'Overturned'
            ? 'Dispute overturned'
            : dispute.status === 'Upheld'
            ? 'Dispute upheld'
            : 'Dispute expired'}
        </Badge>
        <Text size="xs">
          {dispute.status === 'Expired'
            ? 'The request expired before a moderator could review it.'
            : [dispute.reason, dispute.message].filter(Boolean).join('. ')}
        </Text>
        {dispute.status === 'Overturned' && (
          <Text size="xs" c="dimmed">
            {refunds.length
              ? `${refunds
                  .map(([account, amount]) => `⚡${amount} ${account}`)
                  .join(', ')} refunded.`
              : `No Buzz refunded${dispute.refundNote ? `: ${dispute.refundNote}` : ''}.`}
          </Text>
        )}
        {dispute.status === 'Upheld' && (
          <Text size="xs" c="dimmed">
            This request has had its dispute, so it can&apos;t be disputed again.
          </Text>
        )}
      </div>
    );
  }

  const offer = disputeOffer(request, disputes);
  if (offer.kind === 'none') return null;
  if (offer.kind === 'notDisputable')
    return (
      <Text size="xs" c="dimmed" style={{ gridColumn: '1 / -1' }}>
        Can&apos;t be disputed: it&apos;s hidden for a reason a moderator&apos;s new rating
        can&apos;t change.
      </Text>
    );
  return (
    <div className="flex flex-wrap items-center gap-2" style={{ gridColumn: '1 / -1' }}>
      <Button
        size="compact-sm"
        variant="light"
        color="orange"
        disabled={offer.kind === 'disabled'}
        onClick={offer.kind === 'dispute' ? () => openDisputeFor(request, offer) : undefined}
      >
        Dispute this block
      </Button>
      <Text size="xs" c="dimmed">
        {offer.kind === 'disabled'
          ? offer.why
          : offer.remaining !== null && offer.limit !== null
          ? `${offer.remaining} of ${offer.limit} disputes left today · ${pluralize(
              request.blockedCount,
              'hidden output'
            )}`
          : pluralize(request.blockedCount, 'hidden output')}
      </Text>
    </div>
  );
}
