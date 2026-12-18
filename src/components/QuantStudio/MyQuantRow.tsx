import { ActionIcon, Badge, Group, Progress, Text } from '@mantine/core';
import { IconDownload } from '@tabler/icons-react';
import { useState } from 'react';
import { BuzzTransactionButton } from '~/components/Buzz/BuzzTransactionButton';
import { NextLink as Link } from '~/components/NextLink/NextLink';
import type { MyQuant } from '~/components/QuantStudio/my-quants';
import {
  downloadQuant,
  quantExpiresAt,
  useMyQuants,
  useQuantQuotes,
  useStartQuants,
} from '~/components/QuantStudio/my-quants';
import { quantFormatLabel } from '~/shared/constants/quant-studio.constants';
import { formatDate } from '~/utils/date-helpers';
import { showErrorNotification, showSuccessNotification } from '~/utils/notifications';

const STATE_BADGE: Partial<Record<MyQuant['state'], { label: string; color: string }>> = {
  ready: { label: 'Ready', color: 'green' },
  failed: { label: 'Failed', color: 'red' },
  blocked: { label: 'Blocked', color: 'red' },
  expired: { label: 'Expired', color: 'gray' },
};

export function DownloadQuantButton({ quant }: { quant: MyQuant }) {
  const [busy, setBusy] = useState(false);
  return (
    <ActionIcon
      size="md"
      variant="light"
      aria-label="Download"
      title="Download"
      loading={busy}
      onClick={async () => {
        setBusy(true);
        try {
          await downloadQuant(quant.workflowId);
        } catch (error) {
          showErrorNotification({ title: 'Could not download', error: error as Error });
        } finally {
          setBusy(false);
        }
      }}
    >
      <IconDownload size={16} />
    </ActionIcon>
  );
}

/**
 * Failed quants whose Retry started or may have, by workflowId. Module scope so the hold survives
 * the row remounting (the tracker popover closing) while a slow paid submit may still be landing.
 */
const retryHolds = new Map<string, number>();
const RETRY_HOLD_MS = 15 * 60 * 1000;
const isHeld = (workflowId: string) =>
  Date.now() - (retryHolds.get(workflowId) ?? -Infinity) < RETRY_HOLD_MS;

function RetryButton({ quant, versionId }: { quant: MyQuant; versionId: number }) {
  const start = useStartQuants(versionId);
  // Today's price, fetched fresh: the orchestrator charges its live price, not the old one.
  const [quote] = useQuantQuotes(versionId, { fresh: true, formats: [quant.format] });
  const [maybeStarted, setMaybeStarted] = useState(() => isHeld(quant.workflowId));
  const hold = () => {
    retryHolds.set(quant.workflowId, Date.now());
    setMaybeStarted(true);
  };
  const retry = () =>
    start.mutate([quant.format], {
      onSuccess: ({ started, failed, unconfirmed }) => {
        if (started.length) {
          hold();
          showSuccessNotification({
            title: 'Quant started',
            message: 'The new copy shows in your quants list.',
          });
          return;
        }
        if (unconfirmed) {
          hold();
          showErrorNotification({
            title: 'Retry may have started',
            error: new Error('Check your quants list before retrying again.'),
          });
          return;
        }
        for (const error of failed) showErrorNotification({ title: 'Quant not started', error });
      },
    });
  return (
    <BuzzTransactionButton
      size="compact-sm"
      buzzAmount={quote?.data ?? 0}
      accountTypes={['yellow', 'blue']}
      label="Retry"
      onPerformTransaction={retry}
      loading={start.isPending}
      disabled={maybeStarted || typeof quote?.data !== 'number' || quote.isFetching}
    />
  );
}

/** One of the viewer's quants: progress while it runs, Download when ready, Retry when it failed. */
export function MyQuantRow({ quant, showModel = false }: { quant: MyQuant; showModel?: boolean }) {
  const badge = STATE_BADGE[quant.state];
  const percent = quant.progress === null ? null : Math.round(quant.progress * 100);
  const modelHref =
    quant.modelId && quant.modelVersionId
      ? `/models/${quant.modelId}?modelVersionId=${quant.modelVersionId}`
      : undefined;

  // A newer copy of the same version and format replaces this failed one's Retry, even after a remount.
  const { quants } = useMyQuants();
  const superseded =
    quant.state === 'failed' &&
    quants.some(
      (q) =>
        q.modelVersionId === quant.modelVersionId &&
        q.format === quant.format &&
        q.state !== 'failed' &&
        q.createdAt > quant.createdAt
    );

  let detail: React.ReactNode = null;
  if (quant.state === 'running')
    detail = (
      <>
        <Progress
          value={percent ?? 0}
          animated={percent === null}
          striped={percent === null}
          size="sm"
          color="violet"
          mt={4}
        />
        <Text size="xs" c="dimmed">
          {percent === null ? 'Starting…' : `${percent}%`}
        </Text>
      </>
    );
  else if (quant.state === 'ready')
    detail = (
      <Text size="xs" c="dimmed">
        Available until {formatDate(quantExpiresAt(quant), 'MMM D')}
      </Text>
    );
  else if (quant.state === 'failed')
    detail = (
      <Text size="xs" c="dimmed">
        {quant.refunded ? `⚡ ${quant.refunded.toLocaleString()} refunded` : "Couldn't be made"}
      </Text>
    );
  else if (quant.state === 'blocked')
    detail = (
      <Text size="xs" c="dimmed">
        Blocked and can&apos;t be downloaded
      </Text>
    );

  return (
    <Group justify="space-between" wrap="nowrap" gap="sm" align="center">
      <div className="min-w-0 flex-1">
        {showModel && (
          <Text size="sm" fw={600} lineClamp={1}>
            {modelHref ? (
              <Link href={modelHref} className="hover:underline">
                {quant.modelName}
              </Link>
            ) : (
              quant.modelName
            )}
            {quant.versionName && (
              <Text span size="xs" c="dimmed">
                {' '}
                · {quant.versionName}
              </Text>
            )}
          </Text>
        )}
        <Group gap={6}>
          <Text size="sm" fw={showModel ? 400 : 600}>
            {quantFormatLabel(quant.format).toLowerCase()}
          </Text>
          {badge && (
            <Badge size="xs" variant="light" color={badge.color}>
              {badge.label}
            </Badge>
          )}
        </Group>
        {detail}
      </div>
      {quant.state === 'ready' && <DownloadQuantButton quant={quant} />}
      {quant.state === 'failed' && quant.modelVersionId && !superseded ? (
        <RetryButton quant={quant} versionId={quant.modelVersionId} />
      ) : null}
    </Group>
  );
}
