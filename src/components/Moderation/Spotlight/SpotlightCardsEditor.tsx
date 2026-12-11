import { Alert, Anchor, Badge, Button, Card, Group, Loader, Stack, Text } from '@mantine/core';
import { IconPlus } from '@tabler/icons-react';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { openConfirm } from '~/components/Dialog/Common/ConfirmDialog';
import { openContentDialog } from '~/components/Dialog/Common/ContentDialog';
import { SpotlightCardForm } from '~/components/Moderation/Spotlight/SpotlightCardForm';
import {
  SpotlightOrderButtons,
  SpotlightRowButtons,
  SpotlightThumbnail,
} from '~/components/Moderation/Spotlight/SpotlightRowCard';
import type { SpotlightSurface } from '~/components/Moderation/Spotlight/spotlight.api';
import type {
  SpotlightCardContent,
  SpotlightCardRow,
} from '~/components/Moderation/Spotlight/spotlight-card.api';
import {
  createSpotlightCard,
  deleteSpotlightCard,
  disableSpotlightCard,
  enableSpotlightCard,
  listSpotlightCards,
  moveSpotlightCard,
  updateSpotlightCard,
} from '~/components/Moderation/Spotlight/spotlight-card.api';
import type { SpotlightRowAction } from '~/components/Moderation/Spotlight/useSpotlightWrites';
import { useSpotlightWrites } from '~/components/Moderation/Spotlight/useSpotlightWrites';

/** Spotlight v2: the surface's cards, with the same live-hero rules as rows. */
export function SpotlightCardsEditor({ surface }: { surface: SpotlightSurface }) {
  const {
    data: cards = [],
    isLoading,
    error,
    refetch,
  } = useQuery({
    queryKey: ['mod-landing-spotlight-card', surface],
    queryFn: () => listSpotlightCards(surface),
  });
  const { busy, pendingFor, writeRow, add } = useSpotlightWrites(refetch);

  const openAdd = () =>
    openContentDialog({
      title: `Add a ${surface} card`,
      size: 'lg',
      children: ({ close }) => (
        <SpotlightCardForm
          submitLabel="Add"
          onSubmit={async (content) => {
            const ok = await add(
              () => createSpotlightCard(surface, content),
              'Could not add the card'
            );
            if (ok) close();
            return ok;
          }}
        />
      ),
    });

  return (
    <Stack gap="md">
      <Group justify="space-between" align="flex-start" wrap="nowrap">
        <Text c="dimmed" size="sm">
          Shown instead of the rows while the landing-spotlight-cards flag is on; with no live card
          the page falls back to the rows. New and edited cards are off until you enable them.
        </Text>
        <Button
          leftSection={<IconPlus size={16} />}
          onClick={openAdd}
          disabled={busy}
          className="shrink-0"
        >
          Add card
        </Button>
      </Group>

      {isLoading ? (
        <Loader className="self-center" />
      ) : error ? (
        <Alert color="red" title="Could not load the cards">
          <Stack gap="xs" align="flex-start">
            <Text size="sm">{(error as Error).message}</Text>
            <Button size="xs" variant="default" onClick={() => refetch()}>
              Retry
            </Button>
          </Stack>
        </Alert>
      ) : cards.length === 0 ? (
        <Text c="dimmed">No cards yet.</Text>
      ) : (
        <Stack gap="sm">
          {cards.map((card, index) => (
            <SpotlightCardRowCard
              key={card.id}
              card={card}
              isFirst={index === 0}
              isLast={index === cards.length - 1}
              busy={busy}
              pending={pendingFor(card.id)}
              onSave={(content) =>
                writeRow(card.id, 'save', () =>
                  updateSpotlightCard({
                    id: card.id,
                    ...content,
                    // An unchanged cover is not sent, so the card keeps it without re-checking it.
                    cover: content.cover.id === card.cover?.id ? undefined : content.cover,
                  })
                )
              }
              onEnable={() => writeRow(card.id, 'enable', () => enableSpotlightCard(card))}
              onDisable={() => writeRow(card.id, 'disable', () => disableSpotlightCard(card.id))}
              onMove={(direction) =>
                writeRow(card.id, direction, () =>
                  moveSpotlightCard(surface, cards, card.id, direction)
                )
              }
              onDelete={() =>
                openConfirm({
                  title: 'Delete this card?',
                  message: `"${card.title}" is removed from the ${surface} spotlight for good.`,
                  labels: { confirm: 'Delete' },
                  confirmProps: { color: 'red' },
                  onConfirm: () => writeRow(card.id, 'delete', () => deleteSpotlightCard(card.id)),
                })
              }
            />
          ))}
        </Stack>
      )}
    </Stack>
  );
}

type RowProps = {
  card: SpotlightCardRow;
  isFirst: boolean;
  isLast: boolean;
  busy: boolean;
  pending: SpotlightRowAction | null;
  onSave: (content: SpotlightCardContent) => Promise<boolean>;
  onEnable: () => void;
  onDisable: () => void;
  onDelete: () => void;
  onMove: (direction: 'up' | 'down') => void;
};

function SpotlightCardRowCard({
  card,
  isFirst,
  isLast,
  busy,
  pending,
  onSave,
  onEnable,
  onDisable,
  onDelete,
  onMove,
}: RowProps) {
  const [editing, setEditing] = useState(false);
  const links = [
    ...(card.href ? [{ label: 'Card', href: card.href }] : []),
    ...card.buttons.map((button) => ({ label: button.label, href: button.href })),
  ];

  return (
    <Card withBorder padding="md">
      <Stack gap="sm">
        <Group align="flex-start" wrap="nowrap">
          <SpotlightThumbnail thumbnail={card.cover} />
          <Stack gap={4} className="min-w-0 flex-1">
            <Group gap="xs">
              <Badge color={card.enabled ? 'green' : 'gray'} variant="light">
                {card.enabled ? 'Live' : 'Off'}
              </Badge>
              {card.heroPosition !== null && (
                <Badge color="blue" variant="light">
                  On hero #{card.heroPosition}
                </Badge>
              )}
              {card.badges.map((badge, index) => (
                <Badge key={index} color={badge.color} variant="filled">
                  {badge.label}
                </Badge>
              ))}
              <Text fw={600} className="break-words">
                {card.title}
              </Text>
            </Group>
            {card.hook && (
              <Text size="sm" c="dimmed">
                {card.hook}
              </Text>
            )}
            {links.length > 0 && (
              <Text size="sm" className="break-all">
                {links.map((link, index) => (
                  <span key={index}>
                    {index > 0 && ' · '}
                    <Text span c="dimmed">
                      {link.label}:{' '}
                    </Text>
                    <Anchor href={link.href} target="_blank" rel="noopener noreferrer">
                      {link.href}
                    </Anchor>
                  </span>
                ))}
              </Text>
            )}
            {card.skipReason && (
              <Text size="sm" c="orange">
                Would not show: {card.skipReason}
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
          <SpotlightCardForm
            card={card}
            submitLabel="Save"
            onSubmit={async (content) => {
              const ok = await onSave(content);
              if (ok) setEditing(false);
              return ok;
            }}
            onCancel={() => setEditing(false)}
          />
        ) : (
          <SpotlightRowButtons
            enabled={card.enabled}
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
