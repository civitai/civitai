import { ActionIcon, Anchor, Badge, Button, Card, Group, Stack, Text } from '@mantine/core';
import { IconArrowDown, IconArrowUp } from '@tabler/icons-react';
import { useState } from 'react';
import { NextLink as Link } from '~/components/NextLink/NextLink';
import { SpotlightForm } from '~/components/Moderation/Spotlight/SpotlightForm';
import type {
  SpotlightFormInput,
  SpotlightRow,
  SpotlightSurface,
} from '~/components/Moderation/Spotlight/spotlight.api';

type Props = {
  surface: SpotlightSurface;
  row: SpotlightRow;
  isFirst: boolean;
  isLast: boolean;
  /** Any write in flight on the page: one at a time, so a reorder never races an edit. */
  busy: boolean;
  onSave: (values: SpotlightFormInput) => Promise<boolean>;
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
        <Group justify="space-between" align="flex-start" wrap="nowrap">
          <Stack gap={4} className="min-w-0">
            <Group gap="xs">
              <Badge color={row.enabled ? 'green' : 'gray'} variant="light">
                {row.enabled ? 'Live' : 'Off'}
              </Badge>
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
                  {` · Version ${row.modelVersionId ?? '-'} · Cover ${
                    row.coverImageId ?? '-'
                  } · Article ${row.articleId ?? '-'}`}
                </Text>
              )}
            </Text>
            {row.skipReason && (
              <Text size="sm" c="orange">
                Would not show: {row.skipReason}
              </Text>
            )}
          </Stack>
          <Group gap={4} wrap="nowrap">
            <ActionIcon
              variant="default"
              aria-label="Move up"
              disabled={busy || isFirst}
              onClick={() => onMove('up')}
            >
              <IconArrowUp size={16} />
            </ActionIcon>
            <ActionIcon
              variant="default"
              aria-label="Move down"
              disabled={busy || isLast}
              onClick={() => onMove('down')}
            >
              <IconArrowDown size={16} />
            </ActionIcon>
          </Group>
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
          <Group gap="xs">
            {row.enabled ? (
              <Button size="xs" variant="default" disabled={busy} onClick={onDisable}>
                Disable
              </Button>
            ) : (
              <Button size="xs" color="green" disabled={busy} onClick={onEnable}>
                Enable
              </Button>
            )}
            <Button size="xs" variant="default" disabled={busy} onClick={() => setEditing(true)}>
              Edit
            </Button>
            <Button size="xs" variant="subtle" color="red" disabled={busy} onClick={onDelete}>
              Delete
            </Button>
          </Group>
        )}
      </Stack>
    </Card>
  );
}
