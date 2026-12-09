import { Button } from '@mantine/core';
import {
  IconArrowRight,
  IconClock,
  IconHeart,
  IconPhoto,
  IconWallpaper,
} from '@tabler/icons-react';
import React from 'react';
import { useBrowsingLevelDebounced } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { ArticleCard } from '~/components/Cards/ArticleCard';
import { ImageCard } from '~/components/Cards/ImageCard';
import { useQueryArticles } from '~/components/Article/article.utils';
import { useQueryImages } from '~/components/Image/image.utils';
import { ImagesProvider } from '~/components/Image/Providers/ImagesProvider';
import { useInViewDynamic } from '~/components/IntersectionObserver/IntersectionObserverProvider';
import { NextLink } from '~/components/NextLink/NextLink';
import { useAddToShowcaseAction } from '~/components/Profile/AddToShowcaseMenuItem';
import { useSetProfileBackground } from '~/components/Profile/SetAsBackground';
import type { ProfileSectionProps } from '~/components/Profile/ProfileSection';
import { ProfileSection, ProfileSectionPreview } from '~/components/Profile/ProfileSection';
import { getRecentTileLayout } from '~/components/Profile/Sections/recent-section.utils';
import { PROFILE_IMAGE_MEDIA_TYPES } from '~/components/Profile/profile.utils';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { ArticleSort, ImageSort } from '~/server/common/enums';
import type { ImagesInfiniteModel } from '~/server/services/image.service';
import { MetricTimeframe } from '~/shared/utils/prisma/enums';
import classes from '~/components/Profile/ProfileSection.module.css';

export const RecentSection = ({ user }: ProfileSectionProps) => {
  const [ref, inView] = useInViewDynamic({ id: 'profile-recent-section' });
  const currentUser = useCurrentUser();
  const isOwner = currentUser?.id === user.id;
  const browsingLevel = useBrowsingLevelDebounced();

  const { images, isLoading: imagesLoading } = useQueryImages(
    {
      sort: ImageSort.Newest,
      period: MetricTimeframe.AllTime,
      limit: 1,
      userId: user.id,
      types: PROFILE_IMAGE_MEDIA_TYPES,
      withMeta: false,
      include: ['profilePictures', 'cosmetics'],
      browsingLevel,
      notPublished: false,
    },
    { keepPreviousData: true, enabled: inView }
  );
  const { articles, isLoading: articlesLoading } = useQueryArticles(
    { limit: 1, username: user.username, sort: ArticleSort.Newest },
    { keepPreviousData: true, enabled: inView }
  );

  const image = images[0];
  const article = articles[0];
  const layout = image ? getRecentTileLayout(image) : undefined;
  const isLoading = imagesLoading || articlesLoading;
  const isNullState = !isLoading && !image && !article;

  if (isNullState && inView) return null;

  return (
    <div ref={ref} className={isNullState ? undefined : classes.profileSection}>
      {inView &&
        (isLoading ? (
          <ProfileSectionPreview columnCount={3} />
        ) : (
          <ProfileSection title="Most recent" icon={<IconClock />}>
            <RecentTiles
              columns={layout?.columns}
              image={
                image && (
                  <ImagesProvider images={[image]}>
                    <ImageCard
                      data={image}
                      hideCreator
                      aspectRatio={layout?.imageRatio}
                      mediaWidth={layout?.mediaWidth}
                    />
                  </ImagesProvider>
                )
              }
              imageActions={image && isOwner && <OwnerImageActions image={image} />}
              article={
                article && (
                  <ArticleCard
                    data={article}
                    aspectRatio={layout?.articleRatio ?? 'landscape'}
                    label="Latest article"
                  />
                )
              }
              articleActions={
                article && (
                  <Button
                    component={NextLink}
                    href={`/user/${user.username}/articles?sort=${ArticleSort.Newest}`}
                    variant="subtle"
                    className={classes.linkButton}
                    size="compact-sm"
                    rightSection={<IconArrowRight size={14} />}
                  >
                    All articles
                  </Button>
                )
              }
            />
          </ProfileSection>
        ))}
    </div>
  );
};

/**
 * Image and article share a top and bottom edge; their actions share the row under them. Every
 * cell switches to two columns at the same breakpoint, or a placed cell opens an implicit column.
 * Capped so on a wide screen the article stays a feed card's width.
 */
export function RecentTiles({
  columns = '2fr 1fr',
  image,
  imageActions,
  article,
  articleActions,
}: {
  columns?: string;
  image?: React.ReactNode;
  imageActions?: React.ReactNode;
  article?: React.ReactNode;
  articleActions?: React.ReactNode;
}) {
  return (
    <div
      className="grid max-w-[1080px] grid-cols-1 gap-x-4 gap-y-2 @sm:grid-cols-[var(--recent-columns)]"
      style={{ '--recent-columns': columns } as React.CSSProperties}
    >
      {image && <div className="min-w-0 @sm:col-start-1 @sm:row-start-1">{image}</div>}
      {imageActions && <div className="@sm:col-start-1 @sm:row-start-2">{imageActions}</div>}
      {article && <div className="min-w-0 @sm:col-start-2 @sm:row-start-1">{article}</div>}
      {articleActions && <div className="@sm:col-start-2 @sm:row-start-2">{articleActions}</div>}
    </div>
  );
}

function OwnerImageActions({ image }: { image: ImagesInfiniteModel }) {
  const { addToShowcase, disabled } = useAddToShowcaseAction({
    entityType: 'Image',
    entityId: image.id,
  });
  const background = useSetProfileBackground();

  return (
    <div className="flex flex-wrap gap-2">
      <Button
        variant="default"
        size="compact-sm"
        leftSection={<IconHeart size={14} />}
        onClick={addToShowcase}
        disabled={disabled}
      >
        Add to Showcase
      </Button>
      {background.available && (
        <Button
          variant="default"
          size="compact-sm"
          leftSection={<IconWallpaper size={14} />}
          onClick={() => background.setBackground(image.id)}
          loading={background.isPending}
        >
          Set as background
        </Button>
      )}
      {image.postId && (
        <Button
          component={NextLink}
          href={`/posts/${image.postId}`}
          variant="default"
          size="compact-sm"
          leftSection={<IconPhoto size={14} />}
        >
          View post
        </Button>
      )}
    </div>
  );
}
