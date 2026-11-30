import { Badge } from '@mantine/core';
import { IconEyeOff, IconLink, IconLock } from '@tabler/icons-react';
import { CollectionReadConfiguration } from '~/shared/utils/prisma/enums';

/** Who can see a folder, for its owner: nothing for a public folder on the profile. */
export function FolderPrivacyBadges({
  read,
  hidden,
}: {
  read: CollectionReadConfiguration;
  hidden?: boolean;
}) {
  if (read === CollectionReadConfiguration.Public && !hidden) return null;
  return (
    <div className="flex flex-wrap gap-1">
      {read === CollectionReadConfiguration.Private && (
        <Badge size="sm" color="red" variant="light" leftSection={<IconLock size={12} />}>
          Private · only you
        </Badge>
      )}
      {read === CollectionReadConfiguration.Unlisted && (
        <Badge size="sm" color="blue" variant="light" leftSection={<IconLink size={12} />}>
          Unlisted · link only
        </Badge>
      )}
      {hidden && (
        <Badge size="sm" color="yellow" variant="light" leftSection={<IconEyeOff size={12} />}>
          Hidden from profile
        </Badge>
      )}
    </div>
  );
}
