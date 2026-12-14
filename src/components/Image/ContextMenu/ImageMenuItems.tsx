import { Menu } from '~/components/MantineOverlays';
import { RemoveFromVersionShowcasesMenuItem } from '~/components/Model/VersionShowcase/RemoveFromVersionShowcasesMenuItem';
import { isFeedbackCaptureOwner } from '@civitai/shared/feedback-capture';
import {
  IconAlertTriangle,
  IconBan,
  IconBookmark,
  IconEye,
  IconFlag,
  IconPencil,
  IconRadar2,
  IconSparkles,
  IconTrash,
} from '@tabler/icons-react';
import Router from 'next/router';
import React from 'react';
import { AddArtFrameMenuItem } from '~/components/Decorations/AddArtFrameMenuItem';
import { AddEventDecorationMenuItem } from '~/components/Decorations/AddEventDecorationMenuItem';
import { openAddToCollectionModal } from '~/components/Dialog/triggers/add-to-collection';
import { openReportModal } from '~/components/Dialog/triggers/report';
import { BlockUserButton } from '~/components/HideUserButton/BlockUserButton';
import { HideImageButton } from '~/components/HideImageButton/HideImageButton';
import { HideUserButton } from '~/components/HideUserButton/HideUserButton';
import { useDeleteImage } from '~/components/Image/hooks/useDeleteImage';
import { useDeletePost } from '~/components/Post/hooks/useDeletePost';
import { useReportTosViolation } from '~/components/Image/hooks/useReportTosViolation';
import { useRescanImage } from '~/components/Image/hooks/useRescanImage';
import { useReportCsamImages } from '~/components/Image/image.utils';
import type { ImageProps } from '~/components/ImageViewer/ImageViewer';
import { LoginRedirect } from '~/components/LoginRedirect/LoginRedirect';
import { ToggleSearchableMenuItem } from '~/components/MenuItems/ToggleSearchableMenuItem';
import { AddToShowcaseMenuItem } from '~/components/Profile/AddToShowcaseMenuItem';
import { SetAsBackgroundMenuItem } from '~/components/Profile/SetAsBackground';
import { AddToFolderMenuItem } from '~/components/Profile/Folders/AddToFolderMenuItem';
import { PinToProfileMenuItem } from '~/components/Profile/PinToProfileMenuItem';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { ReportEntity } from '~/shared/utils/report-helpers';
import type { ImageIngestionStatus } from '~/shared/utils/prisma/enums';
import { CollectionType, CosmeticEntity } from '~/shared/utils/prisma/enums';
import { NextLink } from '~/components/NextLink/NextLink';
import { useToggleImageFlag } from '~/components/Image/hooks/useToggleImageFlag';
import { OwnerMinorMenuItems } from '~/components/Image/OwnerMinor/OwnerMinor';
import { useImageContextMenuContext } from '~/components/Image/ContextMenu/ImageContextMenuProvider';
import { useImageContext } from '~/components/Image/ImageProvider';
import { isMoreLikeThisVisible, moreLikeThisHref } from '~/components/Image/MoreLikeThisButton';
import {
  moderatorBulkImageManagerPath,
  moderatorImageLookupPath,
} from '~/shared/constants/moderator-app';
import { ModeratorLookupMenuItem } from '~/components/Moderation/ModeratorLookupMenuItem';
import { RemixGalleryMenuItems } from '~/components/RemixGallery/RemixGalleryMenuItems';
import { StartStorylineFromImageMenuItem } from '~/components/Storyline/StartStorylineFromImageMenuItem';

export type ImageContextMenuProps = {
  image: Omit<ImageProps, 'tags'> & { ingestion?: ImageIngestionStatus };
  context?: 'image' | 'post';
  additionalMenuItems?: React.ReactNode;
  /** Items at the top of the menu, before the general ones. */
  leadingMenuItems?: React.ReactNode;
  noDelete?: boolean;
  /** Images in the post a `context="post"` card stands for; shown in the delete confirmation. */
  postImageCount?: number;
  children?: React.ReactElement;
};

export function ImageMenuItems(props: ImageContextMenuProps & { disableDelete?: boolean }) {
  const {
    image,
    context = 'image',
    additionalMenuItems,
    leadingMenuItems,
    disableDelete,
    postImageCount,
  } = props;
  const { isOwner, isModerator } = useImageContext();
  const features = useFeatureFlags();
  const { id: imageId, postId, user, userId } = image;
  const _userId = user?.id ?? userId;
  // A feedback page capture's owner is a system account, never a person to report, hide or block.
  const isCapture = isFeedbackCaptureOwner(_userId);
  const isImage = context === 'image';

  const handleSaveClick = () => {
    if (context === 'post' && postId)
      openAddToCollectionModal({ props: { postId, type: CollectionType.Post } });
    if (isImage) openAddToCollectionModal({ props: { imageId, type: CollectionType.Image } });
  };

  const handleReportClick = () =>
    openReportModal({ entityType: ReportEntity.Image, entityId: imageId });

  const deleteImage = useDeleteImage();
  const deletePost = useDeletePost();
  const rescanImage = useRescanImage();
  const reportTos = useReportTosViolation();
  const reportCsamMutation = useReportCsamImages();
  const handleReportCsam = () => {
    if (!_userId) return;
    if (features.csamReports)
      window.open(
        isCapture
          ? `/moderator/csam/capture?imageId=${imageId}`
          : `/moderator/csam/${_userId}?imageId=${imageId}`,
        '_blank'
      );
    else reportCsamMutation.mutate({ imageIds: [imageId] });
  };
  const toggleImageFlag = useToggleImageFlag();

  const { additionalMenuItemsAfter, additionalMenuItemsBefore } = useImageContextMenuContext();

  return (
    <>
      {additionalMenuItemsBefore?.(image)}
      {leadingMenuItems}
      {/* GENERAL */}
      {isOwner && (
        <>
          <AddToShowcaseMenuItem entityType="Image" entityId={imageId} />
          <RemoveFromVersionShowcasesMenuItem imageId={imageId} />
          {isImage && (
            <>
              <PinToProfileMenuItem entityType="Image" entityId={imageId} />
              <AddToFolderMenuItem type="Image" id={imageId} />
              <SetAsBackgroundMenuItem imageId={imageId} />
              <AddArtFrameMenuItem
                entityType={CosmeticEntity.Image}
                entityId={imageId}
                image={image}
                currentCosmetic={image.cosmetic}
              />
              {/* A hat can't go on an image outside a post (an article cover, say), but one already
                  there can come off. `undefined` is a feed that didn't select postId, not "none". */}
              {(postId !== null || image.eventDecoration) && (
                <AddEventDecorationMenuItem
                  entityType={CosmeticEntity.Image}
                  entityId={imageId}
                  image={image}
                  currentCosmetic={image.eventDecoration}
                />
              )}
            </>
          )}
        </>
      )}
      {(context === 'post' || postId) && (
        <LoginRedirect reason="add-to-collection">
          <Menu.Item
            leftSection={<IconBookmark size={14} stroke={1.5} />}
            onClick={handleSaveClick}
          >
            Save {context} to collection
          </Menu.Item>
        </LoginRedirect>
      )}
      {postId && !Router.query.postId && (
        <Menu.Item
          component={NextLink}
          href={`/posts/${postId}`}
          leftSection={<IconEye size={14} stroke={1.5} />}
        >
          View Post
        </Menu.Item>
      )}
      {isImage && isMoreLikeThisVisible(features, image) && (
        <Menu.Item
          component={NextLink}
          href={moreLikeThisHref(features, imageId)}
          leftSection={<IconSparkles size={14} stroke={1.5} />}
        >
          More like this
        </Menu.Item>
      )}
      <RemixGalleryMenuItems
        imageId={imageId}
        isOwner={!!isOwner}
        published={!!image.publishedAt}
      />
      {isImage && image.type === 'image' && (
        <StartStorylineFromImageMenuItem
          image={{
            id: imageId,
            url: image.url,
            type: image.type,
            nsfwLevel: image.nsfwLevel,
            hash: image.hash,
            width: image.width,
            height: image.height,
            userId: _userId,
            username: user?.username ?? null,
          }}
        />
      )}
      {!isOwner && (
        <>
          <LoginRedirect reason="report-content">
            <Menu.Item
              leftSection={<IconFlag size={14} stroke={1.5} />}
              onClick={handleReportClick}
            >
              Report image
            </Menu.Item>
          </LoginRedirect>
          <Menu.Divider />
          <HideImageButton as="menu-item" imageId={imageId} />
          {_userId && !isCapture && <HideUserButton as="menu-item" userId={_userId} />}
          {_userId && !isCapture && <BlockUserButton userId={_userId} as="menu-item" />}
        </>
      )}
      {isModerator && (
        <>
          {!isOwner && <RemoveFromVersionShowcasesMenuItem imageId={imageId} asModerator />}
          <Menu.Item
            leftSection={<IconFlag size={14} stroke={1.5} />}
            onClick={() =>
              toggleImageFlag({
                id: image.id,
                flag: 'minor',
              })
            }
          >
            {image.minor ? 'Remove minor flag' : 'Flag as minor'}
          </Menu.Item>
          <Menu.Item
            leftSection={<IconFlag size={14} stroke={1.5} />}
            onClick={() =>
              toggleImageFlag({
                id: image.id,
                flag: 'poi',
              })
            }
          >
            {image.poi ? 'Remove POI flag' : 'Flag as POI'}
          </Menu.Item>
        </>
      )}
      {/* OWNER */}
      {(isOwner || isModerator) && (
        <>
          {postId && (
            <Menu.Item
              leftSection={<IconPencil size={14} stroke={1.5} />}
              onClick={() => Router.push(`/posts/${postId}/edit`)}
            >
              Edit Post
            </Menu.Item>
          )}

          {isOwner && isImage && <OwnerMinorMenuItems imageId={imageId} minor={!!image.minor} />}
          {!disableDelete && (
            <Menu.Item
              color="red"
              leftSection={<IconTrash size={14} stroke={1.5} />}
              onClick={() =>
                // A post card's image is only its cover: Delete there means the whole post.
                context === 'post' && postId
                  ? deletePost({ postId, imageCount: postImageCount })
                  : deleteImage({ imageId })
              }
            >
              Delete
            </Menu.Item>
          )}
        </>
      )}
      {additionalMenuItemsAfter?.(image)}
      {additionalMenuItems}
      {/* MODERATOR */}
      {isModerator && (
        <>
          <Menu.Label>Moderator</Menu.Label>
          <ModeratorLookupMenuItem path={moderatorImageLookupPath(imageId)}>
            Lookup Image
          </ModeratorLookupMenuItem>
          {/* The post, not just this image: a report about one image is usually about the drop it
              came in, and Bulk Image Manager is the only view of a post as a whole. */}
          {postId && (
            <ModeratorLookupMenuItem path={moderatorBulkImageManagerPath('post', postId)}>
              Lookup Post
            </ModeratorLookupMenuItem>
          )}
          <Menu.Item
            leftSection={<IconBan size={14} stroke={1.5} />}
            onClick={() => reportTos({ imageId })}
          >
            Remove as TOS Violation
          </Menu.Item>
          <Menu.Item
            leftSection={<IconRadar2 size={14} stroke={1.5} />}
            onClick={() => rescanImage({ imageId })}
          >
            Rescan Image
          </Menu.Item>
          <Menu.Item
            leftSection={<IconAlertTriangle size={14} stroke={1.5} />}
            onClick={handleReportCsam}
          >
            Report CSAM
          </Menu.Item>
          {postId && <ToggleSearchableMenuItem entityType="Post" entityId={postId} />}
        </>
      )}
    </>
  );
}
