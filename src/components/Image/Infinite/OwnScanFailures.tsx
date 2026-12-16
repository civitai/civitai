import { Badge, Button, Group, Stack, Text } from '@mantine/core';
import { Popover } from '~/components/MantineOverlays';
import { IconAlertTriangle } from '@tabler/icons-react';
import { useQueryClient } from '@tanstack/react-query';
import { getQueryKey } from '@trpc/react-query';
import clsx from 'clsx';
import { useEffect, useState } from 'react';
import { NextLink } from '~/components/NextLink/NextLink';
import type { ScanFailureKind, ScanFailureReason } from '~/server/common/image-visibility';
import { ImageIngestionStatus, type MediaType } from '~/shared/utils/prisma/enums';
import { trpc } from '~/utils/trpc';

export const SCAN_FAILED_COPY: Record<ScanFailureKind, string> = {
  permanent:
    "This file can't be scanned, so only you can see it. Delete it and upload a different version.",
  retrying:
    "We couldn't finish scanning this, so only you can see it. You can delete it and upload it again.",
};

/** What the owner is told about why the scan failed, and whether the same file will fail again. */
const SCAN_REASON_COPY: Record<
  ScanFailureReason | 'upload-missing',
  { title: string; body: string; tip?: string }
> = {
  'upload-missing': {
    title: "We couldn't load this file",
    body: "It probably didn't finish uploading, so there's nothing to scan. Open its post to delete it, then upload it again.",
  },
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
  stalled: {
    title: "Our scanner couldn't finish this video",
    body: "Rescanning won't help for now. You can delete it and upload it again.",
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

/** Whether a feed card shows ScanFailedBadge. */
export const isOwnScanFailure = (image: ScanFailedImage, viewerId: number | undefined) =>
  image.ingestion === ImageIngestionStatus.Error && viewerId === image.user.id;

/** The card's failed-scan chip: one pill, sized like the card's other status chips, whose popover says why and offers the fixes. */
export function ScanFailedBadge({
  image,
  uploadMissing = false,
  className,
}: {
  image: ScanFailedImage;
  /** The card found no file behind the upload, so there is nothing to rescan. */
  uploadMissing?: boolean;
  className?: string;
}) {
  const queryClient = useQueryClient();
  const rescan = trpc.image.rescanOwnScanFailure.useMutation({
    // getOwnScanFailures no longer lists a row at Rescan, so mark it pending in both caches rather
    // than refetching.
    onSuccess: () => {
      const mark = (data: unknown) => markPending(data, image.id);
      queryClient.setQueriesData({ queryKey: getQueryKey(trpc.image.getOwnScanFailures) }, mark);
      queryClient.setQueriesData({ queryKey: getQueryKey(trpc.image.getInfinite) }, mark);
    },
  });
  const reason = uploadMissing ? 'upload-missing' : image.scanReason ?? 'unknown';
  const copy = SCAN_REASON_COPY[reason];
  // A refusal (not rescannable, or out of rescans for today) will not change on a retry.
  const refused = (rescan.error?.data?.httpStatus ?? 500) < 500;

  return (
    <Popover width={280} position="bottom-start" withArrow withinPortal trapFocus shadow="md">
      <Popover.Target>
        <Badge
          component="button"
          type="button"
          variant="filled"
          color="red"
          radius="xl"
          h={24}
          leftSection={<IconAlertTriangle size={14} strokeWidth={2.5} />}
          className={clsx('cursor-pointer', className)}
          style={{ pointerEvents: 'auto' }}
          // The card is a link to the image; the chip only opens its popover.
          onClick={(e: React.MouseEvent) => {
            e.preventDefault();
            e.stopPropagation();
          }}
        >
          {uploadMissing ? 'Upload failed' : 'Scan failed'}
        </Badge>
      </Popover.Target>
      <Popover.Dropdown onClick={(e) => e.stopPropagation()}>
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
          {reason !== 'upload-missing' && (
            <Text size="xs" c="dimmed">
              Only you can see it until it scans.
            </Text>
          )}
          <Group gap="xs" grow>
            {/* A stalled scan already had its extra attempt; a missing file has nothing to scan. */}
            {reason !== 'stalled' && reason !== 'upload-missing' && (
              <Button
                size="compact-sm"
                loading={rescan.isPending}
                disabled={refused}
                onClick={() => rescan.mutate({ id: image.id })}
              >
                Rescan
              </Button>
            )}
            {image.postId && (
              <Button
                component={NextLink}
                href={`/posts/${image.postId}/edit`}
                size="compact-sm"
                // The only action when there is nothing to rescan.
                variant={reason === 'upload-missing' ? 'filled' : 'default'}
              >
                Open post
              </Button>
            )}
          </Group>
          {rescan.error && (
            <Text size="xs" c="red" role="alert">
              {refused ? rescan.error.message : "Couldn't rescan. Try again in a moment."}
            </Text>
          )}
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
