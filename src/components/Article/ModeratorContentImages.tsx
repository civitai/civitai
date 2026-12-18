import { Group, Paper, Stack, Text, UnstyledButton } from '@mantine/core';
import { IconChevronDown, IconChevronRight, IconShieldCheck } from '@tabler/icons-react';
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

/** Every image linked to the article, for moderators only. Renders nothing for anyone else.
 * One closed line while every image is scanned; opens on its own, trouble first, when one is not. */
export function ModeratorContentImages({
  images,
  isModerator,
}: {
  images: ModeratorContentImage[] | undefined;
  isModerator: boolean;
}) {
  const trouble = images?.filter((image) => image.ingestion !== 'Scanned') ?? [];
  const [open, setOpen] = useState(trouble.length > 0);
  const [showScanned, setShowScanned] = useState(false);
  if (!isModerator || !images?.length) return null;
  const scanned = images.filter((image) => image.ingestion === 'Scanned');
  const shown = trouble.length > 0 && !showScanned ? trouble : [...trouble, ...scanned];
  return (
    <Paper withBorder px="sm" py={6} radius="md" data-testid="mod-content-images">
      <UnstyledButton
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="flex w-full items-center gap-2"
      >
        <IconShieldCheck size={16} />
        <Text fw={600} size="sm">
          Content images ({images.length})
        </Text>
        {trouble.length > 0 ? (
          <Text size="xs" c="red.5">
            {trouble.length} need review
          </Text>
        ) : (
          <Text size="xs" c="green.5">
            all scanned
          </Text>
        )}
        <Text size="xs" c="dimmed" className="ml-auto">
          {open ? 'Hide' : 'Show'}
        </Text>
        {open ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}
      </UnstyledButton>
      {open && (
        <Stack gap="xs" mt="xs">
          {shown.map((image) => (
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
              <Text size="xs" c={image.ingestion === 'Scanned' ? 'dimmed' : 'red.5'}>
                {image.ingestion}
              </Text>
            </Group>
          ))}
          {trouble.length > 0 && scanned.length > 0 && (
            <UnstyledButton onClick={() => setShowScanned((s) => !s)}>
              <Text size="xs" c="dimmed">
                {showScanned ? 'Hide scanned' : `+ ${scanned.length} scanned · show all`}
              </Text>
            </UnstyledButton>
          )}
        </Stack>
      )}
    </Paper>
  );
}
