import { Alert, Badge, Stack, Text } from '@mantine/core';
import { IconAlertTriangle, IconCheck, IconClock } from '@tabler/icons-react';

import { BuildExcerpt } from '~/components/Apps/DeployFailureDetail';
import type { ReviewBuildAuthorView } from '~/shared/utils/review-build-author-view';

/**
 * A PENDING version's build check, for the app's own team (the build gate). The words come from
 * `reviewBuildAuthorView`, the one author projection the CLI and App Assistant read too.
 */
export function reviewBuildCheckChip(
  view: ReviewBuildAuthorView | null | undefined,
  testId: string
) {
  if (!view) return null;
  switch (view.state) {
    case 'checking':
      return (
        <Badge color="blue" leftSection={<IconClock size={12} />} data-testid={testId}>
          checking build
        </Badge>
      );
    case 'passed':
      return (
        <Badge color="green" leftSection={<IconCheck size={12} />} data-testid={testId}>
          build passed
        </Badge>
      );
    case 'failed':
      return (
        <Badge color="red" leftSection={<IconAlertTriangle size={12} />} data-testid={testId}>
          build failed
        </Badge>
      );
  }
}

/** The block under a pending version whose own build failed: what failed, the excerpt, what to do. */
export function ReviewBuildCheckNotice({
  view,
  testId,
}: {
  view: ReviewBuildAuthorView | null | undefined;
  testId: string;
}) {
  if (!view || view.state !== 'failed') return null;
  return (
    <Alert
      color="red"
      variant="light"
      icon={<IconAlertTriangle size={16} />}
      title={view.headline}
      data-testid={testId}
    >
      <Stack gap={6}>
        {view.failedStepLabel && (
          <Text size="sm" fw={500} data-testid={`${testId}-step`}>
            Failed at: {view.failedStepLabel}
          </Text>
        )}
        <Text size="sm">{view.guidance}</Text>
        {view.excerpt && <BuildExcerpt excerpt={view.excerpt} testId={`${testId}-excerpt`} />}
      </Stack>
    </Alert>
  );
}
