import { Badge, Button, Card, Group, Stack, Table, Text } from '@mantine/core';
import { IconChevronDown, IconChevronUp } from '@tabler/icons-react';
import Link from 'next/link';
import { useState } from 'react';

import { ModQueryError } from '~/components/Apps/ModQuerySurface';
import { compactRelativeAgeOf } from '~/components/Apps/reviewRelativeTime';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import {
  REVIEW_BUILD_GATE_LABELS,
  type ReviewBuildGate,
} from '~/shared/constants/app-review-build-gate';
import { trpc } from '~/utils/trpc';

/**
 * THE BUILD GATE's deliberate view: the pending on-site submissions the queue does NOT show,
 * because their build is still being checked (queued, building, retrying, waiting for the
 * author's daily allowance) or the app's own build failed. Collapsed by default and read only
 * when opened, so the queue stays what a moderator can act on. Each row opens the review page,
 * where the preview, its failure and the build output are visible and Approve stays refused.
 */
export function UnverifiedSubmissionsPanel({ count }: { count: number | null | undefined }) {
  const features = useFeatureFlags();
  const [open, setOpen] = useState(false);
  const query = trpc.blocks.listPendingRequests.useQuery(
    { limit: 50, view: 'unverified' },
    { enabled: open && !!features?.appBlocks, retry: false }
  );
  if (!features?.appBlocks) return null;
  if (!open && !count) return null;
  const items = (query.data?.items ?? []) as Array<{
    id: string;
    slug: string;
    version: string;
    submittedAt: string | Date;
    buildGate?: ReviewBuildGate | null;
    previewState?: string | null;
  }>;
  return (
    <Card withBorder padding="sm" data-testid="apps-review-unverified-panel">
      <Group justify="space-between" wrap="nowrap">
        <Text size="sm" c="dimmed">
          {count ?? 0} on-site submission{count === 1 ? '' : 's'} not in the queue: build still
          being checked, or the app&apos;s own build failed.
        </Text>
        <Button
          size="xs"
          variant="subtle"
          rightSection={open ? <IconChevronUp size={14} /> : <IconChevronDown size={14} />}
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
        >
          {open ? 'Hide' : 'Show'}
        </Button>
      </Group>
      {open && (
        <Stack gap="xs" mt="xs">
          {query.error ? (
            <ModQueryError
              error={query.error}
              onRetry={() => query.refetch()}
              isRetrying={query.isFetching}
              title="Couldn’t load submissions still being checked"
              testId="apps-review-unverified-error"
            />
          ) : items.length === 0 ? (
            <Text size="sm" c="dimmed">
              {query.isLoading ? 'Loading…' : 'None.'}
            </Text>
          ) : (
            <Table striped withRowBorders={false} verticalSpacing={4}>
              <Table.Tbody>
                {items.map((r) => (
                  <Table.Tr key={r.id}>
                    <Table.Td>
                      <Text size="sm">
                        {r.slug} v{r.version}
                      </Text>
                    </Table.Td>
                    <Table.Td>
                      <Badge
                        size="sm"
                        variant="light"
                        color={r.buildGate === 'build-failed' ? 'red' : 'blue'}
                      >
                        {r.buildGate ? REVIEW_BUILD_GATE_LABELS[r.buildGate] : 'Checking build'}
                      </Badge>
                    </Table.Td>
                    <Table.Td>
                      <Text size="xs" c="dimmed">
                        {compactRelativeAgeOf(r.submittedAt)}
                      </Text>
                    </Table.Td>
                    <Table.Td>
                      <Button
                        size="xs"
                        variant="default"
                        component={Link}
                        href={`/apps/review/${r.id}`}
                      >
                        Open
                      </Button>
                    </Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          )}
        </Stack>
      )}
    </Card>
  );
}
