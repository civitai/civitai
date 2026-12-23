import type { ThemeIconProps } from '@mantine/core';
import { Badge, Text, ThemeIcon } from '@mantine/core';
import type { IconProps } from '@tabler/icons-react';
import {
  IconAutomaticGearbox,
  IconExclamationMark,
  IconMessage,
  IconPinFilled,
  IconUserPlus,
} from '@tabler/icons-react';
import clsx from 'clsx';
import { RoutedDialogLink } from '~/components/Dialog/RoutedDialogLink';
import { useImagesAsPostsInfiniteContext } from '~/components/Image/AsPosts/ImagesAsPostsInfiniteProvider';
import { LegacyActionIcon } from '~/components/LegacyActionIcon/LegacyActionIcon';
import { HoverCard, Tooltip } from '~/components/MantineOverlays';
import { NextLink as Link } from '~/components/NextLink/NextLink';
import { ThumbsDownIcon, ThumbsUpIcon } from '~/components/ThumbsIcon/ThumbsIcon';
import type { ImagesAsPostModel } from '~/server/controllers/image.controller';

// What a gallery card says about its post, shared by the post header and the song card.

type MarkerProps = { data: ImagesAsPostModel };

export function PinnedIndicator({
  iconProps,
  className,
  ...themeIconProps
}: Omit<ThemeIconProps, 'children'> & { iconProps?: IconProps }) {
  return (
    <HoverCard width={300} withArrow withinPortal>
      <HoverCard.Target>
        <ThemeIcon {...themeIconProps} className="absolute -right-1.5 -top-1.5 z-10">
          <IconPinFilled {...iconProps} />
        </ThemeIcon>
      </HoverCard.Target>
      <HoverCard.Dropdown px="md" py={8}>
        <Text size="sm" fw={600}>
          Pinned Post
        </Text>
        <Text size="xs">
          The creator of this post has pinned this because it is an excellent showcase of the
          resource&apos;s ability
        </Text>
      </HoverCard.Dropdown>
    </HoverCard>
  );
}

/** How the post is tied to the version on the page, when it was not posted to a listed version. */
export function PostResourceIndicators({ data, className }: MarkerProps & { className?: string }) {
  const { modelVersions, filters } = useImagesAsPostsInfiniteContext();
  if (modelVersions?.some((x) => x.id === data.modelVersionId)) return null;
  const versionId = filters.modelVersionId as number;
  const fromAutoResource = data.images.some((i) => i.modelVersionIds?.includes(versionId));
  const fromManualResource = data.images.some((i) => i.modelVersionIdsManual?.includes(versionId));
  if (!fromAutoResource && !fromManualResource) return null;

  return (
    <div className={clsx('flex items-center gap-1', className)}>
      {fromAutoResource && (
        <Tooltip label="Auto-detected resource" withArrow>
          <ThemeIcon color="teal" variant="light" radius="xl" size={18}>
            <IconAutomaticGearbox size={16} />
          </ThemeIcon>
        </Tooltip>
      )}
      {fromManualResource && (
        <Tooltip label="Manually-added resource" withArrow>
          <ThemeIcon color="cyan" variant="light" radius="xl" size={18}>
            <IconUserPlus size={16} />
          </ThemeIcon>
        </Tooltip>
      )}
    </div>
  );
}

/** Marks the post's author as the creator of the model (or 3D model) the gallery is for. */
export function PostOPBadge({ data }: MarkerProps) {
  const { source } = useImagesAsPostsInfiniteContext();
  const creatorUserId = source.kind === 'model' ? source.model.user.id : source.creatorUserId;
  if (data.user.id !== creatorUserId) return null;
  return (
    <Badge size="xs" color="violet" radius="xl" className="shrink-0">
      OP
    </Badge>
  );
}

export function PostUnpublishedMarker({ data, size }: MarkerProps & { size?: number }) {
  if (data.publishedAt) return null;
  return (
    <Tooltip label="Post not Published" withArrow>
      <Link href={`/posts/${data.postId}/edit`} className={size ? 'flex' : undefined}>
        <LegacyActionIcon color="red" variant="outline" size={size}>
          <IconExclamationMark />
        </LegacyActionIcon>
      </Link>
    </Tooltip>
  );
}

export function PostReviewBadge({ data, compact }: MarkerProps & { compact?: boolean }) {
  if (!data.review) return null;
  const isThumbsUp = !!data.review.recommended;
  const iconSize = compact ? 16 : undefined;
  return (
    <RoutedDialogLink name="resourceReview" state={{ reviewId: data.review.id }}>
      <Badge
        variant="light"
        radius="md"
        size="lg"
        style={{
          userSelect: 'none',
          padding: 4,
          height: 'auto',
          cursor: 'pointer',
        }}
        color={isThumbsUp ? 'success.5' : 'red'}
      >
        <div className="flex flex-nowrap items-center gap-1">
          {isThumbsUp ? (
            <ThumbsUpIcon filled size={iconSize} />
          ) : (
            <ThumbsDownIcon filled size={iconSize} />
          )}
          {data.review.details && <IconMessage size={iconSize ?? 18} strokeWidth={2.5} />}
        </div>
      </Badge>
    </RoutedDialogLink>
  );
}
