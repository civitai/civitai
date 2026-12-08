import React, { forwardRef } from 'react';
import type { ComboboxItem } from '@mantine/core';
import { Group, Stack, Text, ThemeIcon } from '@mantine/core';
import { IconPhotoOff } from '@tabler/icons-react';
import { ViewMoreItem } from '~/components/AutocompleteSearch/renderItems/common';
import { EdgeMedia } from '~/components/EdgeMedia/EdgeMedia';
import { MediaHash } from '~/components/ImageHash/ImageHash';
import type { SearchIndexDataMap } from '~/components/Search/search.utils2';
import { getIsSafeBrowsingLevel } from '~/shared/constants/browsingLevel.constants';

export const Model3DSearchItem = forwardRef<
  HTMLDivElement,
  ComboboxItem & { hit: SearchIndexDataMap['model3d'][number] }
>(({ value, hit, ...props }, ref) => {
  if (!hit) return <ViewMoreItem ref={ref} value={value} {...props} />;

  const { name, user, thumbnailImage, nsfwLevel } = hit;
  // As Model3DCard: the stricter of the model's and its thumbnail's level decides the blur.
  const blurred =
    !!thumbnailImage &&
    !getIsSafeBrowsingLevel(Math.max(thumbnailImage.nsfwLevel ?? 0, nsfwLevel ?? 0));

  return (
    <Group ref={ref} {...props} key={hit.id} gap="md" align="flex-start" wrap="nowrap">
      <div className="relative flex size-16 shrink-0 items-center justify-center overflow-hidden rounded-md">
        {!thumbnailImage ? (
          <ThemeIcon variant="light" size={64} radius={0}>
            <IconPhotoOff size={32} />
          </ThemeIcon>
        ) : blurred ? (
          <div data-testid="model3d-thumbnail-blurred" className="absolute inset-0">
            <MediaHash {...thumbnailImage} />
          </div>
        ) : (
          <EdgeMedia
            src={thumbnailImage.url}
            name={thumbnailImage.name ?? thumbnailImage.id.toString()}
            type={thumbnailImage.type}
            alt={name}
            anim={false}
            width={450}
            className="absolute inset-0 size-full object-cover"
          />
        )}
      </div>
      <Stack gap={4} className="min-w-0 flex-1">
        <Text size="sm" fw={600} lineClamp={1}>
          {name}
        </Text>
        <Text size="xs" c="dimmed" lineClamp={1}>
          {user.username}
        </Text>
      </Stack>
    </Group>
  );
});

Model3DSearchItem.displayName = 'Model3DSearchItem';
