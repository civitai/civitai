import { Anchor, Card, Text } from '@mantine/core';
import { IconLayoutList } from '@tabler/icons-react';
import { AspectRatioImageCard } from '~/components/CardTemplates/AspectRatioImageCard';
import { ContentClamp } from '~/components/ContentClamp/ContentClamp';
import { RoutedDialogLink } from '~/components/Dialog/RoutedDialogLink';
import { useImageSidebarEvent } from '~/components/Image/DetailV2/ImageSidebarEvents';
import { NextLink } from '~/components/NextLink/NextLink';
import { RenderHtml } from '~/components/RenderHtml/RenderHtml';
import { useStorylineMode } from '~/components/Storyline/StorylineModeProvider';

const STRIP = 4;

type Sibling = Parameters<typeof AspectRatioImageCard>[0]['image'] & { id: number };

/**
 * The image's post in the detail sidebar. In storyline mode the description is left out: the
 * reader shows it under the stage (`StorylineChapterDescription`).
 *
 * With `postId`, the title links to the post, and `siblings` (the post's other images this viewer
 * may see) show as a strip of up to four with a "+N" tile; an untitled post reads "From this post".
 */
export function ImageDetailPostCard({
  post,
  postId,
  siblings = [],
  totalLabel,
}: {
  post: { title: string | null; detail: string | null } | null | undefined;
  postId?: number;
  siblings?: Sibling[];
  /** "5 images" or "20+ images", for the whole post. */
  totalLabel?: string;
}) {
  const storyline = useStorylineMode();
  const sendSidebarEvent = useImageSidebarEvent();
  const detail = storyline.active ? null : post?.detail;
  if (!post || !(post.title || detail || siblings.length)) return null;

  const shown = siblings.slice(0, STRIP);
  const more = siblings.length - shown.length;
  const title = post.title ?? (postId ? 'From this post' : null);

  return (
    <Card className="flex flex-col gap-3 rounded-xl" data-testid="image-detail-post-card">
      <div className="flex items-center gap-2">
        <Text className="flex min-w-0 items-center gap-2 text-xl font-semibold">
          <IconLayoutList className="shrink-0" />
          {postId ? (
            <Anchor
              component={NextLink}
              href={`/posts/${postId}`}
              c="inherit"
              className="truncate"
              onClick={() => sendSidebarEvent('post', 'click')}
            >
              {title}
            </Anchor>
          ) : (
            <span>{title}</span>
          )}
        </Text>
        {postId && totalLabel && (
          <Anchor
            component={NextLink}
            href={`/posts/${postId}`}
            size="sm"
            className="ml-auto shrink-0"
            onClick={() => sendSidebarEvent('post', 'click')}
          >
            {totalLabel} →
          </Anchor>
        )}
      </div>
      {detail && (
        <ContentClamp maxHeight={75}>
          <RenderHtml html={detail} />
        </ContentClamp>
      )}
      {postId && shown.length > 0 && (
        <div className="grid grid-cols-5 gap-2">
          {shown.map((image) => (
            <RoutedDialogLink
              key={image.id}
              name="imageDetail"
              state={{ imageId: image.id }}
              onClick={() => sendSidebarEvent('post', 'click', { targetId: image.id })}
            >
              <AspectRatioImageCard
                aspectRatio="square"
                image={image}
                hideLevelBadge
                explain={false}
              />
            </RoutedDialogLink>
          ))}
          {more > 0 && (
            <NextLink
              href={`/posts/${postId}`}
              className="flex aspect-square items-center justify-center rounded-md bg-gray-1 text-sm font-semibold dark:bg-dark-5"
              onClick={() => sendSidebarEvent('post', 'click')}
            >
              +{more}
            </NextLink>
          )}
        </div>
      )}
    </Card>
  );
}
