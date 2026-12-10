import {
  Alert,
  Autocomplete,
  Badge,
  Button,
  Center,
  Group,
  Loader,
  NumberInput,
  Paper,
  SegmentedControl,
  Stack,
  Text,
  TextInput,
  Title,
} from '@mantine/core';
import { useMemo, useState } from 'react';
import {
  DOC_STORE_DATE_FORMAT,
  DocStoreActionLogRow,
  useDocStoreDocActions,
  userLabel,
} from '~/components/Apps/AppDocStoreDocActions';
import { ModQueryError, isModAuthzError } from '~/components/Apps/ModQuerySurface';
import { ReasonGatedActionModal } from '~/components/Apps/ReasonGatedActionModal';
import { APP_STORAGE_COLLECTION_NAME_RE } from '~/shared/constants/block-storage.constants';
import { formatDate } from '~/utils/date-helpers';
import { showErrorNotification, showSuccessNotification } from '~/utils/notifications';
import { trpc } from '~/utils/trpc';
import type { RouterOutput } from '~/types/router';

/**
 * `/apps/review?tab=storage-reports&view=app&app=<AppBlock.id>` — "App content" → "By app": ONE
 * collection of ONE app's shared documents in the App Blocks document store, most recently
 * updated first, reported or not; All (hidden ones included) or Hidden only
 * (`apps.mod.docStore.listByApp`). Reached from "Moderate this app" in the app chrome (moderators
 * only), or by entering an app id here. The collection is required: the server reads one
 * collection's index range at a time, never a sort of the whole app. The app's declared shared
 * collections are offered (`appCollections`); the first is chosen.
 *
 * A document opens in the same review dialog as the Reported view, with the same hide / unhide /
 * dismiss / delete actions (`AppDocStoreDocActions.tsx`). The dialog shows the document's data as
 * JSON text only; it renders no media. Filtering by an author offers "Hide all visible by this
 * author" in this collection (`bulkHideByAuthor`) for a spam wave: each document is hidden and
 * audited as if one by one, up to a bound per click. The moderation log below the list reads
 * those audit rows back (`modActions`), so it also shows what was DELETED, and by whom.
 */

type BrowseRow = RouterOutput['apps']['mod']['docStore']['listByApp']['items'][number];

export const APP_STORAGE_BULK_HIDE_COPY = {
  title: 'Hide every visible document by this author?',
  body: 'Each of their visible documents in this collection of this app is hidden, as if one by one, and recorded in the moderation audit log. You can unhide them one at a time.',
  button: 'Hide all',
};

type Status = 'all' | 'hidden';
type Filters = { authorUid?: number; status: Status };

function AppPicker({ onOpenApp }: { onOpenApp: (appBlockId: string) => void }) {
  const [value, setValue] = useState('');
  const id = value.trim();
  return (
    <Stack gap="sm" data-testid="app-storage-picker">
      <Text size="sm" c="dimmed">
        Open an app from the “Moderate this app” item in its menu, or enter its app block id.
      </Text>
      <Group align="flex-end" gap="sm">
        <TextInput
          label="App block id"
          value={value}
          onChange={(e) => setValue(e.currentTarget.value)}
          w={320}
          data-testid="app-storage-app-input"
        />
        <Button disabled={!id} onClick={() => onOpenApp(id)}>
          Open
        </Button>
      </Group>
    </Stack>
  );
}

function DocRow({
  row,
  onReview,
  onFilterAuthor,
}: {
  row: BrowseRow;
  onReview: () => void;
  onFilterAuthor: ((uid: number) => void) | null;
}) {
  const authorUid = row.author.kind === 'user' ? row.author.userId : null;
  return (
    <Paper
      withBorder
      p="sm"
      data-testid="app-storage-row"
      data-key={`${row.collection}/${row.key}`}
      data-hidden={row.hidden ? 'true' : 'false'}
    >
      <Stack gap={6}>
        <Group justify="space-between" align="flex-start" wrap="nowrap">
          <Group gap="xs">
            <Text size="sm" ff="monospace">
              {row.collection}/{row.key}
            </Text>
            {row.reports > 0 && (
              <Badge size="xs" color="red" variant="light">
                {row.reports} report{row.reports === 1 ? '' : 's'}
              </Badge>
            )}
            {row.hidden && (
              <Badge size="xs" color="orange" variant="light" data-testid="app-storage-row-hidden">
                Hidden by{' '}
                {userLabel({ userId: row.hidden.byUserId, username: row.hidden.byUsername })} ·{' '}
                {formatDate(row.hidden.at, DOC_STORE_DATE_FORMAT)}
              </Badge>
            )}
          </Group>
          <Button size="xs" variant="default" onClick={onReview}>
            Review
          </Button>
        </Group>
        <Group gap="md" wrap="wrap">
          <Text size="xs" c="dimmed">
            Author: {row.author.kind === 'user' ? userLabel(row.author) : 'the app'}
          </Text>
          {authorUid !== null && onFilterAuthor && (
            <Button
              size="compact-xs"
              variant="subtle"
              onClick={() => onFilterAuthor(authorUid)}
              data-testid="app-storage-filter-author"
            >
              Only this author
            </Button>
          )}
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

function ActionLog({ appBlockId }: { appBlockId: string }) {
  const log = trpc.apps.mod.docStore.modActions.useInfiniteQuery(
    { appBlockId, limit: 25 },
    { getNextPageParam: (last) => last.nextCursor ?? undefined, retry: false }
  );
  const items = useMemo(() => log.data?.pages.flatMap((p) => p.items) ?? [], [log.data]);
  return (
    <Stack gap="xs" data-testid="app-storage-action-log">
      <Title order={5}>Moderation log</Title>
      {log.isLoading ? (
        <Loader size="sm" />
      ) : log.error ? (
        <Text size="sm" c="red">
          Could not load the moderation log: {log.error.message}
        </Text>
      ) : !items.length ? (
        <Text size="sm" c="dimmed">
          No moderator has acted on this app’s storage.
        </Text>
      ) : (
        <>
          {items.map((item) => (
            <DocStoreActionLogRow key={item.id} item={item} showTarget />
          ))}
          {log.hasNextPage && (
            <Button
              variant="default"
              size="xs"
              onClick={() => log.fetchNextPage()}
              loading={log.isFetchingNextPage}
              w="fit-content"
            >
              Load more
            </Button>
          )}
        </>
      )}
    </Stack>
  );
}

const STATUS_OPTIONS = [
  { value: 'all', label: 'All' },
  { value: 'hidden', label: 'Hidden' },
];

function Browse({ appBlockId }: { appBlockId: string }) {
  const [filters, setFilters] = useState<Filters>({ status: 'all' });
  const [collection, setCollection] = useState<string | null>(null);
  const [draftAuthor, setDraftAuthor] = useState<string | number>('');
  const [bulkOpen, setBulkOpen] = useState(false);
  const [reason, setReason] = useState('');

  const utils = trpc.useUtils();
  const meta = trpc.apps.mod.docStore.appCollections.useQuery({ appBlockId }, { retry: false });
  const declared = meta.data?.collections ?? [];
  // The chosen collection, else the first one the manifest declares.
  const active = collection ?? declared[0] ?? null;
  const activeValid = active !== null && APP_STORAGE_COLLECTION_NAME_RE.test(active);
  const list = trpc.apps.mod.docStore.listByApp.useInfiniteQuery(
    { appBlockId, collection: active ?? '', ...filters },
    {
      enabled: activeValid,
      getNextPageParam: (last) => last.nextCursor ?? undefined,
      retry: false,
    }
  );
  const rows = useMemo(() => list.data?.pages.flatMap((p) => p.items) ?? [], [list.data]);
  const slug = meta.data?.app.slug ?? list.data?.pages[0]?.app.slug;
  const refreshAll = () =>
    Promise.all([
      utils.apps.mod.docStore.listByApp.invalidate(),
      utils.apps.mod.docStore.modActions.invalidate(),
    ]);
  const actions = useDocStoreDocActions({ onChanged: refreshAll });

  const bulkHide = trpc.apps.mod.docStore.bulkHideByAuthor.useMutation({
    onSuccess: async (out) => {
      showSuccessNotification({
        message:
          `Hid ${out.hidden} document${out.hidden === 1 ? '' : 's'}` +
          (out.skipped ? `, skipped ${out.skipped} that changed or were gone` : '') +
          (out.more ? '. More remain: run it again.' : '.'),
      });
      setBulkOpen(false);
      setReason('');
      await refreshAll();
    },
    onError: (error) => {
      showErrorNotification({
        title: 'Could not hide the documents',
        error: new Error(error.message),
      });
      setBulkOpen(false);
      void refreshAll();
    },
  });

  const draftAuthorUid =
    typeof draftAuthor === 'number' && Number.isSafeInteger(draftAuthor) && draftAuthor > 0
      ? draftAuthor
      : undefined;
  const filterAuthor = (uid: number) => {
    setDraftAuthor(uid);
    setFilters((f) => ({ ...f, authorUid: uid }));
  };

  if ((list.error && isModAuthzError(list.error)) || (meta.error && isModAuthzError(meta.error)))
    return null;

  return (
    <Stack gap="md" data-testid="app-storage-browse">
      <Group gap="xs">
        <Title order={4}>{slug ?? appBlockId}</Title>
        <Text size="xs" c="dimmed" ff="monospace">
          {appBlockId}
        </Text>
      </Group>
      {meta.error && (
        <ModQueryError
          error={meta.error}
          onRetry={() => meta.refetch()}
          isRetrying={meta.isFetching}
          title="Couldn’t load this app"
        />
      )}
      <Group align="flex-end" gap="md" wrap="wrap">
        <Autocomplete
          label="Collection"
          placeholder={declared.length ? undefined : 'Collection name'}
          data={declared}
          value={active ?? ''}
          onChange={(v) => setCollection(v.trim())}
          error={active && !activeValid ? 'Not a collection name' : undefined}
          w={200}
          data-testid="app-storage-collection"
        />
        <SegmentedControl
          data={STATUS_OPTIONS}
          value={filters.status}
          onChange={(v) => setFilters((f) => ({ ...f, status: v as Status }))}
          data-testid="app-storage-status"
        />
        <NumberInput
          label="Author user id"
          placeholder="Any"
          value={draftAuthor}
          onChange={setDraftAuthor}
          min={1}
          allowDecimal={false}
          allowNegative={false}
          hideControls
          w={160}
          data-testid="app-storage-filter-author-input"
        />
        <Button
          variant="default"
          onClick={() => setFilters((f) => ({ ...f, authorUid: draftAuthorUid }))}
        >
          Apply
        </Button>
        <Button
          variant="default"
          onClick={() => list.refetch()}
          disabled={!activeValid}
          loading={list.isFetching && !list.isFetchingNextPage}
        >
          Refresh
        </Button>
      </Group>

      {filters.authorUid !== undefined && activeValid && (
        <Alert color="orange" variant="light" data-testid="app-storage-author-filter">
          <Group justify="space-between" wrap="wrap">
            <Text size="sm">
              Showing documents by user #{filters.authorUid} in {active}.
            </Text>
            <Group gap="xs">
              <Button
                size="xs"
                color="orange"
                onClick={() => setBulkOpen(true)}
                data-testid="app-storage-bulk-hide"
              >
                Hide all visible by #{filters.authorUid}
              </Button>
              <Button
                size="xs"
                variant="default"
                onClick={() => {
                  setDraftAuthor('');
                  setFilters((f) => ({ ...f, authorUid: undefined }));
                }}
              >
                Clear author
              </Button>
            </Group>
          </Group>
        </Alert>
      )}

      {!activeValid ? (
        <Text c="dimmed" py="lg" ta="center" data-testid="app-storage-pick-collection">
          {meta.isLoading ? 'Loading the app’s collections…' : 'Choose a collection to list.'}
        </Text>
      ) : list.isLoading ? (
        <Center py="xl">
          <Loader />
        </Center>
      ) : list.error ? (
        <ModQueryError
          error={list.error}
          onRetry={() => list.refetch()}
          isRetrying={list.isFetching}
          title="Couldn’t load this app’s storage"
        />
      ) : !rows.length ? (
        <Text c="dimmed" py="lg" ta="center" data-testid="app-storage-empty">
          No shared documents match these filters.
        </Text>
      ) : (
        <Stack gap="sm">
          {rows.map((row) => (
            <DocRow
              key={`${row.collection}/${row.key}`}
              row={row}
              onReview={() =>
                actions.review({
                  appBlockId,
                  appSlug: slug ?? appBlockId,
                  collection: row.collection,
                  key: row.key,
                })
              }
              onFilterAuthor={filters.authorUid === undefined ? filterAuthor : null}
            />
          ))}
          {list.hasNextPage && (
            <Button
              variant="default"
              onClick={() => list.fetchNextPage()}
              loading={list.isFetchingNextPage}
              w="fit-content"
              data-testid="app-storage-load-more"
            >
              Load more
            </Button>
          )}
        </Stack>
      )}

      <ActionLog appBlockId={appBlockId} />

      {actions.element}

      <ReasonGatedActionModal
        opened={bulkOpen}
        onCancel={() => {
          setBulkOpen(false);
          setReason('');
        }}
        title={APP_STORAGE_BULK_HIDE_COPY.title}
        busy={bulkHide.isPending}
        reason={reason}
        onReasonChange={setReason}
        reasonPlaceholder="Why this action — recorded in the moderation audit log."
        reasonTestId="app-storage-bulk-hide-reason"
        extraSlot={<Text size="sm">{APP_STORAGE_BULK_HIDE_COPY.body}</Text>}
        submitLabel={APP_STORAGE_BULK_HIDE_COPY.button}
        submitTestId="app-storage-bulk-hide-confirm"
        onSubmit={() => {
          if (filters.authorUid === undefined || !active || !activeValid) return;
          bulkHide.mutate({
            appBlockId,
            authorUid: filters.authorUid,
            collection: active,
            reason: reason.trim(),
          });
        }}
      />
    </Stack>
  );
}

export function AppDocStoreBrowse({
  appBlockId,
  onOpenApp,
}: {
  /** `AppBlock.id` from `?app=`; null shows the picker. */
  appBlockId: string | null;
  onOpenApp: (appBlockId: string) => void;
}) {
  if (!appBlockId) return <AppPicker onOpenApp={onOpenApp} />;
  // Keyed on the app, so switching apps starts from clean filters and an empty cache view.
  return <Browse key={appBlockId} appBlockId={appBlockId} />;
}
