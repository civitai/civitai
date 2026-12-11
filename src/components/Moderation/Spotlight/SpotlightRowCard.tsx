import { ActionIcon, Anchor, Badge, Button, Card, Group, Stack, Text } from '@mantine/core';
import { IconArrowDown, IconArrowUp, IconPhotoOff } from '@tabler/icons-react';
import { useState } from 'react';
import { EdgeMedia } from '~/components/EdgeMedia/EdgeMedia';
import { Tooltip } from '~/components/MantineOverlays';
import { NextLink as Link } from '~/components/NextLink/NextLink';
import { SpotlightForm } from '~/components/Moderation/Spotlight/SpotlightForm';
import type {
  SpotlightContent,
  SpotlightRow,
  SpotlightSurface,
} from '~/components/Moderation/Spotlight/spotlight.api';
import type { SpotlightRowAction } from '~/components/Moderation/Spotlight/useSpotlightWrites';

type Props = {
  surface: SpotlightSurface;
  row: SpotlightRow;
  isFirst: boolean;
  isLast: boolean;
  /** A write is in flight on the page. */
  busy: boolean;
  /** This row's write in flight, shown as loading on its control. */
  pending: SpotlightRowAction | null;
  onSave: (content: SpotlightContent) => Promise<boolean>;
  onEnable: () => void;
  onDisable: () => void;
  onDelete: () => void;
  onMove: (direction: 'up' | 'down') => void;
};

export function SpotlightRowCard({
  surface,
  row,
  isFirst,
  isLast,
  busy,
  pending,
  onSave,
  onEnable,
  onDisable,
  onDelete,
  onMove,
}: Props) {
  const [editing, setEditing] = useState(false);
  const href = surface === 'Models' ? `/models/${row.entityId}` : `/images/${row.entityId}`;

  return (
    <Card withBorder padding="md">
      <Stack gap="sm">
        <Group align="flex-start" wrap="nowrap">
          <SpotlightThumbnail thumbnail={row.thumbnail} />
          <Stack gap={4} className="min-w-0 flex-1">
            <Group gap="xs">
              <Badge color={row.enabled ? 'green' : 'gray'} variant="light">
                {row.enabled ? 'Live' : 'Off'}
              </Badge>
              {row.heroPosition !== null ? (
                <Badge color="blue" variant="light">
                  On hero #{row.heroPosition}
                </Badge>
              ) : (
                row.enabled &&
                !row.skipReason && (
                  <Text size="xs" c="dimmed">
                    Live, past the 7th
                  </Text>
                )
              )}
              {row.isLaunch && (
                <Badge color="blue" variant="light">
                  New launch
                </Badge>
              )}
              <Text fw={600} className="break-words">
                {row.title}
              </Text>
            </Group>
            {row.hook && (
              <Text size="sm" c="dimmed">
                {row.hook}
              </Text>
            )}
            <Text size="sm">
              <Anchor component={Link} href={href} target="_blank">
                {surface === 'Models' ? `Model ${row.entityId}` : `Song ${row.entityId}`}
              </Anchor>
              {surface === 'Models' && (
                <Text span c="dimmed">
                  {[
                    `Version ${row.modelVersionId ?? 'latest'}`,
                    `Cover ${row.coverImageId ?? '-'}`,
                    `Article ${row.articleId ?? '-'}`,
                  ].map((part) => (
                    <span key={part} className="whitespace-nowrap">
                      {` · ${part}`}
                    </span>
                  ))}
                </Text>
              )}
            </Text>
            {row.skipReason && (
              <Text size="sm" c="orange">
                Would not show: {row.skipReason}
              </Text>
            )}
          </Stack>
          <SpotlightOrderButtons
            pending={pending}
            busy={busy}
            isFirst={isFirst}
            isLast={isLast}
            onMove={onMove}
          />
        </Group>

        {editing ? (
          <SpotlightForm
            surface={surface}
            row={row}
            submitLabel="Save"
            onSubmit={async (values) => {
              const ok = await onSave(values);
              if (ok) setEditing(false);
              return ok;
            }}
            onCancel={() => setEditing(false)}
          />
        ) : (
          <SpotlightRowButtons
            enabled={row.enabled}
            pending={pending}
            busy={busy}
            onEnable={onEnable}
            onDisable={onDisable}
            onEdit={() => setEditing(true)}
            onDelete={onDelete}
          />
        )}
      </Stack>
    </Card>
  );
}

export function SpotlightThumbnail({ thumbnail }: { thumbnail: SpotlightRow['thumbnail'] }) {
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
