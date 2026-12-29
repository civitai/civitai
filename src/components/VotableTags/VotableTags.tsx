import type { GroupProps } from '@mantine/core';
import { Center, Group, Loader } from '@mantine/core';
import { useLocalStorage } from '@mantine/hooks';
import { IconChevronDown, IconChevronUp } from '@tabler/icons-react';
import { useEffect, useMemo } from 'react';
import { openSetBrowsingLevelModal } from '~/components/Dialog/triggers/set-browsing-level';
import { BrowsingLevelBadge } from '~/components/BrowsingLevel/BrowsingLevelBadge';
import { VotableTag } from '~/components/VotableTags/VotableTag';
import { VotableTagAdd } from '~/components/VotableTags/VotableTagAdd';
import { VotableTagMature } from '~/components/VotableTags/VotableTagMature';
import { sortVisibleTags, useVoteForTags } from '~/components/VotableTags/votableTag.utils';
import { useImageSidebarEvent } from '~/components/Image/DetailV2/ImageSidebarEvents';
import { SHOW_ALL_TAGS_KEY } from '~/components/Image/DetailV2/image-sidebar-storage';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import type { TagVotableEntityType, VotableTagModel } from '~/libs/tags';
import { trpc } from '~/utils/trpc';
import { NsfwLevel } from '~/server/common/enums';
import type { MediaType } from '~/shared/utils/prisma/enums';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { LegacyActionIcon } from '~/components/LegacyActionIcon/LegacyActionIcon';

export function VotableTags({
  entityId: id,
  entityType: type,
  limit = 6,
  tags: initialTags,
  canAdd = false,
  canAddModerated: _canAddModerated,
  collapsible = false,
  nsfwLevel,
  highlightContested,
  onTagsLoaded,
  mediaType,
  ...props
}: GalleryTagProps) {
  const currentUser = useCurrentUser();
  const features = useFeatureFlags();
  const { data: tags = [], isLoading } = trpc.tag.getVotableTags.useQuery(
    { id, type },
    { enabled: !initialTags, initialData: initialTags }
  );
  const canAddModerated = (canAdd || _canAddModerated) && !!currentUser?.isModerator;

  const handleVote = useVoteForTags({ entityType: type, entityId: id });
  const sendSidebarEvent = useImageSidebarEvent();

  const [showAll, setShowAll] = useLocalStorage({ key: SHOW_ALL_TAGS_KEY, defaultValue: false });
  const visibleTags = useMemo(
    () => sortVisibleTags(tags ?? [], !!features.canViewNsfw),
    [tags, features.canViewNsfw]
  );
  const displayedTags = useMemo(
    () => (!collapsible || showAll ? visibleTags : visibleTags.slice(0, limit)),
    [visibleTags, showAll, collapsible, limit]
  );

  useEffect(() => {
    if (onTagsLoaded && tags && !initialTags) {
      onTagsLoaded([
        {
          score: 9,
          upVotes: 0,
          downVotes: 0,
          automated: true,
          needsReview: false,
          concrete: true,
          lastUpvote: null,
          id: 111755,
          type: 'Moderation',
          nsfwLevel: 4,
          name: 'suggestive',
        },
      ]);
    }
  }, [onTagsLoaded, tags, initialTags]);

  if (!initialTags && isLoading)
    return (
      <Center p="xl">
        <Loader type="bars" />
      </Center>
    );
  if (!tags) return null;

  const showAddibles = !collapsible || showAll;
  return (
    <Group gap={4} {...props}>
      {type === 'image' && (
        <ImageRatingBadge imageId={id} nsfwLevel={nsfwLevel} mediaType={mediaType} />
      )}
      {canAdd && (
        <VotableTagAdd
          addTag={(tag) => {
            handleVote({ tags: [tag], vote: 1 });
          }}
        />
      )}
      {showAddibles && (
        <>
          {canAddModerated && (
            <VotableTagMature
              tags={tags}
              addTag={(tag) => {
                const vote = tags.find((x) => x.name === tag && x.id === 0) ? 0 : 1;
                handleVote({ tags: [tag], vote, tagType: 'Moderation' });
              }}
            />
          )}
        </>
      )}
      {displayedTags.map((tag) => (
        <VotableTag
          key={tag.name}
          entityId={id}
          entityType={type}
          tagId={tag.id}
          name={tag.name}
          initialVote={tag.vote}
          needsReview={tag.needsReview}
          concrete={tag.concrete}
          lastUpvote={tag.lastUpvote}
          type={tag.type}
          nsfwLevel={tag.nsfwLevel}
          score={tag.score}
          highlightContested={highlightContested}
          mediaType={mediaType}
          onChange={({ name, vote }) => {
            handleVote({ tags: [name], vote });
          }}
        />
      ))}
      {collapsible && tags.length > limit && (
        <LegacyActionIcon
          variant="transparent"
          size="sm"
          aria-label={showAll ? 'Show fewer tags' : 'Show all tags'}
          onClick={() => {
            setShowAll((prev) => !prev);
            sendSidebarEvent('tags', showAll ? 'close' : 'expandTags');
          }}
        >
          {showAll ? <IconChevronUp strokeWidth={3} /> : <IconChevronDown strokeWidth={3} />}
        </LegacyActionIcon>
      )}
    </Group>
  );
}

type GalleryTagProps = {
  entityId: number;
  entityType: TagVotableEntityType;
  limit?: number;
  tags?: VotableTagModel[];
  canAdd?: boolean;
  canAddModerated?: boolean;
  collapsible?: boolean;
  nsfwLevel?: number;
  highlightContested?: boolean;
  onTagsLoaded?: (tags: VotableTagModel[]) => void;
  mediaType?: MediaType;
} & Omit<GroupProps, 'id'>;

export const showsImageRating = (nsfwLevel: number | undefined, isModerator?: boolean) =>
  !!nsfwLevel || !!isModerator;

/** The image's rating; a signed-in viewer's click opens the rating vote. */
export function ImageRatingBadge({
  imageId,
  nsfwLevel,
  mediaType,
}: {
  imageId: number;
  nsfwLevel?: number;
  mediaType?: MediaType;
}) {
  const currentUser = useCurrentUser();
  if (!showsImageRating(nsfwLevel, currentUser?.isModerator)) return null;
  return (
    <BrowsingLevelBadge
      radius="xs"
      browsingLevel={nsfwLevel}
      className="cursor-pointer"
      onClick={() =>
        currentUser
          ? openSetBrowsingLevelModal({
              imageId,
              nsfwLevel: nsfwLevel ?? NsfwLevel.XXX,
              subject: mediaType === 'audio' ? 'song' : 'image',
            })
          : undefined
      }
    />
  );
}
