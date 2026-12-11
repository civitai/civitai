import {
  Badge,
  Button,
  Center,
  Code,
  Divider,
  Group,
  Loader,
  Modal,
  ScrollArea,
  Stack,
  Text,
} from '@mantine/core';
import { useState } from 'react';
import { ReasonGatedActionModal } from '~/components/Apps/ReasonGatedActionModal';
import { formatDate } from '~/utils/date-helpers';
import { showErrorNotification, showSuccessNotification } from '~/utils/notifications';
import { trpc } from '~/utils/trpc';
import type { RouterOutput } from '~/types/router';

/**
 * The per-document moderator view and its actions, shared by the two views of the
 * `/apps/review` "App content" tab that reach a shared document in the App Blocks document store:
 * Reported (the cross-app report queue) and By app (one app's documents, opened from "Moderate
 * this app" in the app chrome). Both open a document the same way and act on it with the same
 * procedures (`apps.mod.docStore.*`), so the review dialog, the reason gate and the action wiring
 * live here once. The dialog shows the document's data as JSON text; it renders no media.
 *
 * Actions live in the review dialog, not on a list row, and send the revision of the document
 * the dialog SHOWS: the store refuses them if the document changed since, so a moderator can
 * never act on content they have not seen. Every action requires a reason, written to the
 * moderation audit log; the dialog also shows that log for the document.
 */

type Doc = RouterOutput['apps']['mod']['docStore']['get'];
type ModActionRow = RouterOutput['apps']['mod']['docStore']['modActions']['items'][number];
export type DocStoreAction = 'hide' | 'unhide' | 'dismiss' | 'delete';

/** What a list row hands the dialog: enough to fetch the document and title the dialog. */
export type DocStoreTarget = {
  appBlockId: string;
  appSlug: string;
  collection: string;
  key: string;
};

export const DOC_STORE_DATE_FORMAT = 'MMM D, YYYY HH:mm';

export const DOC_STORE_ACTION_COPY: Record<
  DocStoreAction,
  { button: string; title: string; body: string; done: string }
> = {
  hide: {
    button: 'Hide',
    title: 'Hide this document?',
    body: 'The app will read it as not found. Its data and counts are kept, and you can unhide it later.',
    done: 'Document hidden',
  },
  unhide: {
    button: 'Unhide',
    title: 'Unhide this document?',
    body: 'The app will read it again, with its counts. Dismissed reports stay dismissed.',
    done: 'Document unhidden',
  },
  dismiss: {
    button: 'Dismiss reports',
    title: 'Dismiss the reports on this document?',
    body: 'You reviewed it and it stays. Its open reports are closed and it leaves the queue until someone reports it again.',
    done: 'Reports dismissed',
  },
  delete: {
    button: 'Delete',
    title: 'Delete this document permanently?',
    body: 'The document and its reports are removed, and the app cannot create this key again until it is released. This cannot be undone.',
    done: 'Document deleted',
  },
};

/** How the action log names each audited action. */
export const DOC_STORE_ACTION_LOG_LABEL: Record<ModActionRow['action'], string> = {
  hide: 'Hidden',
  unhide: 'Unhidden',
  dismiss: 'Reports dismissed',
  delete: 'Deleted',
  release: 'Key released',
};

const ACTION_LOG_COLOR: Record<ModActionRow['action'], string> = {
  hide: 'orange',
  unhide: 'teal',
  dismiss: 'gray',
  delete: 'red',
  release: 'blue',
};

const targetInput = (t: DocStoreTarget) => ({
  appBlockId: t.appBlockId,
  collection: t.collection,
  key: t.key,
});

export function userLabel(user: { userId: number | null; username: string | null }): string {
  if (user.userId === null) return 'unknown';
  return `${user.username ?? 'unknown'} (#${user.userId})`;
}

/** One audit row of the action log: who did what, when, why, and whether it applied. */
export function DocStoreActionLogRow({
  item,
  showTarget,
}: {
  item: ModActionRow;
  /** Name the document (the app-wide log); the per-document log omits it. */
  showTarget: boolean;
}) {
  return (
    <Stack gap={2} data-testid="doc-store-action-log-row" data-action={item.action}>
      <Group gap="xs" wrap="wrap">
        <Badge size="xs" variant="light" color={ACTION_LOG_COLOR[item.action]}>
          {DOC_STORE_ACTION_LOG_LABEL[item.action]}
        </Badge>
        {showTarget && item.collection && item.key && (
          <Text size="xs" ff="monospace">
            {item.collection}/{item.key}
          </Text>
        )}
        <Text size="xs">by {userLabel(item.actor)}</Text>
        <Text size="xs" c="dimmed">
          {formatDate(item.createdAt, DOC_STORE_DATE_FORMAT)}
        </Text>
        {item.bulkByAuthor !== null && (
          <Badge size="xs" variant="outline" color="gray">
            bulk hide of #{item.bulkByAuthor}
          </Badge>
        )}
        {item.outcome && item.outcome !== 'applied' && (
          <Badge size="xs" variant="outline" color="red">
            {item.outcome}
          </Badge>
        )}
      </Group>
      {item.reason && (
        <Text size="xs" c="dimmed">
          {item.reason}
        </Text>
      )}
    </Stack>
  );
}

function DocHistory({ target }: { target: DocStoreTarget }) {
  const log = trpc.apps.mod.docStore.modActions.useQuery(
    { ...targetInput(target), limit: 10 },
    { retry: false, staleTime: 0, refetchOnMount: 'always' }
  );
  return (
    <Stack gap={6} data-testid="doc-store-doc-history">
      <Text size="xs" fw={600}>
        Moderation history
      </Text>
      {log.isLoading ? (
        <Loader size="xs" />
      ) : log.error ? (
        <Text size="xs" c="red">
          Could not load the history: {log.error.message}
        </Text>
      ) : !log.data?.items.length ? (
        <Text size="xs" c="dimmed">
          No moderator has acted on this document.
        </Text>
      ) : (
        log.data.items.map((item) => (
          <DocStoreActionLogRow key={item.id} item={item} showTarget={false} />
        ))
      )}
    </Stack>
  );
}

function ReviewModal({
  target,
  onClose,
  onAction,
}: {
  target: DocStoreTarget | null;
  onClose: () => void;
  /** `doc` is the document as displayed; its revision is what the action is bound to. */
  onAction: (doc: Doc, action: DocStoreAction) => void;
}) {
  // Always fetched on open, never served from a cache the app otherwise keeps forever
  // (`staleTime: Infinity`), so what is shown is what was just read.
  const doc = trpc.apps.mod.docStore.get.useQuery(
    target ? targetInput(target) : (undefined as never),
    {
      enabled: target != null,
      retry: false,
      staleTime: 0,
      refetchOnMount: 'always',
    }
  );
  const shown = doc.data;
  return (
    <Modal
      opened={target != null}
      onClose={onClose}
      title={target ? `${target.appSlug} · ${target.collection}/${target.key}` : ''}
      size="lg"
    >
      {doc.isLoading ? (
        <Center py="md">
          <Loader size="sm" />
        </Center>
      ) : doc.error ? (
        <Text c="red" size="sm">
          Could not load the document: {doc.error.message}
        </Text>
      ) : shown ? (
        <Stack gap="sm">
          <Group gap="md" wrap="wrap">
            <Text size="xs" c="dimmed" data-testid="doc-store-review-revision">
              Revision {shown.revision}
            </Text>
            <Text size="xs" c="dimmed">
              {shown.reports} open report{shown.reports === 1 ? '' : 's'}
            </Text>
            {shown.reportsDismissedAt && (
              <Text size="xs" c="dimmed">
                Reports last dismissed {formatDate(shown.reportsDismissedAt, DOC_STORE_DATE_FORMAT)}
              </Text>
            )}
            {doc.isFetching && <Loader size="xs" />}
          </Group>
          <Group gap="md" wrap="wrap">
            <Text size="xs" c="dimmed">
              Author: {shown.author.kind === 'user' ? userLabel(shown.author) : 'the app'}
            </Text>
            {shown.hidden && (
              <Text size="xs" c="orange" data-testid="doc-store-review-hidden">
                Hidden by{' '}
                {userLabel({ userId: shown.hidden.byUserId, username: shown.hidden.byUsername })} on{' '}
                {formatDate(shown.hidden.at, DOC_STORE_DATE_FORMAT)}
              </Text>
            )}
          </Group>
          <ScrollArea.Autosize mah={420}>
            <Code block data-testid="doc-store-report-data">
              {JSON.stringify(shown.data, null, 2)}
            </Code>
          </ScrollArea.Autosize>
          <Group justify="flex-end" gap="xs">
            <Button
              size="xs"
              variant="default"
              onClick={() => onAction(shown, shown.hidden ? 'unhide' : 'hide')}
            >
              {DOC_STORE_ACTION_COPY[shown.hidden ? 'unhide' : 'hide'].button}
            </Button>
            {/* Dismissing is for a document reviewed and KEPT visible; a hidden one is unhidden first. */}
            {!shown.hidden && (
              <Button size="xs" variant="default" onClick={() => onAction(shown, 'dismiss')}>
                {DOC_STORE_ACTION_COPY.dismiss.button}
              </Button>
            )}
            <Button size="xs" color="red" variant="light" onClick={() => onAction(shown, 'delete')}>
              {DOC_STORE_ACTION_COPY.delete.button}
            </Button>
          </Group>
          <Divider />
          {target && <DocHistory target={target} />}
        </Stack>
      ) : null}
    </Modal>
  );
}

/**
 * The review dialog and the reason-gated action flow for one document at a time. `review`
 * opens a document; `element` is the dialogs, rendered once by the caller. `onChanged` runs
 * after every action, applied or refused, so the caller refreshes its own list.
 */
export function useDocStoreDocActions({ onChanged }: { onChanged: () => Promise<unknown> }) {
  const [reviewing, setReviewing] = useState<DocStoreTarget | null>(null);
  const [pending, setPending] = useState<{
    target: DocStoreTarget;
    doc: Doc;
    action: DocStoreAction;
  } | null>(null);
  const [reason, setReason] = useState('');

  const utils = trpc.useUtils();
  const refresh = () =>
    Promise.all([
      onChanged(),
      utils.apps.mod.docStore.get.invalidate(),
      utils.apps.mod.docStore.modActions.invalidate(),
    ]);
  const close = () => {
    setPending(null);
    setReason('');
  };
  const done = async (action: DocStoreAction) => {
    showSuccessNotification({ message: DOC_STORE_ACTION_COPY[action].done });
    close();
    setReviewing(null);
    await refresh();
  };
  const failed = (error: { message: string }) => {
    showErrorNotification({
      title: 'Could not update the document',
      error: new Error(error.message),
    });
    close();
    void refresh();
  };
  const setHidden = trpc.apps.mod.docStore.setHidden.useMutation({
    onSuccess: (_data, vars) => done(vars.hidden ? 'hide' : 'unhide'),
    onError: failed,
  });
  const dismiss = trpc.apps.mod.docStore.dismissReports.useMutation({
    onSuccess: () => done('dismiss'),
    onError: failed,
  });
  const remove = trpc.apps.mod.docStore.delete.useMutation({
    onSuccess: () => done('delete'),
    onError: failed,
  });
  const submitting = setHidden.isPending || dismiss.isPending || remove.isPending;

  const confirm = () => {
    if (!pending) return;
    // The revision of the document the dialog DISPLAYED, not the list row's: a document that
    // changed since is refused (CONFLICT) instead of acted on unseen.
    const input = {
      ...targetInput(pending.target),
      revision: pending.doc.revision,
      reason: reason.trim(),
    };
    if (pending.action === 'delete') remove.mutate(input);
    else if (pending.action === 'dismiss') dismiss.mutate(input);
    else setHidden.mutate({ ...input, hidden: pending.action === 'hide' });
  };

  const element = (
    <>
      <ReviewModal
        target={reviewing}
        onClose={() => setReviewing(null)}
        onAction={(doc, action) => reviewing && setPending({ target: reviewing, doc, action })}
      />
      <ReasonGatedActionModal
        opened={pending != null}
        onCancel={close}
        title={pending ? DOC_STORE_ACTION_COPY[pending.action].title : ''}
        busy={submitting}
        reason={reason}
        onReasonChange={setReason}
        reasonPlaceholder="Why this action — recorded in the moderation audit log."
        reasonTestId="doc-store-report-reason"
        destructive={pending?.action === 'delete'}
        destructiveWarning={<Text size="sm">{DOC_STORE_ACTION_COPY.delete.body}</Text>}
        extraSlot={
          pending && pending.action !== 'delete' ? (
            <Text size="sm">{DOC_STORE_ACTION_COPY[pending.action].body}</Text>
          ) : undefined
        }
        submitLabel={pending ? DOC_STORE_ACTION_COPY[pending.action].button : ''}
        submitTestId="doc-store-report-confirm"
        onSubmit={confirm}
      />
    </>
  );

  return { review: setReviewing, element };
}
