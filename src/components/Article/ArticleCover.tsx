import { AspectRatio } from '@mantine/core';
import { EdgeMedia } from '~/components/EdgeMedia/EdgeMedia';
import { ImageGuard2 } from '~/components/ImageGuard/ImageGuard2';
import { MediaHash } from '~/components/ImageHash/ImageHash';
import { constants } from '~/server/common/constants';
import type { SharedArticle } from '~/server/services/article-share.service';

/** The cover over the body under the content guard, with no link to the image and no menu. */
export function ArticleCover({
  image,
  articleId,
  title,
}: {
  image: Pick<
    NonNullable<SharedArticle['coverImage']>,
    'id' | 'url' | 'name' | 'type' | 'nsfwLevel' | 'hash' | 'width' | 'height'
  >;
  articleId: number;
  title: string;
}) {
  return (
    <AspectRatio ratio={constants.article.coverImageWidth / constants.article.coverImageHeight}>
      <div className="relative size-full">
        <ImageGuard2 image={image} connectType="article" connectId={articleId}>
          {(safe) => (
            <div className="relative size-full">
              {/* An image that is not saved yet has no rating to show. */}
              {!!image.id && <ImageGuard2.BlurToggle className="absolute left-2 top-2 z-10" />}
              {!safe ? (
                <div className="relative h-full overflow-hidden rounded-lg object-cover">
                  <MediaHash {...image} />
                </div>
              ) : (
                <EdgeMedia
                  src={image.url}
                  className="h-full rounded-lg object-cover"
                  name={image.name}
                  alt={title}
                  type={image.type}
                  width={1320}
                  anim={safe}
                />
              )}
            </div>
          )}
        </ImageGuard2>
      </div>
    </AspectRatio>
  );
}
