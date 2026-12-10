import { Group, Paper, Stack, Text } from '@mantine/core';
import { EdgeMedia } from '~/components/EdgeMedia/EdgeMedia';
import { WithheldMedia } from '~/components/EdgeMedia/WithheldMedia';
import { ModeratorLookupIcon } from '~/components/Moderation/ModeratorLookupMenuItem';
import { NextLink as Link } from '~/components/NextLink/NextLink';
import { moderatorImageLookupPath } from '~/shared/constants/moderator-app';

/** The image id as a link to its page, with the moderator lookup beside it. */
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

/** Every image linked to the article, for moderators only. Renders nothing for anyone else. */
export function ModeratorContentImages({
  images,
  isModerator,
}: {
  images: ModeratorContentImage[] | undefined;
  isModerator: boolean;
}) {
  if (!isModerator || !images?.length) return null;
  return (
    <Paper withBorder p="sm" radius="md" data-testid="mod-content-images">
      <Stack gap="xs">
        <Text fw={600} size="sm">
          Content images ({images.length})
        </Text>
        {images.map((image) => (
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
              {image.ingestion}
            </Text>
          </Group>
        ))}
      </Stack>
    </Paper>
  );
}
