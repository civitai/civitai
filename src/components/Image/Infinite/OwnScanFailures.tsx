import { Alert, Button, Group, Text } from '@mantine/core';
import { IconAlertTriangle } from '@tabler/icons-react';
import clsx from 'clsx';
import { useEffect, useState } from 'react';
import { NextLink } from '~/components/NextLink/NextLink';
import type { ScanFailureKind } from '~/server/common/image-visibility';
import { ImageIngestionStatus, type MediaType } from '~/shared/utils/prisma/enums';
import { trpc } from '~/utils/trpc';

export const SCAN_FAILED_COPY: Record<ScanFailureKind, string> = {
  permanent:
    "This file can't be scanned, so only you can see it. Delete it and upload a different version.",
  retrying:
    "We couldn't finish scanning this, so only you can see it. We'll keep retrying for a while; if it stays, delete it and upload it again.",
};

/** The card's short form of `SCAN_FAILED_COPY`, so the notice leaves the media mostly in view. */
export const SCAN_FAILED_CARD_COPY: Record<ScanFailureKind, string> = {
  permanent: "This file can't be scanned. Only you can see it.",
  retrying: "We'll keep retrying. Only you can see it.",
};

const PINNED_COUNT = 8;
const PAGE_SIZE = 50;

type ScanFailedImage = {
  ingestion?: ImageIngestionStatus | null;
  scanFailure?: ScanFailureKind;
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
      {image.postId && (
        <Button
          component={NextLink}
          href={`/posts/${image.postId}/edit`}
          size="compact-sm"
          variant="white"
          color="red"
          mt={4}
        >
          Open post to delete it
        </Button>
      )}
    </Alert>
  );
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
