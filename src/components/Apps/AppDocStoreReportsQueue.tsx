import {
  Alert,
  Badge,
  Button,
  Center,
  Group,
  Loader,
  Paper,
  Select,
  Stack,
  Text,
} from '@mantine/core';
import { useState } from 'react';
import {
  DOC_STORE_ACTION_COPY,
  DOC_STORE_DATE_FORMAT,
  useDocStoreDocActions,
} from '~/components/Apps/AppDocStoreDocActions';
import { ModQueryError, isModAuthzError } from '~/components/Apps/ModQuerySurface';
import { formatDate } from '~/utils/date-helpers';
import { trpc } from '~/utils/trpc';
import type { RouterOutput } from '~/types/router';

/**
 * `/apps/review` → "Storage reports": shared documents in the App Blocks document store with
 * open reports, across every app (`apps.mod.docStore.*`). A moderator opens a document to
 * review it, then hides / unhides it, dismisses its reports (reviewed and kept), or deletes it.
 * Every action requires a reason, written to the moderation audit log.
 *
 * The review dialog and its actions are `AppDocStoreDocActions.tsx`, shared with the per-app
 * "App storage" tab. The list is capped rather than paged; when it was cut off, or an app could
 * not be read, it says so.
 */

type Row = RouterOutput['apps']['mod']['docStore']['listReported']['items'][number];
type Status = 'open' | 'hidden' | 'all';

// Shared with the per-app "App storage" tab; re-exported for the callers that import it here.
export { DOC_STORE_ACTION_COPY };

const STATUS_OPTIONS = [
  { value: 'open', label: 'Visible to the app' },
  { value: 'hidden', label: 'Hidden' },
  { value: 'all', label: 'All' },
];

export const DOC_STORE_TRUNCATED_COPY =
  'Not every reported document is shown: the list is capped per app and in total. Dismiss the reports on documents you reviewed and kept (or hide or delete the rest) and refresh to see more.';

function ReportRow({ row, onReview }: { row: Row; onReview: () => void }) {
  const author =
    row.author.kind === 'user'
      ? `${row.author.username ?? 'unknown'} (#${row.author.userId})`
      : 'the app';
  return (
    <Paper
      withBorder
      p="sm"
      data-testid="doc-store-report-row"
      data-key={`${row.appBlockId}/${row.collection}/${row.key}`}
      data-hidden={row.hidden ? 'true' : 'false'}
    >
      <Stack gap={6}>
        <Group justify="space-between" align="flex-start" wrap="nowrap">
          <Group gap="xs">
            <Text fw={600} size="sm">
              {row.appSlug}
            </Text>
            <Text size="sm" ff="monospace">
              {row.collection}/{row.key}
            </Text>
            <Badge size="xs" color="red" variant="light">
              {row.reports} report{row.reports === 1 ? '' : 's'}
            </Badge>
            {row.hidden && (
              <Badge size="xs" color="orange" variant="light" data-testid="doc-store-report-hidden">
                Hidden{row.hidden.byUsername ? ` by ${row.hidden.byUsername}` : ''}
              </Badge>
            )}
          </Group>
          <Button size="xs" variant="default" onClick={onReview}>
            Review
          </Button>
        </Group>
        <Group gap="md" wrap="wrap">
          <Text size="xs" c="dimmed">
            Author: {author}
          </Text>
          <Text size="xs" c="dimmed">
            Created {formatDate(row.createdAt, DOC_STORE_DATE_FORMAT)}
          </Text>
          <Text size="xs" c="dimmed">
            Updated {formatDate(row.updatedAt, DOC_STORE_DATE_FORMAT)}
          </Text>
        </Group>
      </Stack>
    </Paper>
  );
}

export function AppDocStoreReportsQueue() {
  const [status, setStatus] = useState<Status>('open');

  const utils = trpc.useUtils();
  const list = trpc.apps.mod.docStore.listReported.useQuery({ status }, { retry: false });
  const rows = list.data?.items ?? [];
  const actions = useDocStoreDocActions({
    onChanged: () => utils.apps.mod.docStore.listReported.invalidate(),
  });

  if (list.error && isModAuthzError(list.error)) return null;

  return (
    <Stack gap="md" data-testid="doc-store-reports-queue">
      <Group align="flex-end" gap="md" wrap="wrap">
        <Select
          label="Status"
          data={STATUS_OPTIONS}
          value={status}
          allowDeselect={false}
          onChange={(v) => setStatus((v as Status) ?? 'open')}
          w={200}
          data-testid="doc-store-reports-status"
        />
        <Button
          variant="default"
          onClick={() => list.refetch()}
          loading={list.isFetching}
          data-testid="doc-store-reports-refresh"
        >
          Refresh
        </Button>
      </Group>

      {list.isLoading ? (
        <Center py="xl">
          <Loader />
        </Center>
      ) : list.error ? (
        <ModQueryError
          error={list.error}
          onRetry={() => list.refetch()}
          isRetrying={list.isFetching}
          title="Couldn’t load storage reports"
        />
      ) : null}

      {list.data && list.data.failedApps > 0 && (
        <Alert color="red" variant="light" data-testid="doc-store-reports-failed-apps">
          {list.data.failedApps} app{list.data.failedApps === 1 ? '' : 's'} could not be read, so
          their reports are missing from this list. Refresh to try again.
        </Alert>
      )}
      {list.data?.truncated && (
        <Alert color="yellow" variant="light" data-testid="doc-store-reports-truncated">
          {DOC_STORE_TRUNCATED_COPY}
        </Alert>
      )}

      {list.isLoading || list.error ? null : !rows.length ? (
        <Text c="dimmed" py="lg" ta="center">
          No reported documents match these filters.
        </Text>
      ) : (
        <Stack gap="sm">
          {rows.map((row) => (
            <ReportRow
              key={`${row.appBlockId}/${row.collection}/${row.key}`}
              row={row}
              onReview={() => actions.review(row)}
            />
          ))}
        </Stack>
      )}

      {actions.element}
    </Stack>
  );
}
