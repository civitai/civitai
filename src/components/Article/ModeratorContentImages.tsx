import { Anchor, Group, Paper, Stack, Text, UnstyledButton } from '@mantine/core';
import { IconChevronDown, IconChevronRight } from '@tabler/icons-react';
import { useState } from 'react';
import { EdgeMedia } from '~/components/EdgeMedia/EdgeMedia';
import { WithheldMedia } from '~/components/EdgeMedia/WithheldMedia';
import { ModeratorLookupIcon } from '~/components/Moderation/ModeratorLookupMenuItem';
import { NextLink as Link } from '~/components/NextLink/NextLink';
import { moderatorImageLookupPath } from '~/shared/constants/moderator-app';

export function ModeratorImageIdLinks({ id }: { id: number }) {
  return (
    <Group gap={4} wrap="nowrap">
      <Text size="xs" c="dimmed">
        ID:{' '}
        <Text component={Link} href={`/images/${id}`} size="xs" inherit c="blue.5">
          {id}
        </Text>
      </Text>
      <ModeratorLookupIcon path={moderatorImageLookupPath(id)} label="Lookup Image" />
    </Group>
  );
}

export type ModeratorContentImage = {
  id: number;
  /** Null for an image marked csam: no thumbnail is drawn. */
  url: string | null;
  ingestion: string;
};

const SCANNED = 'Scanned';
const PAGE_SIZE = 50;

const INGESTION_LABELS: Record<string, string> = {
  NotFound: 'Not found',
  PendingManualAssignment: 'Awaiting manual review',
  Rescan: 'Rescan queued',
};
const ingestionLabel = (state: string) => INGESTION_LABELS[state] ?? state;

/** "85 Scanned · 3 Pending · 1 Blocked", most common state first. */
function summarizeIngestion(images: ModeratorContentImage[]) {
  const counts = new Map<string, number>();
  for (const { ingestion } of images) counts.set(ingestion, (counts.get(ingestion) ?? 0) + 1);
  return [...counts]
    .sort((a, b) => b[1] - a[1])
    .map(([state, count]) => `${count} ${ingestionLabel(state)}`)
    .join(' · ');
}

/**
 * Every image linked to the article, for moderators only. Renders nothing for anyone else.
 * Collapsed while every image is scanned; opens on the images that are not, so a long article
 * doesn't push its body below a wall of rows.
 */
export function ModeratorContentImages({
  images,
  isModerator,
}: {
  images: ModeratorContentImage[] | undefined;
  isModerator: boolean;
}) {
  const needsLook = images?.filter((image) => image.ingestion !== SCANNED) ?? [];
  const [opened, setOpened] = useState(needsLook.length > 0);
  const [showAll, setShowAll] = useState(false);
  const [shown, setShown] = useState(PAGE_SIZE);
  if (!isModerator || !images?.length) return null;

  const rows = showAll || !needsLook.length ? images : needsLook;
  const hidden = rows.length - shown;
  return (
    <Paper withBorder p="sm" radius="md" data-testid="mod-content-images">
      <Stack gap="xs">
        <UnstyledButton
          onClick={() => setOpened((o) => !o)}
          aria-expanded={opened}
          className="-m-1 rounded p-1 hover:bg-gray-0 dark:hover:bg-dark-5"
        >
          <Group gap="xs" columnGap="xs" rowGap={0}>
            {opened ? <IconChevronDown size={16} /> : <IconChevronRight size={16} />}
            <Text fw={600} size="sm">
              Content images ({images.length})
            </Text>
            <Text size="xs" c="dimmed">
              {summarizeIngestion(images)}
            </Text>
          </Group>
        </UnstyledButton>
        {opened && (
          <>
            {/* Bounded so the header stays in reach on an article with hundreds of images. */}
            <Stack gap="xs" className="max-h-[60vh] overflow-y-auto">
              {rows.slice(0, shown).map((image) => (
                <Group key={image.id} gap="sm" wrap="nowrap">
                  <div className="relative size-12 shrink-0 overflow-hidden rounded bg-gray-1 dark:bg-gray-8">
                    {image.url === null ? (
                      <WithheldMedia compact />
                    ) : (
                      <EdgeMedia
                        src={image.url}
                        width={48}
                        className="size-full object-cover"
                        alt={`Content image ${image.id}`}
                      />
                    )}
                  </div>
                  <ModeratorImageIdLinks id={image.id} />
                  <Text size="xs" c="dimmed">
                    {ingestionLabel(image.ingestion)}
                  </Text>
                </Group>
              ))}
              {hidden > 0 && (
                <Anchor
                  component="button"
                  type="button"
                  size="xs"
                  className="self-start"
                  onClick={() => setShown((n) => n + PAGE_SIZE)}
                >
                  Show {Math.min(hidden, PAGE_SIZE)} more ({hidden} not shown)
                </Anchor>
              )}
            </Stack>
            {needsLook.length > 0 && needsLook.length < images.length && (
              <Anchor
                component="button"
                type="button"
                size="xs"
                className="self-start"
                onClick={() => setShowAll((s) => !s)}
              >
                {showAll
                  ? `Show only not scanned (${needsLook.length})`
                  : `Show all (${images.length})`}
              </Anchor>
            )}
          </>
        )}
      </Stack>
    </Paper>
  );
}
