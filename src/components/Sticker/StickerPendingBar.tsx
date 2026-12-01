import { ActionIcon, Text } from '@mantine/core';
import { IconChevronLeft, IconChevronRight } from '@tabler/icons-react';
import clsx from 'clsx';
import Link from 'next/link';
import type { CSSProperties, KeyboardEvent } from 'react';
import { STICKER_QUEUE_RECEIVED_URL } from '~/components/Placement/queue-routes';
import { StickerPlacementActions } from '~/components/Sticker/StickerPlacementActions';
import type { PlacedSticker } from '~/components/Sticker/placement.util';

/** One Approve/Decline bar for the selected sticker, used when several are pending on an image. */
export function StickerPendingBar({
  count,
  selected,
  selectedName,
  position,
  onStep,
  onAnswered,
  onClear,
  edge = 'bottom',
  lifted = false,
  clearPill,
  style,
}: {
  count: number;
  selected?: PlacedSticker;
  selectedName?: string;
  /** The selected sticker's 1-based place in reading order. */
  position?: number;
  onStep: (delta: -1 | 1) => void;
  onAnswered: () => void;
  onClear: () => void;
  edge?: 'top' | 'bottom';
  /** Sit above a video's controls when on the bottom edge. */
  lifted?: boolean;
  /** Leave the named top corner to the Hide controls pill. */
  clearPill?: 'left' | 'right';
  style?: CSSProperties;
}) {
  // Escape only while focus is inside the bar, and only when there is a
  // selection to clear, so it never swallows the Escape that closes a dialog
  // the image is open in.
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Escape' || !selected || !event.currentTarget.contains(event.target as Node))
      return;
    event.stopPropagation();
    onClear();
  };

  return (
    <div
      role="group"
      aria-label="Pending stickers"
      onKeyDown={onKeyDown}
      className={clsx(
        'pointer-events-auto absolute flex flex-wrap items-center justify-between gap-2 rounded-md bg-dark-8/90 px-2 py-1.5 text-white',
        clearPill === 'right'
          ? 'left-2 right-44'
          : clearPill === 'left'
          ? 'left-44 right-2'
          : 'inset-x-2',
        edge === 'top' ? 'top-2' : lifted ? 'bottom-16' : 'bottom-2'
      )}
      style={style}
    >
      <div className="flex min-w-0 items-center gap-1">
        {selected && (
          <ActionIcon
            size="sm"
            variant="subtle"
            color="gray.3"
            aria-label="Previous sticker"
            onClick={() => onStep(-1)}
          >
            <IconChevronLeft size={16} />
          </ActionIcon>
        )}
        <div className="flex min-w-0 flex-col">
          <Text size="xs" fw={600} className="truncate" c="white">
            {selected
              ? `${selectedName ?? 'Sticker'} · ${position} of ${count}`
              : `${count} waiting`}
          </Text>
          {!selected && (
            <Text size="xs" c="gray.3">
              Pick a sticker to approve or decline
            </Text>
          )}
        </div>
        {selected && (
          <ActionIcon
            size="sm"
            variant="subtle"
            color="gray.3"
            aria-label="Next sticker"
            onClick={() => onStep(1)}
          >
            <IconChevronRight size={16} />
          </ActionIcon>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2 max-sm:w-full max-sm:justify-between">
        {selected && (
          <StickerPlacementActions
            key={selected.id}
            placementIds={[selected.id]}
            hasComment={selected.hasComment}
            free={selected.free}
            // Stay on a sticker whose answer did not go through, so it can be retried.
            onDone={(failed) => {
              if (!failed) onAnswered();
            }}
            compact
          />
        )}
        <Link href={STICKER_QUEUE_RECEIVED_URL} className="text-xs text-yellow-4 underline">
          Review all
        </Link>
      </div>
    </div>
  );
}
