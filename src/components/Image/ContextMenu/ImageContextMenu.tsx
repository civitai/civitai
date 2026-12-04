import type { ActionIconProps } from '@mantine/core';
import { useRouter } from 'next/router';
import React from 'react';
import type { ImageContextMenuProps } from '~/components/Image/ContextMenu/ImageMenuItems';
import { ImageContextMenuWrapper } from '~/components/Image/ContextMenu/ContextMenu';
import { useStorylineItemPrefetch } from '~/components/Storyline/StartStorylineFromImageMenuItem';
import { LazyImageMenuItems } from '~/components/Image/ContextMenu/LazyImageMenuItems';

export function ImageContextMenu({
  context,
  additionalMenuItems,
  leadingMenuItems,
  noDelete = false,
  postImageCount,
  image,
  children,
  ...actionIconProps
}: ImageContextMenuProps & ActionIconProps) {
  const router = useRouter();
  const storyPrefetch = useStorylineItemPrefetch(
    image.id,
    (context ?? 'image') === 'image' && image.type === 'image'
  );
  const props = {
    image,
    context,
    additionalMenuItems,
    leadingMenuItems,
    postImageCount,
  };

  return (
    <ImageContextMenuWrapper image={image} {...actionIconProps} {...storyPrefetch}>
      <LazyImageMenuItems
        {...props}
        disableDelete={router.pathname.includes('/collections') || noDelete}
      />
    </ImageContextMenuWrapper>
  );
}
