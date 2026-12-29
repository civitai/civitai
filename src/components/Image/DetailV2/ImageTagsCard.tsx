import { IconTag } from '@tabler/icons-react';
import { useMemo } from 'react';
import { CollapsibleCard } from '~/components/Image/DetailV2/CollapsibleCard';
import { TAGS_CARD_KEY } from '~/components/Image/DetailV2/image-sidebar-storage';
import { useImageSidebarEvent } from '~/components/Image/DetailV2/ImageSidebarEvents';
import { sortVisibleTags } from '~/components/VotableTags/votableTag.utils';
import {
  ImageRatingBadge,
  showsImageRating,
  VotableTags,
} from '~/components/VotableTags/VotableTags';
import { VotableTagsLine } from '~/components/VotableTags/VotableTagsLine';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import type { MediaType } from '~/shared/utils/prisma/enums';
import { trpc } from '~/utils/trpc';

/**
 * The rating and tags. Folded, its header is the rating badge and a row of tag pills; open, the
 * tags with their votes and add controls.
 */
export function ImageTagsCard({
  imageId,
  nsfwLevel,
  mediaType,
}: {
  imageId: number;
  nsfwLevel?: number;
  mediaType?: MediaType;
}) {
  const currentUser = useCurrentUser();
  const features = useFeatureFlags();
  const sendSidebarEvent = useImageSidebarEvent();
  // The same read as the open card's `VotableTags`, so the page sends it once.
  const { data: tags } = trpc.tag.getVotableTags.useQuery({ id: imageId, type: 'image' });
  const visibleTags = useMemo(
    () => sortVisibleTags(tags ?? [], !!features.canViewNsfw),
    [tags, features.canViewNsfw]
  );
  const showsRating = showsImageRating(nsfwLevel, currentUser?.isModerator);

  return (
    <CollapsibleCard
      title="Tags"
      icon={<IconTag />}
      storageKey={TAGS_CARD_KEY}
      defaultOpen={false}
      onToggle={(open) => sendSidebarEvent('tags', open ? 'open' : 'close')}
      summary={
        (visibleTags.length > 0 || showsRating) && (
          <VotableTagsLine
            tags={visibleTags}
            ratingBadge={
              showsRating && (
                // Its click is the rating vote, not a fold.
                <span className="inline-flex" onClick={(event) => event.stopPropagation()}>
                  <ImageRatingBadge imageId={imageId} nsfwLevel={nsfwLevel} mediaType={mediaType} />
                </span>
              )
            }
            mediaType={mediaType}
          />
        )
      }
    >
      <VotableTags
        entityType="image"
        entityId={imageId}
        canAdd
        nsfwLevel={nsfwLevel}
        mediaType={mediaType}
      />
    </CollapsibleCard>
  );
}
