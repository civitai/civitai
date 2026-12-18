import { Center, Loader, Text } from '@mantine/core';
import { useDebouncedValue } from '@mantine/hooks';
import { keepPreviousData } from '@tanstack/react-query';
import { useRouter } from 'next/router';
import { useEffect, useMemo, useRef, useState } from 'react';
import { NotFound } from '~/components/AppLayout/NotFound';
import { Page } from '~/components/AppLayout/Page';
import {
  REVIEW_QUEUE_PAGE_SIZE,
  useMutateCreatorShop,
  useQueryCreatorShopReviewQueue,
} from '~/components/CreatorShop/creator-shop.util';
import { reviewActions } from '~/components/CreatorShop/MysteryPack/review-actions';
import type { AdverseVerdict } from '~/components/CreatorShop/Review/DecisionRail';
import { DecisionRail, VerdictToast } from '~/components/CreatorShop/Review/DecisionRail';
import { confirmDeleteItem } from '~/components/CreatorShop/confirm-delete-item';
import {
  confirmRetryTakedown,
  confirmTakedownItem,
} from '~/components/CreatorShop/Review/review-confirms';
import { reviewReasonsFor } from '~/components/CreatorShop/Review/review-reasons';
import { reviewKindOf, statusTabs } from '~/components/CreatorShop/Review/review.constants';
import { ReviewPane } from '~/components/CreatorShop/Review/ReviewPane';
import { ReviewQueue } from '~/components/CreatorShop/Review/ReviewQueue';
import { ReviewTopBar } from '~/components/CreatorShop/Review/ReviewTopBar';
import type { NoteRestore } from '~/components/CreatorShop/Review/undo-note';
import { noteForSelection } from '~/components/CreatorShop/Review/undo-note';
import { useDeferredSend } from '~/components/CreatorShop/Review/useDeferredSend';
import { nextQueueSelection } from '~/components/CreatorShop/review-queue-selection';
import type { StatusFilter } from '~/components/CreatorShop/Submit/review-queue-query';
import {
  itemIdFromQuery,
  statusFromQuery,
  typesFromQuery,
} from '~/components/CreatorShop/Submit/review-queue-query';
import {
  reviewQueueTypeOptions,
  type ReviewQueueFilterType,
} from '~/components/CreatorShop/Submit/submit.constants';
import type { QueueRefinements } from '~/components/CreatorShop/Review/ReviewFilters';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { isTypingInEditable } from '~/hooks/useSearchFocusHotkeys';
import type { CosmeticShopItemMeta } from '~/server/schema/cosmetic-shop.schema';
import type {
  ReviewCreatorShopItemInput,
  ReviewQueueSort,
} from '~/server/schema/creator-shop.schema';
import { shopItemReviewVersion } from '~/server/services/creator-shop.data';
import { createServerSideProps } from '~/server/utils/server-side-helpers';
import { CosmeticShopItemStatus } from '~/shared/utils/prisma/enums';
import { trpc } from '~/utils/trpc';

export const getServerSideProps = createServerSideProps({
  useSSG: false,
  resolver: async ({ features }) => {
    if (!features?.creatorShop) return { notFound: true };
  },
});

const VERDICT_UNDO_MS = 5000;

type ReviewInput = ReviewCreatorShopItemInput;
type QueuedVerdict = {
  input: ReviewInput;
  title: string;
  /** The note as typed, restored on undo. */
  note: string;
  isMysteryPack: boolean;
};

const verdictVerbs: Record<ReviewInput['action'], string> = {
  approve: 'Approved',
  reject: 'Rejected',
  'request-changes': 'Changes requested on',
  revert: 'Reverted to pending:',
};
const verdictText = ({ input, title }: QueuedVerdict) =>
  `${verdictVerbs[input.action]} “${title}”.`;

const isTypingOrInDialog = (event: KeyboardEvent) =>
  isTypingInEditable(event) ||
  (event.target instanceof HTMLElement && !!event.target.closest('[role="dialog"]'));

function CreatorShopReviewPage() {
  const currentUser = useCurrentUser();
  const router = useRouter();
  // `?item=<id>` opens one listing with the same filters `openItem` sets (refinements and creator
  // start empty anyway).
  const [linkedItemId] = useState(() => itemIdFromQuery(router.query.item));
  // Seeded from the URL once, then owned by this component. Not kept in sync
  // with `router.query` on every render: the page writes the query itself, and
  // two writers on one value is how a filter ends up fighting its own history
  // entry.
  const [statusFilter, setStatusFilter] = useState<StatusFilter>(
    () =>
      statusFromQuery(router.query.status, statusTabs) ??
      (linkedItemId ? 'all' : CosmeticShopItemStatus.PendingReview)
  );
  const [typeFilter, setTypeFilter] = useState<ReviewQueueFilterType[]>(() =>
    linkedItemId ? [] : typesFromQuery(router.query.type)
  );
  const [sort, setSort] = useState<ReviewQueueSort>('oldest');
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState(linkedItemId ? `#${linkedItemId}` : '');
  const [query] = useDebouncedValue(search.trim(), 300);
  const [refinements, setRefinements] = useState<QueueRefinements>({});
  const [creator, setCreator] = useState<{ id: number; username: string } | null>(null);

  const filters = {
    userId: creator?.id,
    status: statusFilter === 'all' ? undefined : statusFilter,
    cosmeticTypes: typeFilter.length ? typeFilter : undefined,
    query: query || undefined,
    ...refinements,
  };
  const { data, isLoading } = useQueryCreatorShopReviewQueue({
    enabled: !!currentUser?.isModerator,
    ...filters,
    sort,
    page,
  });
  const { data: counts } = trpc.creatorShop.getReviewQueueCounts.useQuery(
    { ...filters, countTypes: reviewQueueTypeOptions.map((o) => o.value as ReviewQueueFilterType) },
    { enabled: !!currentUser?.isModerator, placeholderData: keepPreviousData }
  );
  const { reviewItem, deleteItem, takedownItem } = useMutateCreatorShop();

  const queryUtils = trpc.useUtils();
  const [selectedId, setSelectedId] = useState<number | null>(linkedItemId);
  const [note, setNote] = useState('');
  const [noteError, setNoteError] = useState<string | null>(null);
  const restoreNoteRef = useRef<NoteRestore | null>(null);
  const [inFlightIds, setInFlightIds] = useState<number[]>([]);
  const [sentText, setSentText] = useState<string | null>(null);

  const sendVerdict = async (verdict: QueuedVerdict) => {
    const { id } = verdict.input;
    setInFlightIds((ids) => [...ids, id]);
    setSentText(verdictText(verdict));
    try {
      await reviewItem.mutateAsync(verdict.input);
    } catch {
      // `reviewItem` already shows the error, and the item comes back into the queue.
      setSentText(null);
    } finally {
      setInFlightIds((ids) => ids.filter((x) => x !== id));
      // A pack's verdict names its edit, so a success or an "edit changed" refusal both leave
      // the review read stale.
      if (verdict.isMysteryPack)
        void queryUtils.creatorShop.getMysteryPackReview.invalidate({ id });
    }
  };
  const verdicts = useDeferredSend<QueuedVerdict>((v) => void sendVerdict(v), VERDICT_UNDO_MS);

  useEffect(() => {
    if (!sentText) return;
    const timer = setTimeout(() => setSentText(null), VERDICT_UNDO_MS);
    return () => clearTimeout(timer);
  }, [sentText]);

  // A decided item leaves the list at once, as it will once the verdict lands; on All it stays,
  // because it stays there afterwards too.
  const pendingId = verdicts.pending?.input.id;
  const decidedIds = useMemo(
    () => (statusFilter === 'all' ? [] : [...inFlightIds, ...(pendingId ? [pendingId] : [])]),
    [statusFilter, inFlightIds, pendingId]
  );
  const items = useMemo(
    () => (data?.items ?? []).filter((item) => !decidedIds.includes(item.id)),
    [data, decidedIds]
  );
  const hiddenOnPage = (data?.items.length ?? 0) - items.length;
  const totalItems = (data?.totalItems ?? 0) - hiddenOnPage;
  const totalPages = data?.totalPages ?? 1;
  const queueViewportRef = useRef<HTMLDivElement>(null);
  // Stepping up past the top of a page lands on the previous page's last item, not its first.
  const selectLastOnLoadRef = useRef(false);

  function goToPage(next: number) {
    setPage(next);
    queueViewportRef.current?.scrollTo({ top: 0 });
  }

  // Any change to what the queue holds invalidates the page number the
  // moderator is on, so every control that reshapes the list goes through this.
  function changeQuery(apply: () => void) {
    apply();
    goToPage(1);
  }

  useEffect(() => {
    setPage(1);
  }, [query]);

  const findTag = (tag: string) =>
    changeQuery(() => {
      setSearch(tag);
      setStatusFilter('all');
      setTypeFilter([]);
    });

  const clearFilters = () =>
    changeQuery(() => {
      setSearch('');
      setTypeFilter([]);
      setRefinements({});
      setCreator(null);
      setStatusFilter('all');
    });

  const showCreator = (value: { id: number; username: string }) =>
    changeQuery(() => {
      setCreator(value);
      setSearch('');
      setTypeFilter([]);
      setStatusFilter('all');
    });

  // Opens one listing by id, on the tab it sits in, whatever the queue was showing.
  const openItem = ({ id, status }: { id: number; status: CosmeticShopItemStatus | null }) => {
    changeQuery(() => {
      setSearch(`#${id}`);
      setTypeFilter([]);
      setRefinements({});
      setCreator(null);
      setStatusFilter(statusFromQuery(status, statusTabs) ?? 'all');
    });
    setSelectedId(id);
  };

  // `replace`, not push: narrowing a filter must not build a back-button trail through every
  // intermediate selection.
  useEffect(() => {
    const preserved = Object.entries(router.query).filter(
      ([key, value]) =>
        typeof value === 'string' && key !== 'status' && key !== 'type' && key !== 'item'
    ) as [string, string][];

    const next: Record<string, string> = Object.fromEntries(preserved);
    if (statusFilter !== CosmeticShopItemStatus.PendingReview) next.status = statusFilter;
    if (typeFilter.length) next.type = typeFilter.join(',');

    // Sorted on both sides: `router.query` arrives in the URL's key order and
    // `next` in insertion order, so an unsorted compare fires a pointless replace.
    const render = (entries: [string, string][]) =>
      new URLSearchParams([...entries].sort(([a], [b]) => a.localeCompare(b))).toString();

    const current = render(
      Object.entries(router.query).flatMap(([key, value]) =>
        typeof value === 'string' ? [[key, value] as [string, string]] : []
      )
    );
    if (current === render(Object.entries(next))) return;

    router.replace({ pathname: router.pathname, query: next }, undefined, { shallow: true });
    // `router` changes identity on every navigation, which would re-run this against its own write.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [statusFilter, typeFilter]);

  const prevItemsRef = useRef(items);
  useEffect(() => {
    const prev = prevItemsRef.current;
    prevItemsRef.current = items;
    if (selectLastOnLoadRef.current && items.length && items !== prev) {
      selectLastOnLoadRef.current = false;
      setSelectedId(items[items.length - 1].id);
      return;
    }
    setSelectedId((cur) => nextQueueSelection(prev, items, cur));
  }, [items]);

  // Reviewing items shrinks the queue, and the last page can disappear out from
  // under the moderator — leaving them on an empty page with no way back.
  useEffect(() => {
    if (!isLoading && page > totalPages) setPage(totalPages);
  }, [isLoading, page, totalPages]);

  const selected = items.find((i) => i.id === selectedId) ?? null;
  const selectedIndex = selected ? items.indexOf(selected) : -1;
  const selectedMeta = (selected?.meta ?? {}) as CosmeticShopItemMeta;
  const isMysteryPack = !!selected && reviewKindOf(selected) === 'mysteryPack';

  useEffect(() => {
    setNote(noteForSelection(restoreNoteRef.current, selectedId, selected?.rejectionReason ?? ''));
    restoreNoteRef.current = null;
    setNoteError(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId]);

  const actorIds = useMemo(() => {
    const meta = (selected?.meta ?? {}) as CosmeticShopItemMeta;
    const ids = (meta.history ?? []).map((entry) => entry.userId);
    if (meta.rightsAffirmation) ids.push(meta.rightsAffirmation.userId);
    return [...new Set(ids)].filter((id) => id > 0).slice(0, 100);
  }, [selected?.meta]);
  const { data: actors } = trpc.creatorShop.getReviewActors.useQuery(
    { userIds: actorIds },
    { enabled: actorIds.length > 0 }
  );

  // Fresh every time: a verdict names the edit this returns, and the creator can replace it.
  const mysteryReview = trpc.creatorShop.getMysteryPackReview.useQuery(
    { id: selected?.id as number },
    { enabled: isMysteryPack, staleTime: 0, refetchOnMount: 'always' }
  );
  const boxRevision = isMysteryPack ? mysteryReview.data?.revision ?? null : null;
  const actions = reviewActions({
    status: selected?.status ?? CosmeticShopItemStatus.PendingReview,
    isMysteryPack,
    hasEdit: !!boxRevision,
    hasLive: !!mysteryReview.data?.live,
    loaded: !!mysteryReview.data,
    takenDown: !!selectedMeta.takedown,
  });

  const step = (delta: 1 | -1) => {
    if (!items.length) return;
    const target = selectedIndex + delta;
    if (target >= 0 && target < items.length) return setSelectedId(items[target].id);
    if (delta > 0 && page < totalPages) return goToPage(page + 1);
    if (delta < 0 && page > 1) {
      selectLastOnLoadRef.current = true;
      goToPage(page - 1);
    }
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      if (event.altKey || event.ctrlKey || event.metaKey || isTypingOrInDialog(event)) return;
      event.preventDefault();
      step(event.key === 'ArrowDown' ? 1 : -1);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  useEffect(() => {
    if (selectedId == null) return;
    queueViewportRef.current
      ?.querySelector(`[data-queue-item="${selectedId}"]`)
      ?.scrollIntoView({ block: 'nearest' });
  }, [selectedId]);

  if (currentUser && !currentUser.isModerator) return <NotFound />;

  const submitter = selected?.cosmetic?.creator ?? selected?.addedBy ?? null;
  const usernameOf = (userId: number) => {
    const username =
      submitter && userId === submitter.id
        ? submitter.username
        : actors?.find((actor) => actor.id === userId)?.username;
    return username ? `@${username}` : `user #${userId}`;
  };

  const decide = (action: ReviewInput['action'], rejectionReason?: string) => {
    if (!selected) return;
    verdicts.schedule({
      input: {
        id: selected.id,
        action,
        rejectionReason,
        boxRevisionId: boxRevision?.id,
        reviewedVersion: shopItemReviewVersion(selectedMeta),
      },
      title: selected.title,
      note,
      isMysteryPack,
    });
    setSentText(null);
    setNote('');
  };

  const undo = () => {
    const verdict = verdicts.cancel();
    if (!verdict) return;
    const itemId = verdict.input.id;
    if (itemId === selectedId) return setNote(verdict.note);
    restoreNoteRef.current = { itemId, note: verdict.note };
    setSelectedId(itemId);
  };

  const requireNote = (message: string) => {
    if (note.trim()) return true;
    setNoteError(message);
    return false;
  };

  const handleVerdict = (action: AdverseVerdict) => {
    if (!requireNote('Add a note first, so the creator knows what to change.')) return;
    decide(action, note.trim());
  };

  const toast = verdicts.pending
    ? { text: verdictText(verdicts.pending), onUndo: undo }
    : sentText
    ? { text: sentText }
    : null;

  const selectedTarget = selected
    ? { title: selected.title, purchases: selected._count?.purchases ?? 0 }
    : null;

  return (
    <div className="flex h-[calc(100dvh-var(--header-height))] w-full flex-col max-md:h-auto">
      <ReviewTopBar
        status={statusFilter}
        onStatusChange={(value) => changeQuery(() => setStatusFilter(value))}
        types={typeFilter}
        onTypesChange={(value) => changeQuery(() => setTypeFilter(value))}
        sort={sort}
        onSortChange={(value) => changeQuery(() => setSort(value))}
        totalItems={totalItems}
        statusCounts={counts?.statuses}
        typeCounts={counts && { ...counts.types, all: counts.allTypes ?? undefined }}
        search={search}
        onSearchChange={setSearch}
        refinements={refinements}
        onRefinementsChange={(value) => changeQuery(() => setRefinements(value))}
        creator={creator}
        onClearCreator={() => changeQuery(() => setCreator(null))}
      />
      <div className="flex min-h-0 flex-1 max-md:flex-col">
        <ReviewQueue
          items={items}
          selectedId={selectedId}
          onSelect={setSelectedId}
          showStatus={statusFilter === 'all'}
          page={page}
          pageSize={REVIEW_QUEUE_PAGE_SIZE}
          totalItems={totalItems}
          totalPages={totalPages}
          onPageChange={goToPage}
          viewportRef={queueViewportRef}
          isLoading={isLoading}
          onClearFilters={clearFilters}
        />
        <div className="min-w-0 flex-1 overflow-y-auto">
          {isLoading ? (
            <Center py={80}>
              <Loader />
            </Center>
          ) : selected ? (
            <ReviewPane
              key={selected.id}
              item={selected}
              mysteryReview={mysteryReview}
              usernameOf={usernameOf}
              onFindTag={findTag}
              onShowCreator={showCreator}
              onOpenItem={openItem}
            />
          ) : (
            <Center py={80}>
              <Text c="dimmed">
                {items.length ? 'Select an item to review.' : 'Nothing to review.'}
              </Text>
            </Center>
          )}
        </div>
        {selected && selectedTarget && (
          <DecisionRail
            item={selected}
            position={(page - 1) * REVIEW_QUEUE_PAGE_SIZE + selectedIndex + 1}
            total={totalItems}
            onStep={step}
            actions={actions}
            reasons={reviewReasonsFor(reviewKindOf(selected))}
            note={note}
            onNoteChange={(value) => {
              setNote(value);
              setNoteError(null);
            }}
            noteError={noteError}
            onApprove={() => decide('approve')}
            onVerdict={handleVerdict}
            onTakedown={() => {
              if (!requireNote('Add the takedown reason — buyers and the creator both see it.'))
                return;
              confirmTakedownItem(selectedTarget, () =>
                takedownItem.mutate({ id: selected.id, reason: note.trim() })
              );
            }}
            onDelete={() =>
              confirmDeleteItem(
                {
                  ...selectedTarget,
                  consequence: 'and removes it from every shop that lists it.',
                },
                () => deleteItem.mutate({ id: selected.id })
              )
            }
            onRetryTakedown={() => {
              const takedown = selectedMeta.takedown;
              if (!takedown) return;
              confirmRetryTakedown(selectedTarget, () =>
                takedownItem.mutate({ id: selected.id, reason: takedown.reason })
              );
            }}
            toast={toast}
            busy={{
              review: inFlightIds.includes(selected.id),
              takedown: takedownItem.isPending,
              delete: deleteItem.isPending,
            }}
            usernameOf={usernameOf}
            isMysteryPack={isMysteryPack}
          />
        )}
        {!selected && !!toast && (
          <div className="w-[340px] shrink-0 border-l border-gray-3 max-md:w-full dark:border-dark-4">
            <VerdictToast toast={toast} />
          </div>
        )}
      </div>
    </div>
  );
}

export default Page(CreatorShopReviewPage);
