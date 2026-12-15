import { Alert, Button, Group, Stack, Text } from '@mantine/core';
import { Popover } from '~/components/MantineOverlays';
import { IconAlertTriangle } from '@tabler/icons-react';
import { useQueryClient } from '@tanstack/react-query';
import { getQueryKey } from '@trpc/react-query';
import clsx from 'clsx';
import { useEffect, useState } from 'react';
import { NextLink } from '~/components/NextLink/NextLink';
import type { ScanFailureKind, ScanFailureReason } from '~/server/common/image-visibility';
import { showErrorNotification } from '~/utils/notifications';
import { ImageIngestionStatus, type MediaType } from '~/shared/utils/prisma/enums';
import { trpc } from '~/utils/trpc';

export const SCAN_FAILED_COPY: Record<ScanFailureKind, string> = {
  permanent:
    "This file can't be scanned, so only you can see it. Delete it and upload a different version.",
  retrying:
    "We couldn't finish scanning this, so only you can see it. You can delete it and upload it again.",
};

/** The card's short form of `SCAN_FAILED_COPY`, so the notice leaves the media mostly in view. */
export const SCAN_FAILED_CARD_COPY: Record<ScanFailureKind, string> = {
  permanent: "This file can't be scanned. Only you can see it.",
  retrying: "We couldn't finish scanning this. Only you can see it.",
};

/** What the owner is told about why the scan failed, and whether the same file will fail again. */
const SCAN_REASON_COPY: Record<ScanFailureReason, { title: string; body: string; tip?: string }> = {
  unreadable: {
    title: "We couldn't read this file",
    body: "It may be damaged, or saved in a format our scanner doesn't support.",
    tip: 'Uploading the same file again will fail the same way. Re-export or convert it first.',
  },
  temporary: {
    title: 'Our scanner had a temporary problem',
    body: 'This was on our side, not your file. A rescan usually fixes it.',
  },
  'no-result': {
    title: 'The scan never finished',
    body: "Our scanner didn't send back a result. A rescan usually fixes it.",
  },
  unknown: {
    title: 'Something went wrong while scanning',
    body: 'A rescan may fix it.',
  },
};

const PINNED_COUNT = 8;
const PAGE_SIZE = 50;

type ScanFailedImage = {
  id: number;
  ingestion?: ImageIngestionStatus | null;
  scanFailure?: ScanFailureKind;
  scanReason?: ScanFailureReason;
  postId?: number | null;
  user: { id: number };
};

/** Whether a feed card shows ScanFailedAlert. */
export const isOwnScanFailure = (image: ScanFailedImage, viewerId: number | undefined) =>
  image.ingestion === ImageIngestionStatus.Error && viewerId === image.user.id;

export function ScanFailedAlert({
  image,
  placement = 'bottom',
}: {
  image: ScanFailedImage;
  /** `top` on a song card, whose play button and duration sit along the bottom. */
  placement?: 'top' | 'bottom';
}) {
  return (
    // Under the card's z-[4] corner controls, so its status icons and menus stay in view.
    <Alert
      color="red"
      variant="filled"
      radius={0}
      className={clsx(
        'absolute left-0 z-[3] max-h-[50%] w-full overflow-hidden p-2',
        // On top, the text keeps clear of the card's top-right menu.
        placement === 'top' ? 'top-0 pr-10' : 'bottom-0'
      )}
      classNames={{ body: 'gap-1' }}
      title={
        <div className="flex items-center gap-1">
          <IconAlertTriangle size={16} />
          <Text inline size="sm" fw={700}>
            Scan failed
          </Text>
        </div>
      }
    >
      <Text size="xs" lineClamp={2}>
        {SCAN_FAILED_CARD_COPY[image.scanFailure ?? 'retrying']}
      </Text>
      <ScanFailureDetails image={image} />
    </Alert>
  );
}

function ScanFailureDetails({ image }: { image: ScanFailedImage }) {
  const queryClient = useQueryClient();
  const rescan = trpc.image.rescanOwnScanFailure.useMutation({
    // The row is now at Rescan, which getOwnScanFailures no longer lists: mark the cached item
    // pending, in the pinned list and in the feed (whose card shows the same notice), so the card
    // shows the Analyzing state until the feed next loads.
    onSuccess: () => {
      const mark = (data: unknown) => markPending(data, image.id);
      queryClient.setQueriesData({ queryKey: getQueryKey(trpc.image.getOwnScanFailures) }, mark);
      queryClient.setQueriesData({ queryKey: getQueryKey(trpc.image.getInfinite) }, mark);
    },
    onError: (error) => showErrorNotification({ title: "Couldn't rescan", error }),
  });
  const copy = SCAN_REASON_COPY[image.scanReason ?? 'unknown'];

  return (
    <Popover width={260} position="top" withArrow withinPortal shadow="md">
      <Popover.Target>
        <Button size="compact-sm" variant="white" color="red" mt={4}>
          What happened?
        </Button>
      </Popover.Target>
      <Popover.Dropdown>
        <Stack gap="xs">
          <Text size="sm" fw={700}>
            {copy.title}
          </Text>
          <Text size="sm">{copy.body}</Text>
          {copy.tip && (
            <Text size="xs" c="dimmed">
              {copy.tip}
            </Text>
          )}
          <Group gap="xs" grow>
            <Button
              size="compact-sm"
              loading={rescan.isPending}
              onClick={() => rescan.mutate({ id: image.id })}
            >
              Rescan
            </Button>
            {image.postId && (
              <Button
                component={NextLink}
                href={`/posts/${image.postId}/edit`}
                size="compact-sm"
                variant="default"
              >
                Open post
              </Button>
            )}
          </Group>
        </Stack>
      </Popover.Dropdown>
    </Popover>
  );
}

type CachedPage = { items: { id: number; ingestion?: ImageIngestionStatus | null }[] };
const markPagePending = (page: CachedPage, id: number): CachedPage => ({
  ...page,
  items: page.items.map((item) =>
    item.id === id ? { ...item, ingestion: ImageIngestionStatus.Pending } : item
  ),
});
/** `getOwnScanFailures` or `getInfinite` data, plain or infinite, with item `id` marked pending. */
function markPending(data: unknown, id: number) {
  if (!data || typeof data !== 'object') return data;
  if ('pages' in data) {
    const infinite = data as { pages: CachedPage[] };
    return { ...infinite, pages: infinite.pages.map((page) => markPagePending(page, id)) };
  }
  return 'items' in data ? markPagePending(data as CachedPage, id) : data;
}

/**
 * The viewer's own media of `type` whose scan failed, to pin atop their profile tab: the newest
 * `PINNED_COUNT`, or every one while expanded.
 */
export function useOwnScanFailures({
  type,
  notPublished,
  enabled,
}: {
  type: MediaType;
  notPublished?: boolean;
  enabled: boolean;
}) {
  const [showAll, setShowAll] = useState(false);
  const input = { type, notPublished: notPublished || undefined };
  const first = trpc.image.getOwnScanFailures.useQuery(
    { ...input, limit: PINNED_COUNT },
    { enabled }
  );
  const pinnedCursor = first.data?.nextCursor;
  // Starts after the pinned page, so the server counts only once (count runs without a cursor).
  const rest = trpc.image.getOwnScanFailures.useInfiniteQuery(
    { ...input, limit: PAGE_SIZE },
    {
      enabled: enabled && showAll && pinnedCursor !== undefined,
      initialCursor: pinnedCursor,
      getNextPageParam: (page) => page.nextCursor,
    }
  );
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = rest;
  useEffect(() => {
    if (showAll && hasNextPage && !isFetchingNextPage) fetchNextPage();
  }, [showAll, hasNextPage, isFetchingNextPage, fetchNextPage]);

  if (!enabled) return { images: [], count: 0, expanded: false, onToggle: () => undefined };
  const pinned = first.data?.items ?? [];
  const images =
    showAll && rest.data ? [...pinned, ...rest.data.pages.flatMap((page) => page.items)] : pinned;
  const count = first.data?.count ?? 0;
  return {
    images,
    /** The total, when there are more than are pinned. */
    count: count > PINNED_COUNT ? count : 0,
    expanded: showAll,
    // Collapsing keeps the loaded pages cached, so showing all again refetches nothing.
    onToggle: () => setShowAll((value) => !value),
  };
}

export function OwnScanFailuresSummary({
  count,
  expanded,
  onToggle,
}: {
  count: number;
  expanded: boolean;
  onToggle: () => void;
}) {
  return (
    <Group gap="xs">
      <Text size="sm" c="red">
        {expanded
          ? `Showing all ${count} uploads that couldn't be scanned.`
          : `Showing ${PINNED_COUNT} of ${count} uploads that couldn't be scanned.`}
      </Text>
      <Button size="compact-sm" variant="subtle" color="red" onClick={onToggle}>
        {expanded ? 'Show fewer' : 'Show all'}
      </Button>
    </Group>
  );
}
