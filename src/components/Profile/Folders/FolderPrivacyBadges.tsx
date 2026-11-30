import type { MantineSize } from '@mantine/core';
import { Badge } from '@mantine/core';
import { IconFolderOff } from '@tabler/icons-react';
import { collectionReadPrivacyData } from '~/components/Collections/collection.utils';
import { CollectionReadConfiguration } from '~/shared/utils/prisma/enums';

const readLabels: Partial<Record<CollectionReadConfiguration, { color: string; label: string }>> = {
  [CollectionReadConfiguration.Private]: { color: 'red', label: 'Private · only you' },
  [CollectionReadConfiguration.Unlisted]: { color: 'blue', label: 'Unlisted · link only' },
};

/** Who can see a folder: nothing for a public folder on the profile. */
export function FolderPrivacyBadges({
  read,
  hidden,
  size = 'sm',
}: {
  read: CollectionReadConfiguration;
  hidden?: boolean;
  size?: MantineSize;
}) {
  const restricted = readLabels[read];
  if (!restricted && !hidden) return null;
  const ReadIcon = collectionReadPrivacyData[read].icon;
  return (
    <div className="flex flex-wrap gap-1">
      {restricted && (
        <Badge
          size={size}
          color={restricted.color}
          variant="light"
          leftSection={<ReadIcon size={12} />}
        >
          {restricted.label}
        </Badge>
      )}
      {hidden && (
        <Badge size={size} color="yellow" variant="light" leftSection={<IconFolderOff size={12} />}>
          Hidden from profile
        </Badge>
      )}
    </div>
  );
}
