import { ActionIcon, Badge, Group, Progress, Text } from '@mantine/core';
import { IconDownload } from '@tabler/icons-react';
import { useState } from 'react';
import { BuzzTransactionButton } from '~/components/Buzz/BuzzTransactionButton';
import { CopyButton } from '~/components/CopyButton/CopyButton';
import { Tooltip } from '~/components/MantineOverlays';
import { NextLink as Link } from '~/components/NextLink/NextLink';
import type { MyQuant } from '~/components/QuantStudio/my-quants';
import {
  downloadQuant,
  isRefusal,
  quantExpiresAt,
  useMyQuants,
  useIsSubmitHeld,
  useQuantQuotes,
  useStartQuants,
} from '~/components/QuantStudio/my-quants';
import { QUANT_BUZZ_TYPES, quantFormatLabel } from '~/shared/constants/quant-studio.constants';
import { formatDate } from '~/utils/date-helpers';
import { showErrorNotification, showSuccessNotification } from '~/utils/notifications';

const STATE_BADGE: Partial<Record<MyQuant['state'], { label: string; color: string }>> = {
  ready: { label: 'Ready', color: 'green' },
  failed: { label: 'Failed', color: 'red' },
  blocked: { label: 'Blocked', color: 'red' },
  expired: { label: 'Expired', color: 'gray' },
};

/** The workflow id, for a support report or for debugging a quant. */
function CopyWorkflowIdButton({ workflowId }: { workflowId: string }) {
  return (
    <CopyButton value={workflowId}>
      {({ copied, copy, Icon, color }) => (
        <Tooltip label={copied ? 'Copied' : 'Copy workflow id'} withArrow>
          <ActionIcon
            size="md"
            variant="subtle"
            color={color ?? 'gray'}
            aria-label="Copy workflow id"
            onClick={copy}
          >
            <Icon size={16} />
          </ActionIcon>
        </Tooltip>
      )}
    </CopyButton>
  );
}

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

function RetryButton({ quant, versionId }: { quant: MyQuant; versionId: number }) {
  const start = useStartQuants(versionId);
  const isSubmitHeld = useIsSubmitHeld();
  const [quote] = useQuantQuotes(versionId, [quant.format]);
  const retry = () =>
    start.mutate([quant.format], {
      onSuccess: ({ started, failed, unconfirmed }) => {
        if (started.length) {
          showSuccessNotification({
            title: 'Quant started',
            message: 'The new copy shows in your quants list.',
          });
          return;
        }
        if (unconfirmed) {
          showErrorNotification({
            title: 'Retry may have started',
            error: new Error('Check your quants list before retrying again.'),
          });
          return;
        }
        for (const error of failed) showErrorNotification({ title: 'Quant not started', error });
      },
    });
  if (quote?.error && isRefusal(quote.error)) return null;
  return (
    <BuzzTransactionButton
      size="compact-sm"
      buzzAmount={quote?.data ?? 0}
      exactAccountTypes={QUANT_BUZZ_TYPES}
      label="Retry"
      onPerformTransaction={retry}
      loading={start.isPending}
      disabled={
        isSubmitHeld(versionId, quant.format) || typeof quote?.data !== 'number' || quote.isFetching
      }
    />
  );
}

export function MyQuantRow({ quant, showModel = false }: { quant: MyQuant; showModel?: boolean }) {
  const badge = STATE_BADGE[quant.state];
  const percent = quant.progress === null ? null : Math.round(quant.progress * 100);
  const modelHref =
    quant.modelId && quant.modelVersionId
      ? `/models/${quant.modelId}?modelVersionId=${quant.modelVersionId}`
      : undefined;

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
  if (quant.state === 'running' && quant.queued)
    detail = (
      <Text size="xs" c="dimmed">
        Queued
      </Text>
    );
  else if (quant.state === 'running') {
    // The estimate runs out before the step does; a full bar that never moves reads as stuck.
    const indeterminate = percent === null || percent >= 100;
    detail = (
      <>
        <Progress
          value={indeterminate ? 100 : percent}
          animated={indeterminate}
          striped={indeterminate}
          size="sm"
          color="violet"
          mt={4}
        />
        <Text size="xs" c="dimmed">
          {percent === null
            ? 'Starting…'
            : percent >= 100
            ? 'Saving your copy. This can take several minutes.'
            : `${percent}%`}
        </Text>
      </>
    );
  } else if (quant.state === 'ready')
    detail = (
      <Text size="xs" c="dimmed">
        Available until {formatDate(quantExpiresAt(quant), 'MMM D')}
      </Text>
    );
  else if (quant.state === 'failed')
    detail = (
      <Text size="xs" c="dimmed">
        {[
          quant.timedOut ? "Didn't start in time" : null,
          quant.refunded ? `⚡ ${quant.refunded.toLocaleString()} refunded` : null,
        ]
          .filter(Boolean)
          .join(' · ') || "Couldn't be made"}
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
      <CopyWorkflowIdButton workflowId={quant.workflowId} />
      {quant.state === 'ready' && <DownloadQuantButton quant={quant} />}
      {quant.state === 'failed' && quant.modelVersionId && !superseded ? (
        <RetryButton quant={quant} versionId={quant.modelVersionId} />
      ) : null}
    </Group>
  );
}
