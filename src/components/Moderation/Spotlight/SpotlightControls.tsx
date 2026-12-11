import { ActionIcon, Button, Group } from '@mantine/core';
import { IconArrowDown, IconArrowUp, IconPhotoOff } from '@tabler/icons-react';
import { EdgeMedia } from '~/components/EdgeMedia/EdgeMedia';
import { Tooltip } from '~/components/MantineOverlays';
import type { SpotlightCardRow } from '~/components/Moderation/Spotlight/spotlight-card.api';
import type { SpotlightRowAction } from '~/components/Moderation/Spotlight/useSpotlightWrites';

export function SpotlightThumbnail({ thumbnail }: { thumbnail: SpotlightCardRow['cover'] }) {
  if (!thumbnail)
    return (
      <div className="flex size-16 shrink-0 items-center justify-center rounded-md bg-gray-2 dark:bg-dark-5">
        <IconPhotoOff size={20} className="text-gray-6" />
      </div>
    );
  return (
    <div className="size-16 shrink-0 overflow-hidden rounded-md bg-gray-2 dark:bg-dark-5">
      <EdgeMedia
        src={thumbnail.url}
        type={thumbnail.type}
        name={thumbnail.id.toString()}
        imageId={thumbnail.id}
        width={128}
        anim={false}
        alt=""
        className="size-full object-cover"
        wrapperProps={{ className: 'size-full' }}
      />
    </div>
  );
}

type OrderProps = {
  pending: SpotlightRowAction | null;
  busy: boolean;
  isFirst: boolean;
  isLast: boolean;
  onMove: (direction: 'up' | 'down') => void;
};

export function SpotlightOrderButtons({ pending, busy, isFirst, isLast, onMove }: OrderProps) {
  return (
    <Group gap={4} wrap="nowrap">
      <Tooltip label="Move up">
        <ActionIcon
          variant="default"
          aria-label="Move up"
          loading={pending === 'up'}
          disabled={busy || isFirst}
          onClick={() => onMove('up')}
        >
          <IconArrowUp size={16} />
        </ActionIcon>
      </Tooltip>
      <Tooltip label="Move down">
        <ActionIcon
          variant="default"
          aria-label="Move down"
          loading={pending === 'down'}
          disabled={busy || isLast}
          onClick={() => onMove('down')}
        >
          <IconArrowDown size={16} />
        </ActionIcon>
      </Tooltip>
    </Group>
  );
}

type ButtonsProps = {
  enabled: boolean;
  pending: SpotlightRowAction | null;
  busy: boolean;
  onEnable: () => void;
  onDisable: () => void;
  onEdit: () => void;
  onDelete: () => void;
};

export function SpotlightRowButtons({
  enabled,
  pending,
  busy,
  onEnable,
  onDisable,
  onEdit,
  onDelete,
}: ButtonsProps) {
  return (
    <Group gap="xs">
      {enabled ? (
        <Button
          size="xs"
          variant="default"
          loading={pending === 'disable'}
          disabled={busy}
          onClick={onDisable}
        >
          Disable
        </Button>
      ) : (
        <Button
          size="xs"
          color="green"
          loading={pending === 'enable'}
          disabled={busy}
          onClick={onEnable}
        >
          Enable
        </Button>
      )}
      <Button size="xs" variant="default" disabled={busy} onClick={onEdit}>
        Edit
      </Button>
      <Button
        size="xs"
        variant="subtle"
        color="red"
        loading={pending === 'delete'}
        disabled={busy}
        onClick={onDelete}
      >
        Delete
      </Button>
    </Group>
  );
}
