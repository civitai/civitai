import { Text } from '@mantine/core';
import type { CSSProperties, ReactNode } from 'react';
import { useImageSidebarEvent } from '~/components/Image/DetailV2/ImageSidebarEvents';
import { NextLink as Link } from '~/components/NextLink/NextLink';
import { getTagFeedHref } from '~/components/VotableTags/tagFeedHref';
import { getTagDisplayName } from '~/libs/tags';
import type { MediaType } from '~/shared/utils/prisma/enums';

/** A tag's link to its feed, under its display name; the chip and the sidebar's tag line share it. */
export function TagFeedLink({
  tagId,
  name,
  mediaType,
  title,
  className,
  style,
  children,
}: {
  tagId: number;
  name: string;
  mediaType?: MediaType;
  title?: string;
  className?: string;
  style?: CSSProperties;
  /** Shown after the name, inside the link (the line's separating comma). */
  children?: ReactNode;
}) {
  const sendSidebarEvent = useImageSidebarEvent();
  return (
    <Text
      component={Link}
      href={getTagFeedHref(tagId, mediaType)}
      data-activity="tag-click:image"
      // A tag still being voted in has id 0.
      onClick={() => sendSidebarEvent('tags', 'click', tagId > 0 ? { targetId: tagId } : {})}
      title={title}
      className={className}
      style={style}
      inherit
    >
      {getTagDisplayName(name)}
      {children}
    </Text>
  );
}
