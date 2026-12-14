import { Alert, Anchor, Button, Group, Text } from '@mantine/core';
import { IconAlertTriangle } from '@tabler/icons-react';
import { useEffect, useState } from 'react';
import type { ScanFailureKind } from '~/server/common/image-visibility';
import { ImageIngestionStatus, type MediaType } from '~/shared/utils/prisma/enums';
import { trpc } from '~/utils/trpc';

export const SCAN_FAILED_COPY: Record<ScanFailureKind, string> = {
  permanent:
    "This file can't be scanned, so only you can see it. Delete it and upload a different version.",
  retrying:
    "We couldn't finish scanning this, so only you can see it. We'll keep retrying for a while; if it stays, delete it and upload it again.",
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

export function ScanFailedAlert({ image }: { image: ScanFailedImage }) {
  return (
    <Alert
      color="red"
      variant="filled"
      radius={0}
      className="absolute bottom-0 left-0 z-[5] w-full p-2"
      title={
        <div className="flex items-center gap-1">
          <IconAlertTriangle size={18} />
          <Text inline>Scan failed</Text>
        </div>
      }
    >
      <Text size="sm">{SCAN_FAILED_COPY[image.scanFailure ?? 'retrying']}</Text>
      {image.postId && (
        <Anchor
          href={`/posts/${image.postId}/edit`}
          size="sm"
          fw={600}
          c="white"
          underline="always"
        >
          Open post
        </Anchor>
      )}
    </Alert>
  );
}

/**
 * The viewer's own media of `type` whose scan failed, to pin atop their profile tab: the newest
 * `PINNED_COUNT`, or every one after `showAll`.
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

  if (!enabled) return { images: [], hiddenCount: 0, onShowAll: () => undefined };
  const pinned = first.data?.items ?? [];
  const images =
    showAll && rest.data ? [...pinned, ...rest.data.pages.flatMap((page) => page.items)] : pinned;
  const count = first.data?.count ?? 0;
  return {
    images,
    /** The total, while only the newest are pinned and there are more. */
    hiddenCount: !showAll && count > PINNED_COUNT ? count : 0,
    onShowAll: () => setShowAll(true),
  };
}

export function OwnScanFailuresSummary({
  count,
  onShowAll,
}: {
  count: number;
  onShowAll: () => void;
}) {
  return (
    <Group gap="xs">
      <Text size="sm" c="red">
        Showing {PINNED_COUNT} of {count} uploads that couldn&apos;t be scanned.
      </Text>
      <Button size="compact-sm" variant="subtle" color="red" onClick={onShowAll}>
        Show all
      </Button>
    </Group>
  );
}
