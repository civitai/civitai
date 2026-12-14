import { PlacementSpaceToggle } from '~/components/Sticker/PlacementSpaceToggle';
import { AddEventDecorationMenuItem } from '~/components/Decorations/AddEventDecorationMenuItem';
import { Popover, PopoverButton, PopoverPanel } from '@headlessui/react';
import {
  Accordion,
  Alert,
  Badge,
  Box,
  Button,
  Card,
  Center,
  Divider,
  Group,
  Loader,
  LoadingOverlay,
  Stack,
  Text,
  ThemeIcon,
} from '@mantine/core';
import { Menu, Tooltip } from '~/components/MantineOverlays';
import {
  IconAlertTriangle,
  IconArrowBackUp,
  IconCopyPlus,
  IconChevronDown,
  IconChevronUp,
  IconArrowsExchange,
  IconDotsVertical,
  IconEye,
  IconEyeOff,
  IconHelp,
  IconPencil,
  IconPlus,
  IconTrash,
  IconUserPlus,
} from '@tabler/icons-react';
import { getQueryKey } from '@trpc/react-query';
import { remove, uniq } from 'lodash-es';
import React, {
  createContext,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import { AlertWithIcon } from '~/components/AlertWithIcon/AlertWithIcon';
import { openConfirm } from '~/components/Dialog/Common/ConfirmDialog';
import { openSetBrowsingLevelModal } from '~/components/Dialog/triggers/set-browsing-level';
import { dialogStore } from '~/components/Dialog/dialogStore';
import { EdgeMedia } from '~/components/EdgeMedia/EdgeMedia';
import { WithheldMedia } from '~/components/EdgeMedia/WithheldMedia';
import { SCAN_FAILED_COPY } from '~/components/Image/Infinite/OwnScanFailures';
import { RefreshImageResources } from '~/components/Image/RefreshImageResources/RefreshImageResources';
import { UnblockImage } from '~/components/Image/UnblockImage/UnblockImage';
import { ResourceSelectMultiple } from '~/components/ImageGeneration/GenerationForm/ResourceSelectMultiple';
import { useCurrentUserSettings } from '~/components/UserSettings/hooks';
import { BrowsingLevelBadge } from '~/components/BrowsingLevel/BrowsingLevelBadge';
import { InfoPopover } from '~/components/InfoPopover/InfoPopover';
import { LegacyActionIcon } from '~/components/LegacyActionIcon/LegacyActionIcon';
import { NextLink as Link } from '~/components/NextLink/NextLink';
import { ImageMetaModal } from '~/components/Post/EditV2/ImageMetaModal';
import { MoveImageToPostModal } from '~/components/Post/EditV2/MoveImageToPostModal';
import { usePostContestCollectionDetails } from '~/components/Post/post.utils';
import { usePostEditStore, usePostPreviewContext } from '~/components/Post/EditV2/PostEditProvider';
import { usePostResourceReviews } from '~/components/Post/EditV2/PostResourceReviews/usePostResourceReviews';
import { ResourceReviewEditButton } from '~/components/Post/EditV2/PostResourceReviews/ResourceReviewEditButton';
import { useReviewFocusStore } from '~/components/Post/EditV2/PostResourceReviews/reviewFocus';
import {
  ResourceReviewCommentHint,
  ResourceReviewThumbs,
} from '~/components/Post/EditV2/PostResourceReviews/ResourceReviewThumbs';
import { PostImageTechnique } from '~/components/Post/EditV2/Techniques/PostImageTechnique';
import { ImageTechniquesPopover } from '~/components/Post/EditV2/Techniques/PostImageTechniquesPopover';
import {
  CurrentThumbnail,
  PostImageThumbnailSelect,
} from '~/components/Post/EditV2/Thumbnail/PostImageThumbnailSelect';
import { PostImageTool } from '~/components/Post/EditV2/Tools/PostImageTool';
import { ImageToolsPopover } from '~/components/Post/EditV2/Tools/PostImageToolsPopover';
import { VotableTags } from '~/components/VotableTags/VotableTags';
import { StorylineCaptionSlot } from '~/components/Storyline/editor/StorylineCaptionSlot';
import { useCurrentUserRequired } from '~/hooks/useCurrentUser';
import { editorBlockNotice } from '~/shared/utils/image-blocked';
import {
  DEFAULT_EDGE_IMAGE_WIDTH,
  MAX_MANUAL_CHECKPOINTS_PER_IMAGE,
  MAX_MANUAL_RESOURCES_PER_IMAGE,
} from '~/server/common/constants';
import type { NsfwLevel } from '~/server/common/enums';
import { BlockedReason } from '~/server/common/enums';
import type { ImageMetaProps, UnmatchedResource } from '~/server/schema/image.schema';
import type { VideoMetadata } from '~/server/schema/media.schema';
import type { PostEditImageDetail, ResourceHelper } from '~/server/services/post.service';
import {
  getBaseModelGroup,
  getGenerationBaseModelAssociatedGroups,
  getGenerationBaseModelResourceOptions,
} from '~/shared/constants/basemodel.constants';
import { browsingLevelLabels } from '~/shared/constants/browsingLevel.constants';
import {
  CosmeticEntity,
  ImageIngestionStatus,
  MediaType,
  ModelType,
} from '~/shared/utils/prisma/enums';
import { useImageStore } from '~/store/image.store';
import { createSelectStore } from '~/store/select.store';
import type { MyRecentlyAddedModels } from '~/types/router';
import { sortAlphabeticallyBy, sortByModelTypes } from '~/utils/array-helpers';
import { hasImageLicenseViolation, isValidAIGeneration } from '~/utils/image-utils';
import {
  canAddManualResources,
  getManualResourceLimitError,
  getManualResourceUsage,
  manualResourceLimitMessages,
  pickAddableResources,
} from '~/utils/manual-image-resources';
import { showErrorNotification } from '~/utils/notifications';
import { getDisplayName, getModelUrl } from '~/utils/string-helpers';
import { ImageReactionCount } from '~/components/Post/EditV2/PostImageCards/ImageReactionCount';
import { queryClient, trpc } from '~/utils/trpc';
import {
  spaceRowInput,
  STICKER_PRICE_RANGE_INPUT,
} from '~/components/Sticker/PlacementSpaceToggle';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { getReleasedEventDecoration } from '~/shared/constants/event-decoration.constants';
import { isDefined } from '~/utils/type-guards';
import { RemixSourcesCard } from '~/components/RemixGallery/RemixSourcesCard';
import { CustomCard } from './CustomCard';
import { SongDetails } from './SongDetails';
import { songPromptOf } from '~/components/Music/song-prompt';
import { SongMedia } from './SongMedia';
import { SongGenreSelect, SongTags } from './SongGenreTags';
import { SongRemixSwitch } from './SongRemixSwitch';
import { useDeletePostImage } from './useDeletePostImage';

// #region [types]
type SimpleMetaPropsKey = keyof typeof simpleMetaProps;
const simpleMetaProps = {
  cfgScale: 'Guidance',
  steps: 'Steps',
  sampler: 'Sampler',
  seed: 'Seed',
  clipSkip: 'Clip skip',
} as const;
type AllowedResource = { type: ModelType; baseModels: string[] };
// #endregion

// #region [AddedImage context]
type State = {
  image: PostEditImageDetail;
  isBlocked: boolean;
  isScanned: boolean;
  isPending: boolean;
  isScanFailed: boolean;
  isScanNotFound: boolean;
  canAdd: boolean;
  otherImages: PostEditImageDetail[];
  allowedResources: AllowedResource[];
  isPendingManualAssignment: boolean;
  needsReview: string | null;
  isMinor: boolean;
  onDelete: () => void;
  /** Absent when the image cannot be moved out of this post. */
  onMove?: () => void;
  onEditMetaClick: () => void;
  isDeleting: boolean;
  isUpdating: boolean;
  isAddingResource: boolean;
  toggleHidePrompt: () => void;
  addResource: (modelVersionId: number) => void;
  nsfwLicenseViolation: ReturnType<typeof hasImageLicenseViolation>;
};
const AddedImageContext = createContext<State | null>(null);
const useAddedImageContext = () => {
  const context = useContext(AddedImageContext);
  if (!context) throw new Error('missing AddedImageContext ');
  return context;
};
// #endregion

const COLLAPSED_RESOURCE_COUNT = 3;

export const getAllowedResources = (resources: ResourceHelper[], advancedMode: boolean) => {
  // Advanced Mode allows unrestricted mixing of base models; an empty list leaves the picker
  // unfiltered, as it is before the image has any resource.
  if (advancedMode) return [];
  const resourcesSorted = sortByModelTypes(resources);
  for (const resource of resourcesSorted) {
    if (resource.modelType === ModelType.Checkpoint) {
      const baseModel = !!resource.modelVersionBaseModel
        ? getBaseModelGroup(resource.modelVersionBaseModel)
        : null;
      if (isDefined(baseModel)) {
        const options =
          (getGenerationBaseModelResourceOptions(baseModel) as AllowedResource[]) ?? [];
        return options.filter((t) => t.type !== ModelType.Checkpoint);
      }
    } else {
      if (isDefined(resource.modelType) && isDefined(resource.modelVersionBaseModel)) {
        const baseTypes = getGenerationBaseModelAssociatedGroups(
          resource.modelVersionBaseModel,
          resource.modelType
        );
        const allTypes = baseTypes.flatMap(
          (b) => (getGenerationBaseModelResourceOptions(b) as AllowedResource[]) ?? []
        );
        return Object.values(
          allTypes.reduce<Record<string, AllowedResource>>((acc, { type, baseModels }) => {
            if (!acc[type]) {
              acc[type] = { type, baseModels: [] };
            }
            acc[type].baseModels = Array.from(new Set([...acc[type].baseModels, ...baseModels]));
            return acc;
          }, {})
        );
      }
    }
  }
  return [];
};

/** Moves models just added by hand to the top of the resource picker's "recently added" list. */
export function rememberManuallyAddedModels(resources: Pick<ResourceHelper, 'modelId'>[]) {
  const queryKey = getQueryKey(trpc.model.getRecentlyManuallyAdded);
  queryClient.setQueriesData<MyRecentlyAddedModels>({ queryKey, exact: false }, (old) => {
    if (!old) return;
    return uniq([...resources.map((r) => r.modelId).filter(isDefined), ...old]);
  });
}

// #region [AddedImage Provider]
export function AddedImage({ image }: { image: PostEditImageDetail }) {
  // #region [state]
  const { showPreview } = usePostPreviewContext();
  const storedImage = useImageStore(image);

  const [images, updateImage, postId, postPublishedAt, collectionId] = usePostEditStore((state) => [
    state.images,
    state.updateImage,
    state.post?.id,
    state.post?.publishedAt,
    state.collectionId,
  ]);

  const { id, meta, blockedFor, ingestion, nsfwLevel, hideMeta, type, needsReview } = storedImage;
  const minor = image.minor ?? false;
  const otherImages = images
    .map((img) => (img.type === 'added' ? img.data : null))
    .filter(isDefined)
    .filter((data) => data.id !== id && canAddManualResources(data));

  const { generation } = useCurrentUserSettings();
  const viewerIsModerator = !!useCurrentUserRequired().isModerator;
  const advancedMode = generation?.advancedMode ?? false;

  const allowedResources = useMemo(() => {
    return getAllowedResources(image.resourceHelper, advancedMode);
  }, [image.resourceHelper, advancedMode]);

  const nsfwLicenseViolation = useMemo(() => {
    return hasImageLicenseViolation(storedImage);
  }, [storedImage.nsfwLevel, storedImage.resourceHelper]);

  const isPending = ingestion === ImageIngestionStatus.Pending;
  const isScanned = ingestion === ImageIngestionStatus.Scanned;
  const isPendingManualAssignment = ingestion === ImageIngestionStatus.PendingManualAssignment;
  const isScanFailed = ingestion === ImageIngestionStatus.Error;
  const isScanNotFound = ingestion === ImageIngestionStatus.NotFound;
  const { isBlocked } = editorBlockNotice({ ingestion, blockedFor }, viewerIsModerator);
  const isMinor = minor && !needsReview;
  const canAdd = canAddManualResources({ type, meta });
  // #endregion

  // #region [delete image]
  const {
    onDelete: handleDelete,
    removeFromEditor,
    isDeleting,
  } = useDeletePostImage(image.id, image.type, isBlocked);
  // #endregion

  // #region [move image]
  const isOwner = usePostEditStore((state) => state.post?.user.id) === useCurrentUserRequired().id;
  const { collection: contestCollection } = usePostContestCollectionDetails(
    { id: postId ?? 0 },
    { enabled: !!postId && !!collectionId }
  );
  const canMove =
    isOwner &&
    !!postId &&
    id > 0 &&
    isScanned &&
    !needsReview &&
    !contestCollection &&
    !!postPublishedAt &&
    new Date(postPublishedAt) <= new Date();
  const handleMove = () => {
    if (!postId) return;
    dialogStore.trigger({
      component: MoveImageToPostModal,
      props: { fromPostId: postId, imageId: id, onMoved: () => removeFromEditor(id) },
    });
  };
  // #endregion

  // #region [image meta]
  const handleEditMetaClick = () => {
    dialogStore.trigger({
      component: ImageMetaModal,
      props: {
        id,
        meta: meta ?? undefined,
        nsfwLevel,
        blockedFor: blockedFor ?? undefined,
        updateImage,
      },
    });
  };

  const updateImageMutation = trpc.post.updateImage.useMutation({
    onSuccess: (_, { id, hideMeta }) => {
      updateImage(id, (image) => {
        image.hideMeta = hideMeta ?? false;
      });
    },
  });
  const toggleHidePrompt = () => {
    updateImageMutation.mutate({ id, hideMeta: !hideMeta });
  };

  const addResourceMutation = trpc.post.addResourceToImage.useMutation({
    onSuccess: (resp) => {
      if (resp) {
        updateImage(id, (image) => {
          image.resourceHelper = image.resourceHelper.concat(resp);
        });
        rememberManuallyAddedModels(resp);
      }
    },
    onError(error) {
      showErrorNotification({
        title: 'Unable to add resource',
        error: new Error(error.message),
      });
    },
  });
  const addResource = (modelVersionId: number) => {
    if (!canAdd) return;
    addResourceMutation.mutate({ id: [id], modelVersionId });
  };
  // #endregion

  return (
    <AddedImageContext.Provider
      value={{
        image: { ...image, nsfwLevel },
        isBlocked,
        isPending,
        isScanned,
        isScanFailed,
        isScanNotFound,
        canAdd,
        otherImages,
        allowedResources,
        needsReview: needsReview ?? null,
        isMinor,
        onDelete: handleDelete,
        onMove: canMove ? handleMove : undefined,
        onEditMetaClick: handleEditMetaClick,
        isDeleting,
        isUpdating: updateImageMutation.isPending,
        isAddingResource: addResourceMutation.isPending,
        toggleHidePrompt,
        addResource,
        isPendingManualAssignment,
        nsfwLicenseViolation,
      }}
    >
      <div className="overflow-hidden rounded-lg border border-gray-1 bg-gray-0 dark:border-dark-6 dark:bg-dark-8">
        {showPreview ? <Preview /> : <EditDetail />}
      </div>
    </AddedImageContext.Provider>
  );
}

// #endregion

const store = createSelectStore();

function Preview() {
  const { image } = useAddedImageContext();
  const { isBlocked } = useAddedImageContext();
  const opened = store.useIsSelected(image.id);
  const value = opened ? 'edit-detail' : null;

  return (
    <div className="flex flex-col">
      <PostImage />
      <div className="p-3 empty:hidden">
        <StorylineCaption />
      </div>
      {isBlocked && <TosViolationBanner />}
      <Accordion
        value={value}
        onChange={(value) => store.toggle(image.id, !!value)}
        variant="separated"
        classNames={{ content: 'p-0' }}
      >
        <Accordion.Item value="edit-detail" className="border-none">
          <Accordion.Control>Edit details</Accordion.Control>
          <Accordion.Panel>
            <EditDetail />
          </Accordion.Panel>
        </Accordion.Item>
      </Accordion>
    </div>
  );
}

const ResourceHeader = () => {
  const { image, allowedResources, addResource, isAddingResource, canAdd } = useAddedImageContext();

  const manualUsage = getManualResourceUsage(image.resourceHelper);
  const cantAdd = manualUsage.total >= MAX_MANUAL_RESOURCES_PER_IMAGE;

  const [updateImage] = usePostEditStore((state) => [state.updateImage]);

  return (
    <div className="group flex items-center justify-between">
      <div className="flex items-center gap-2">
        <h3 className=" text-lg font-semibold leading-none text-dark-7 dark:text-gray-0 ">
          Resources
        </h3>
        <InfoPopover
          type="hover"
          hideClick={true}
          variant="transparent"
          size="sm"
          position="top"
          iconProps={{ size: 20 }}
        >
          Models, LoRAs, embeddings or other Stable Diffusion or Flux specific resources used to
          create this image.
        </InfoPopover>
        {canAdd && (
          <Tooltip
            label={`Manually added: ${manualUsage.checkpoints}/${MAX_MANUAL_CHECKPOINTS_PER_IMAGE} checkpoints`}
          >
            <Badge color={cantAdd ? 'red' : 'gray'} variant="light">
              {manualUsage.total}/{MAX_MANUAL_RESOURCES_PER_IMAGE}
            </Badge>
          </Tooltip>
        )}
      </div>
      <div className="flex items-center gap-2">
        {canAdd ? (
          <>
            <Box className="hidden group-hover:block">
              <InfoPopover
                type="hover"
                hideClick={true}
                variant="transparent"
                size="sm"
                position="top"
                iconProps={{ size: 20 }}
                customIcon={IconHelp}
              >
                <Stack>
                  <Text>Manually add a resource.</Text>
                  <Text size="sm">
                    Up to {MAX_MANUAL_RESOURCES_PER_IMAGE} manually added resources per image, of
                    which at most {MAX_MANUAL_CHECKPOINTS_PER_IMAGE} can be checkpoints.
                  </Text>
                  <Text size="sm">
                    If you can&apos;t find the one you&apos;re looking for, it&apos;s either not
                    uploaded here, or is being filtered out to match your already selected
                    resources.
                  </Text>
                </Stack>
              </InfoPopover>
            </Box>
            <Tooltip label={manualResourceLimitMessages.total} disabled={!cantAdd}>
              <ResourceSelectMultiple
                buttonLabel="RESOURCE"
                modalTitle="Select resource(s)"
                selectSource="addResource"
                options={{
                  resources: allowedResources,
                  excludeIds: image.resourceHelper.map((r) => r.modelVersionId).filter(isDefined),
                }}
                buttonProps={{
                  size: 'compact-sm',
                  className: 'text-sm',
                  loading: isAddingResource,
                  disabled: cantAdd,
                }}
                onChange={(vals) => {
                  if (!vals?.length || cantAdd) return;
                  const { accepted, error } = pickAddableResources(
                    image.resourceHelper,
                    vals.map((val) => ({ modelVersionId: val.id, modelType: val.model.type }))
                  );
                  if (error)
                    showErrorNotification({
                      title: 'Unable to add resource',
                      error: new Error(error),
                    });
                  accepted.forEach((resource) => addResource(resource.modelVersionId));
                }}
              />
            </Tooltip>
          </>
        ) : (
          <Badge color="cyan">Made on-site</Badge>
        )}
        <RefreshImageResources
          imageId={image.id}
          onSuccess={(imageResources) => {
            updateImage(image.id, (img) => {
              img.resourceHelper = imageResources;
            });
          }}
        />
      </div>
    </div>
  );
};

const ResourceRow = ({ resource, i }: { resource: ResourceHelper; i: number }) => {
  const { image, canAdd, otherImages } = useAddedImageContext();
  const [updateImage] = usePostEditStore((state) => [state.updateImage]);
  const postId = usePostEditStore((state) => state.post?.id);
  const ownerId = usePostEditStore((state) => state.post?.user.id);

  const { modelId, modelName, modelType, modelVersionId, modelVersionName, detected } = resource;

  const otherAvailableIDs = useMemo(() => {
    return otherImages
      .map((oi) => {
        if (oi.resourceHelper.some((rh) => rh.modelVersionId === modelVersionId)) return null;
        if (getManualResourceLimitError(oi.resourceHelper, [{ modelVersionId, modelType }]))
          return null;

        // Allow copy to eligible images
        return oi.id;
      })
      .filter(isDefined);
  }, [modelVersionId, modelType, otherImages]);

  const copyResourceMutation = trpc.post.addResourceToImage.useMutation({
    onSuccess: (resp) => {
      if (resp) {
        for (const r of resp) {
          updateImage(r.imageId, (img) => {
            img.resourceHelper.push(r);
          });
        }
      }
    },
    onError(error) {
      showErrorNotification({
        title: 'Unable to add resources',
        error: new Error(error.message),
      });
    },
  });

  const removeResourceMutation = trpc.post.removeResourceFromImage.useMutation({
    onSuccess: (resp) => {
      if (resp) {
        updateImage(image.id, (img) => {
          remove(img.resourceHelper, (r) => r.modelVersionId === resp.modelVersionId);
        });
      }
    },
    onError(error) {
      showErrorNotification({
        title: 'Unable to remove resource',
        error: new Error(error.message),
      });
    },
  });

  const handleRemoveResource = () => {
    if (!canAdd || !modelVersionId) return;
    openConfirm({
      title: 'Remove Resource',
      message: detected
        ? 'This resource was detected from the image metadata. Remove it if it is not what you used.'
        : 'Are you sure you want to remove this resource from this image?',
      labels: { confirm: 'Yes, remove it', cancel: 'Cancel' },
      confirmProps: { color: 'red' },
      onConfirm: () => {
        if (!canAdd) return;
        removeResourceMutation.mutate({ id: image.id, modelVersionId });
      },
    });
  };

  const handleCopyResource = () => {
    if (!otherAvailableIDs.length || !modelVersionId) return;
    openConfirm({
      title: 'Copy to All',
      message: `Add this resource to all other valid images (${otherAvailableIDs.length})?`,
      labels: { confirm: 'Yep!', cancel: 'Cancel' },
      confirmProps: { color: 'green' },
      onConfirm: () => {
        if (!otherAvailableIDs.length) return;
        copyResourceMutation.mutate({ id: otherAvailableIDs, modelVersionId });
      },
    });
  };

  return !!modelId && !!modelVersionId ? (
    <Group gap="xs" wrap="nowrap" mt={i === 0 ? 4 : undefined}>
      {!detected && (
        <Tooltip label="Manually-added" withArrow>
          <ThemeIcon color="cyan" variant="light" radius="xl" size="sm">
            <IconUserPlus size={14} />
          </ThemeIcon>
        </Tooltip>
      )}
      <Link
        href={getModelUrl({ modelId, modelName, modelVersionId })}
        target="_blank"
        className="grow"
      >
        <Box className="flex items-center justify-between gap-3 hover:bg-gray-2 hover:dark:bg-dark-5">
          <Stack gap={0}>
            <Text lineClamp={1}>{modelName}</Text>
            <Text span c="dimmed" size="sm" lineClamp={1}>
              {modelVersionName}
              {postId && ownerId && (
                <ResourceReviewCommentHint
                  postId={postId}
                  ownerId={ownerId}
                  modelVersionId={modelVersionId}
                />
              )}
            </Text>
          </Stack>
          <Badge color="gray" size="md" variant="filled" visibleFrom="sm">
            {getDisplayName(modelType ?? 'unknown')}
          </Badge>
        </Box>
      </Link>

      {postId && ownerId && (
        <ResourceReviewThumbs
          postId={postId}
          ownerId={ownerId}
          modelVersionId={modelVersionId}
          modelName={modelName}
        />
      )}
      {postId && ownerId && (
        <ResourceReviewEditButton
          postId={postId}
          ownerId={ownerId}
          modelVersionId={modelVersionId}
          modelName={modelName}
        />
      )}

      {!otherAvailableIDs.length ? (
        <></>
      ) : (
        <Tooltip label="Copy to All">
          <LegacyActionIcon
            color="violet"
            size="sm"
            onClick={handleCopyResource}
            loading={copyResourceMutation.isPending}
          >
            <IconCopyPlus size={16} />
          </LegacyActionIcon>
        </Tooltip>
      )}
      {!canAdd ? (
        <></>
      ) : (
        <Tooltip label={detected ? 'Not what you used? Remove it' : 'Delete'}>
          <LegacyActionIcon
            color="red"
            size="sm"
            onClick={handleRemoveResource}
            loading={removeResourceMutation.isPending}
          >
            <IconTrash size={16} />
          </LegacyActionIcon>
        </Tooltip>
      )}
    </Group>
  ) : (
    <div className="flex items-center justify-between gap-3">
      <Text>
        {modelName} -{' '}
        <Text span c="dimmed" size="sm">
          {modelVersionName}
        </Text>
      </Text>
      <Group gap={4}>
        <Badge color="gray" size="md" variant="filled">
          {getDisplayName(modelType ?? 'unknown')}
        </Badge>
      </Group>
    </div>
  );
};

function EditDetail() {
  const [showMoreResources, setShowMoreResources] = useState(false);
  const { showPreview } = usePostPreviewContext();
  const {
    image,
    isBlocked,
    isPending,
    isScanned,
    isScanFailed,
    isScanNotFound,
    onEditMetaClick,
    isDeleting,
    isUpdating,
    toggleHidePrompt,
    isPendingManualAssignment,
    needsReview,
    isMinor,
  } = useAddedImageContext();
  const postId = usePostEditStore((state) => state.post?.id);
  // A published post has no publish left to hang a promise on, so the remix card
  // submits on the spot instead of collecting ticks.
  const postPublished = usePostEditStore((state) => !!state.post?.publishedAt);
  const updateImage = usePostEditStore((state) => state.updateImage);

  const { meta, hideMeta, resourceHelper: resources, blockedFor } = image;
  const isAudio = image.type === MediaType.audio;
  const songPrompt = isAudio ? songPromptOf(meta) : undefined;
  const promptText = songPrompt ? songPrompt.text : meta?.prompt;
  const hidePromptDescriptionId = useId();

  // Unrated resources stay expanded so they can be rated in place; only rated ones collapse.
  const ownerId = usePostEditStore((state) => state.post?.user.id);
  const { byModelVersionId } = usePostResourceReviews({
    postId: postId ?? 0,
    ownerId: ownerId ?? 0,
  });
  const isUnrated = (r: ResourceHelper) => {
    const review = r.modelVersionId ? byModelVersionId.get(r.modelVersionId) : undefined;
    return !!review && review.reviewRecommended == null;
  };
  const namedResources = sortByModelTypes(resources).filter((x) => !!x.modelName);
  // A row stays open once it has been seen unrated, so rating it in place doesn't make it vanish.
  const openVersionIds = useRef(new Set<number>());
  for (const r of namedResources)
    if (r.modelVersionId && isUnrated(r)) openVersionIds.current.add(r.modelVersionId);
  const isKeptOpen = (r: ResourceHelper) =>
    !!r.modelVersionId && openVersionIds.current.has(r.modelVersionId);

  // The review stepper may target a rated resource hidden behind "Show All"; unrated ones are never hidden.
  const reviewFocus = useReviewFocusStore((state) => state.target);
  useEffect(() => {
    if (reviewFocus?.imageId !== image.id) return;
    const visible = sortByModelTypes(image.resourceHelper).filter((x) => !!x.modelName);
    const targetIndex = visible.findIndex((x) => x.modelVersionId === reviewFocus.modelVersionId);
    if (targetIndex >= COLLAPSED_RESOURCE_COUNT && !isKeptOpen(visible[targetIndex]))
      setShowMoreResources(true);
    useReviewFocusStore.setState({ target: null });
  }, [reviewFocus]); // eslint-disable-line react-hooks/exhaustive-deps

  // A song's seed is in its source line; the other generation settings are image-only.
  const simpleMeta = isAudio ? [] : Object.entries(simpleMetaProps).filter(([key]) => meta?.[key]);
  const hasSimpleMeta = !!simpleMeta.length;
  const unmatchedResources = useMemo(() => {
    const derived = meta?.unmatchedResources as UnmatchedResource[] | undefined;
    if (derived) return derived;
    // Images ingested before the server derived this list carry a per-resource flag instead
    const metaResources = (meta?.resources ?? []) as {
      type?: string;
      name?: string;
      hash?: string;
      unmatched?: boolean;
    }[];
    return metaResources
      .filter((r) => r.unmatched && r.name)
      .map((r) => ({
        type: r.type,
        name: r.name!.replace(/.*[/\\]/, '').replace(/\.[^/.]+$/, ''),
        hash: r.hash ?? '',
      }));
  }, [meta?.unmatchedResources, meta?.resources]);
  const hasLegacyUnmatched = useMemo(() => {
    if (meta?.unmatchedResources) return false;
    if (unmatchedResources.length > 0) return false; // new-style flags take precedence
    const metaResources = (meta?.resources ?? []) as { hash?: string; unmatched?: boolean }[];
    const resourcesWithHashes = metaResources.filter((r) => !!r.hash);
    // If no resources have the unmatched flag at all (legacy image), fall back to count comparison
    const hasAnyFlags = metaResources.some((r) => r.unmatched !== undefined);
    if (hasAnyFlags) return false;
    const detectedCount = resources.filter((r) => r.detected).length;
    return resourcesWithHashes.length > detectedCount;
  }, [meta?.unmatchedResources, meta?.resources, resources, unmatchedResources.length]);
  const cannotVerifyAi =
    !isValidAIGeneration({
      id: image.id,
      nsfwLevel: image.nsfwLevel,
      resources: image.resourceHelper,
      tools: image.tools,
      meta: image.meta as ImageMetaProps,
      tags: image.tags,
    }) || blockedFor === BlockedReason.AiNotVerified;

  return (
    <div className="relative @container">
      <div className={`flex flex-col gap-3 p-3  ${!showPreview ? '@sm:gap-4 @sm:p-6' : ''}`}>
        <LoadingOverlay visible={isDeleting} />
        {needsReview && (
          <AlertWithIcon
            icon={<IconAlertTriangle size={20} />}
            color="yellow"
            iconColor="yellow"
            title={needsReview === 'appeal' ? 'Under appeal' : 'Flagged for review'}
            size="sm"
          >
            {needsReview === 'appeal'
              ? `Your appeal has been submitted, but the image will remain hidden until it's reviewed by our moderators.`
              : `This image won't be visible to other users until it's reviewed by our moderators.`}
          </AlertWithIcon>
        )}
        {isMinor && (
          <AlertWithIcon
            icon={<IconAlertTriangle size={20} />}
            color="yellow"
            iconColor="yellow"
            title="Flagged as minor"
            size="sm"
          >
            This image has been flagged as containing a minor and has restricted visibility.
          </AlertWithIcon>
        )}
        <div
          className={`flex flex-row-reverse flex-wrap gap-3 ${
            !showPreview ? '@sm:flex-nowrap @sm:gap-6' : ''
          }`}
        >
          {/*
      // #region [image]
      */}
          {(!showPreview || hasSimpleMeta) && (
            <div className={`flex w-full flex-col gap-3 ${!showPreview ? '@sm:w-4/12' : ''}`}>
              {!showPreview && <PostImage />}
              {!showPreview && isAudio && (
                <>
                  <SongGenreSelect image={image} />
                  <SongRemixSwitch image={image} />
                </>
              )}
              {!showPreview && <StorylineCaption />}
              {/* Directly under the image. The wrapper is `flex-row-reverse`, so
                  this narrow column is the one on the RIGHT. Renders nothing
                  without remix provenance, which is the ordinary case. */}
              <RemixSourcesCard imageId={image.id} published={postPublished} />
              {hasSimpleMeta && (
                <>
                  <div className="flex flex-col *:border-gray-4 not-last:*:border-b dark:*:border-dark-4">
                    {simpleMeta.map(([key, label]) => (
                      <div key={key} className="flex justify-between py-0.5">
                        <Text>{label}</Text>
                        <Text>{meta?.[key as SimpleMetaPropsKey]}</Text>
                      </div>
                    ))}
                  </div>
                  {/* A url-null row is under a moderation block: its meta is not editable. */}
                  {!isBlocked && image.url !== null && !('engine' in (image.meta ?? {})) && (
                    <div>
                      <Button
                        variant="light"
                        color="blue"
                        size="compact-sm"
                        classNames={{ label: 'flex gap-1' }}
                        onClick={onEditMetaClick}
                        className="text-sm"
                      >
                        <IconPencil size={16} />
                        <span>EDIT</span>
                      </Button>
                    </div>
                  )}
                </>
              )}
            </div>
          )}
          {/* #endregion */}

          <div
            className={`flex w-full flex-1 flex-col gap-3 ${
              !showPreview ? '@sm:w-4/6 @sm:gap-4' : ''
            }`}
          >
            {/*
          // #region [TOS Violation]
          */}
            {isBlocked && !showPreview && <TosViolationBanner />}
            {!isAudio && cannotVerifyAi && (
              <Alert
                color="red"
                className={`p-3 @container ${showPreview ? 'rounded-none' : 'rounded-lg'}`}
                classNames={{ message: 'flex flex-col items-center justify-center' }}
              >
                <Text c="red" className="font-bold">
                  Unable to Verify AI Generation
                </Text>
                <Text size="sm">
                  We couldn&rsquo;t confirm that this image was generated by AI. To resolve this,
                  you can manually add the prompt used to create the image.
                </Text>
              </Alert>
            )}
            {!isAudio && <NsfwLicenseViolationAlert />}
            {/* #endregion */}

            {isAudio && <SongDetails image={image} />}

            {/*
          // #region [prompt]
          */}

            <CustomCard className="flex flex-col gap-3">
              <div className="flex items-center justify-between">
                <h3 className=" text-lg font-semibold leading-none text-dark-7 dark:text-gray-0">
                  Prompt
                </h3>
                {!isBlocked && image.url !== null && (
                  <div className="flex gap-1">
                    <Button
                      variant="light"
                      color="blue"
                      size="compact-sm"
                      onClick={onEditMetaClick}
                      className="text-sm"
                    >
                      EDIT
                    </Button>
                    {(meta?.prompt || isAudio) && (
                      <Button
                        variant={hideMeta ? 'filled' : 'light'}
                        color="blue"
                        size="compact-sm"
                        classNames={{ label: 'flex gap-1 text-sm' }}
                        onClick={toggleHidePrompt}
                        loading={isUpdating}
                        aria-describedby={isAudio ? hidePromptDescriptionId : undefined}
                      >
                        {hideMeta ? <IconEye size={16} /> : <IconEyeOff size={16} />}
                        <span>{hideMeta ? 'SHOW' : 'HIDE'} PROMPT</span>
                      </Button>
                    )}
                  </div>
                )}
              </div>
              {isAudio && (
                <Text id={hidePromptDescriptionId} size="xs" c="dimmed">
                  Hides the style prompt, lyrics prompt and seed, and removes Remix this recipe.
                  Lyrics stay visible.
                </Text>
              )}
              {songPrompt?.text && songPrompt.label === 'Style' && (
                <Text size="xs" fw={600} c="dimmed" className={hideMeta ? 'opacity-20' : undefined}>
                  Style
                </Text>
              )}
              {promptText && (
                <Text className={`line-clamp-3 leading-5 ${hideMeta ? 'opacity-20' : ''}`}>
                  {promptText}
                </Text>
              )}
              {meta?.negativePrompt && (
                <>
                  <Divider />
                  <h3
                    className={`leading-none text-dark-7 dark:text-gray-0 ${
                      hideMeta ? 'opacity-20' : ''
                    }`}
                  >
                    Negative Prompt
                  </h3>
                  <Text className={`line-clamp-3 leading-5 ${hideMeta ? 'opacity-20' : ''}`}>
                    {meta.negativePrompt}
                  </Text>
                </>
              )}
            </CustomCard>

            {/* #endregion */}

            {/* The preview layout has no cover column; genre and switch keep their own card there. */}
            {isAudio && showPreview && (
              <CustomCard className="flex flex-col gap-3">
                <SongGenreSelect image={image} />
                <SongRemixSwitch image={image} />
              </CustomCard>
            )}

            {/*
          // #region [resources]
          */}
            {(!!resources?.length || unmatchedResources.length > 0 || hasLegacyUnmatched) && (
              <CustomCard className="flex flex-col gap-2">
                <ResourceHeader />
                {namedResources.map((resource, i) =>
                  showMoreResources || i < COLLAPSED_RESOURCE_COUNT || isKeptOpen(resource) ? (
                    <ResourceRow key={`${image.id}-${i}`} resource={resource} i={i} />
                  ) : null
                )}
                {(showMoreResources ||
                  namedResources.some(
                    (r, i) => i >= COLLAPSED_RESOURCE_COUNT && !isKeptOpen(r)
                  )) && (
                  <div>
                    <Button
                      variant="light"
                      color="blue"
                      size="compact-sm"
                      classNames={{ label: 'flex gap-1' }}
                      onClick={() => setShowMoreResources((o) => !o)}
                    >
                      {!showMoreResources ? (
                        <>
                          <IconChevronDown size={16} />
                          <span>Show All ({resources.length})</span>
                        </>
                      ) : (
                        <>
                          <IconChevronUp size={16} />
                          <span>Show Less</span>
                        </>
                      )}
                    </Button>
                  </div>
                )}
                {unmatchedResources.length > 0 && (
                  <Alert color="yellow" radius={0} className="-mx-3 -mb-3">
                    <Text size="sm">
                      The following resources could not be matched to models on Civitai:
                    </Text>
                    {unmatchedResources.map((r, i) => (
                      <Group key={i} gap="xs" wrap="nowrap" mt={4}>
                        <Text size="sm" lineClamp={1}>
                          {r.name}
                        </Text>
                        {/* Absent for resources detected only via meta.hashes */}
                        {!!r.type && (
                          <Badge color="gray" size="sm" variant="filled">
                            {getDisplayName(r.type)}
                          </Badge>
                        )}
                      </Group>
                    ))}
                  </Alert>
                )}
                {hasLegacyUnmatched && (
                  <Alert color="yellow" radius="sm" className="-mx-3 -mb-3">
                    <Text size="sm">
                      Some resources detected in this image could not be matched to models on
                      Civitai. You can add them manually using the + Resource button.
                    </Text>
                  </Alert>
                )}
              </CustomCard>
            )}

            {!resources?.length && !unmatchedResources.length && !hasLegacyUnmatched && (
              <CustomCard className="flex flex-col gap-2">
                <ResourceHeader />
                <Center>
                  <Text>
                    We weren&apos;t able to detect any resources used in the creation of this image.
                    You can add them manually using the + Resource button.
                  </Text>
                </Center>
              </CustomCard>
            )}
            {/* #endregion */}

            {/*
          // #region [tools]
          */}

            {/* Commented out as requested by Max -Manuel */}
            {/* {activeCollection?.mode === CollectionMode.Contest && (
              <Alert radius="md">
                <h3 className=" text-lg font-semibold leading-none text-dark-7 dark:text-gray-0 ">
                  Contest tip!
                </h3>
                {activeCollection.name.toLowerCase().includes('odyssey') ? (
                  <Text mt="md">
                    If you&rsquo;re participating in Project Odyssey, make sure to add the tags for
                    the AI Filmmaking tools you used. This will make you eligible for the Sponsor
                    Company Awards (cash prize of $500) from our Premier Sponsors such as Civitai,
                    ElevenLabs, ThinkDiffusion, Morph Studio, LensGo, Domo AI, DeepMake, and Neural
                    Frames! Do not tag a tool you did not use to make your project.
                  </Text>
                ) : (
                  <Text mt="md">
                    Tagging the tools you used may make you elegible for Sponsored Awards. For
                    example, in Project Odyssey, ElevenLabs has a sponsored $500 USD cash prize.
                  </Text>
                )}
              </Alert>
            )} */}

            {/* Not on a song for now. */}
            {!isAudio && (
              <CustomCard className="flex flex-col gap-2">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <h3 className=" text-lg font-semibold leading-none text-dark-7 dark:text-gray-0 ">
                      Tools
                    </h3>
                    <InfoPopover
                      type="hover"
                      hideClick={true}
                      variant="transparent"
                      size="sm"
                      className="justify-end"
                      iconProps={{ size: 20 }}
                    >
                      Traditional or generative AI programs, platforms or websites used to create
                      this image.
                    </InfoPopover>
                  </div>
                  <Popover>
                    <PopoverButton
                      as={Button}
                      // @ts-ignore eslint-disable-next-line
                      variant="light"
                      color="blue"
                      size="compact-sm"
                      classNames={{ label: 'flex gap-1' }}
                      onClick={() => undefined}
                      className="text-sm"
                    >
                      <IconPlus size={16} />
                      <span>TOOL</span>
                    </PopoverButton>
                    <PopoverPanel className="[--anchor-gap:4px]" anchor="top start" focus>
                      {({ close }) => (
                        <Card p={0} withBorder>
                          <ImageToolsPopover image={image} onSuccess={close} />
                        </Card>
                      )}
                    </PopoverPanel>
                  </Popover>
                </div>
                {!!image.tools?.length && (
                  <ul className="flex flex-col">
                    {sortAlphabeticallyBy([...image.tools], (x) => x.name).map((tool, index) => (
                      <li key={tool.id} className="list-none">
                        {index !== 0 && <Divider />}
                        <PostImageTool image={image} tool={tool} />
                      </li>
                    ))}
                  </ul>
                )}
              </CustomCard>
            )}
            {/* #endregion */}

            {/*
          // #region [techniques]
          */}

            {/* Not on a song for now, as Tools. */}
            {!isAudio && (
              <CustomCard className="flex flex-col gap-2">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <h3 className=" text-lg font-semibold leading-none text-dark-7 dark:text-gray-0 ">
                      Techniques
                    </h3>
                    {/* <LegacyActionIcon variant="transparent" size="sm">
                      <IconInfoCircle />
                    </LegacyActionIcon> */}
                  </div>
                  <Popover>
                    <PopoverButton
                      as={Button}
                      // @ts-ignore eslint-disable-next-line
                      variant="light"
                      color="blue"
                      size="compact-sm"
                      classNames={{ label: 'flex gap-1' }}
                      onClick={() => undefined}
                      className="text-sm"
                    >
                      <IconPlus size={16} />
                      <span>TECHNIQUE</span>
                    </PopoverButton>
                    <PopoverPanel className="[--anchor-gap:4px]" anchor="top start" focus>
                      {({ close }) => (
                        <Card p={0} withBorder>
                          <ImageTechniquesPopover image={image} onSuccess={close} />
                        </Card>
                      )}
                    </PopoverPanel>
                  </Popover>
                </div>
                {!!image.techniques.length && (
                  <ul className="flex flex-col">
                    {sortAlphabeticallyBy([...image.techniques], (x) => x.name).map(
                      (technique, index) => (
                        <li key={technique.id} className="list-none">
                          {index !== 0 && <Divider />}
                          <PostImageTechnique image={image} technique={technique} />
                        </li>
                      )
                    )}
                  </ul>
                )}
              </CustomCard>
            )}
            {/* #endregion */}

            {/* #region [thumbnail] */}
            {image.type === MediaType.video && image.url !== null && (
              <CustomCard className="flex flex-col gap-2">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <h3 className=" text-lg font-semibold leading-none text-dark-7 dark:text-gray-0 ">
                      Thumbnail
                    </h3>
                    <InfoPopover
                      type="hover"
                      hideClick={true}
                      variant="transparent"
                      size="sm"
                      className="justify-end"
                      iconProps={{ size: 20 }}
                    >
                      The thumbnail is the image that represents your post. It is the first thing
                      viewers see when they come across your post.
                    </InfoPopover>
                  </div>
                  <Button
                    className="text-sm uppercase"
                    variant="light"
                    onClick={() => {
                      const metadata = image.metadata as VideoMetadata;

                      dialogStore.trigger({
                        component: PostImageThumbnailSelect,
                        props: {
                          imageId: image.id,
                          src: image.url,
                          duration: metadata?.duration ?? 1,
                          width: metadata?.width ?? DEFAULT_EDGE_IMAGE_WIDTH,
                          postId,
                          thumbnailFrame: metadata?.thumbnailFrame,
                          updateImage,
                        },
                      });
                    }}
                    size="compact-sm"
                  >
                    Select
                  </Button>
                </div>
                <div className="flex items-center gap-2">
                  <CurrentThumbnail
                    imageId={image.id}
                    postId={postId}
                    src={image.url}
                    thumbnailFrame={(image.metadata as VideoMetadata)?.thumbnailFrame}
                    thumbnailUrl={image.thumbnailUrl}
                    width={(image.metadata as VideoMetadata).width}
                    updateImage={updateImage}
                  />
                </div>
              </CustomCard>
            )}
            {/* #endregion */}

            {meta?.external && Object.keys(meta?.external).length > 0 && (
              <CustomCard className="flex flex-col gap-2">
                <h3 className=" text-lg font-semibold leading-none text-dark-7 dark:text-gray-0 ">
                  External Data
                </h3>
                <Text>Found external data - will apply after post is published.</Text>
              </CustomCard>
            )}
          </div>
        </div>
        {/*
 // #region [tags]
 */}
        {isAudio && (
          <>
            <Divider />
            <SongTags image={image} />
          </>
        )}
        {!isAudio && (!!image.tags?.length || isScanned) && (
          <>
            <Divider />
            <VotableTags
              entityId={image.id}
              entityType="image"
              tags={!!image.tags.length ? image.tags : undefined}
              nsfwLevel={image.nsfwLevel}
              mediaType={image.type}
              collapsible
              canAdd
              onTagsLoaded={(tags) => {
                updateImage(image.id, (img) => {
                  img.tags = tags.map((t) => ({ ...t, imageId: image.id }));
                });
              }}
            />
          </>
        )}
        {isPending && (
          <Alert
            color="yellow"
            w="100%"
            radius={0}
            className="rounded-lg p-2"
            classNames={{ message: 'flex items-center justify-center gap-2' }}
          >
            <Loader size="xs" />
            <Text align="center">
              Analyzing image. Image will not be visible to other people while analysis is in
              progress.
            </Text>
          </Alert>
        )}
        {isScanFailed && (
          <Alert
            color="red"
            w="100%"
            radius={0}
            className="rounded-lg p-2"
            classNames={{ message: 'flex items-center justify-center gap-2' }}
          >
            <Text align="center">
              {image.scanFailure === 'permanent' ? (
                SCAN_FAILED_COPY.permanent
              ) : (
                <>
                  We couldn&apos;t finish analyzing this image, so it won&apos;t be visible to
                  others. We&apos;ll keep retrying for a while — if this message is still here
                  later, remove the image and upload it again, or contact support.
                </>
              )}
            </Text>
          </Alert>
        )}
        {isScanNotFound && (
          <Alert
            color="red"
            w="100%"
            radius={0}
            className="rounded-lg p-2"
            classNames={{ message: 'flex items-center justify-center gap-2' }}
          >
            <Text align="center">
              We couldn&apos;t load this image to analyze it, so it won&apos;t be visible to others.
              Remove it and upload it again.
            </Text>
          </Alert>
        )}
        {!isAudio && isPendingManualAssignment && (
          <Alert
            color="blue"
            w="100%"
            radius={0}
            className="rounded-lg p-2"
            classNames={{ message: 'flex items-center justify-center gap-2' }}
          >
            <Text align="center">This image is waiting to be rated.</Text>
          </Alert>
        )}
        {/* #endregion */}
      </div>
    </div>
  );
}

function StorylineCaption() {
  const { image } = useAddedImageContext();
  const post = usePostEditStore((state) => state.post);
  // The caption box draws the item through EdgeMedia, which has no audio render.
  if (!post || image.type === MediaType.audio) return null;
  return <StorylineCaptionSlot post={post} image={image} />;
}

/**
 * The menu's dropdown mounts only when it opens, so the sticker setting and the party-hat item
 * would otherwise start loading at that moment and change the menu's size when they arrive. Warm
 * them as the pointer, a touch or the keyboard reaches the button.
 */
function useWarmImageMenu(imageId: number, isOwner: boolean) {
  const utils = trpc.useUtils();
  const features = useFeatureFlags();
  const hatEvent = isOwner ? getReleasedEventDecoration(CosmeticEntity.Image)?.event : undefined;
  return () => {
    if (imageId <= 0) return;
    if (features.stickerPlacement) {
      void utils.placement.getSpaceRow.prefetch(spaceRowInput('image', imageId));
      void utils.placement.getPriceRange.prefetch(STICKER_PRICE_RANGE_INPUT);
    }
    if (hatEvent)
      void utils.event.getAccess.prefetch({ event: hatEvent }, { staleTime: 5 * 60 * 1000 });
  };
}

function PostImage() {
  const { showPreview } = usePostPreviewContext();
  const { image, isBlocked, onDelete, onMove, isDeleting, onEditMetaClick, needsReview, isMinor } =
    useAddedImageContext();
  const { metadata, url, type, id, nsfwLevel, poi } = image;
  // Only the owner can hat their images; a moderator editing this post would be refused.
  const isOwner = usePostEditStore((state) => state.post?.user.id) === useCurrentUserRequired().id;
  const warmMenu = useWarmImageMenu(id, isOwner);
  const imageFlag = isMinor ? 'Minor' : !needsReview && poi ? 'POI' : undefined;
  const isAudio = type === MediaType.audio;

  const reactionCount = (
    <ImageReactionCount
      count={image.reactionCount}
      className="pointer-events-none absolute bottom-2 left-2 z-20"
    />
  );
  const menu = (
    <div className="absolute right-2 top-2 z-20 flex gap-1">
      <Menu withArrow position="bottom-end">
        <Menu.Target>
          <LegacyActionIcon
            onPointerEnter={warmMenu}
            onTouchStart={warmMenu}
            onFocus={warmMenu}
            aria-label={isAudio ? 'Song options' : undefined}
            // A song's cover may be the light placeholder or a pale image, with no gradient behind.
            className={isAudio ? 'rounded-full bg-black/40 hover:bg-black/60' : undefined}
            // The music feed card's trigger: a 26px round with a 16px ⋯.
            size={isAudio ? 26 : undefined}
          >
            <IconDotsVertical
              size={isAudio ? 16 : undefined}
              color="#fff"
              filter="drop-shadow(1px 1px 2px rgb(0 0 0 / 50%)) drop-shadow(0px 5px 15px rgb(0 0 0 / 60%))"
            />
          </LegacyActionIcon>
        </Menu.Target>
        <Menu.Dropdown>
          {!isBlocked && !isAudio && (
            <Menu.Item leftSection={<IconPencil size={16} />} onClick={onEditMetaClick}>
              Edit image
            </Menu.Item>
          )}
          {!isBlocked && !isAudio && isOwner && image.id > 0 && image.url !== null && (
            <AddEventDecorationMenuItem
              entityType={CosmeticEntity.Image}
              entityId={image.id}
              image={image}
            />
          )}
          {!isBlocked && !isAudio && image.id > 0 && (
            // Inside the menu rather than on the card: it is a setting, not an
            // action, and the card is already carrying every control the
            // editor needs at a glance.
            <div className="px-3 py-2" onClick={(event) => event.stopPropagation()}>
              <PlacementSpaceToggle level="image" entityId={image.id} />
            </div>
          )}
          {!isBlocked && !isAudio && onMove && (
            <Menu.Item leftSection={<IconArrowsExchange size={16} />} onClick={onMove}>
              Move to another post
            </Menu.Item>
          )}
          <Menu.Item
            color="red"
            leftSection={<IconTrash size={16} />}
            onClick={onDelete}
            disabled={isDeleting}
          >
            {isAudio ? 'Delete song' : 'Delete image'}
          </Menu.Item>
        </Menu.Dropdown>
      </Menu>
    </div>
  );

  // A withheld song reaches its owner with no url: it shows as withheld media, not a player.
  if (isAudio && url !== null)
    return (
      <SongMedia
        image={{ ...image, url }}
        className={showPreview ? 'p-3' : undefined}
        coverOverlay={menu}
      />
    );

  return (
    <div className={`relative`}>
      <div
        className="mx-auto flex flex-1"
        style={{
          // TODO - db/code cleanup - ideally we only use metadata to get dimensions in future
          aspectRatio: `${metadata?.width ?? 1}/${metadata?.height ?? 1}`,
          maxWidth: metadata?.width,
        }}
      >
        {url === null ? (
          <WithheldMedia className={showPreview ? 'rounded-none' : 'rounded-lg'} />
        ) : (
          <EdgeMedia
            src={url}
            width={metadata?.width ?? DEFAULT_EDGE_IMAGE_WIDTH}
            type={type}
            // PostImageCards renders every image unvirtualised and EdgeImage sets no default
            // loading; keep lazy.
            loading="lazy"
            className={showPreview ? 'rounded-none' : 'rounded-lg'}
            anim={type === 'video'}
            html5Controls
          />
        )}
      </div>
      <div className="absolute inset-x-0 top-0 z-10 h-12 bg-gradient-to-b from-black opacity-25" />
      {!!nsfwLevel && (
        <div className="absolute left-2 top-2 z-20 flex items-center gap-1">
          <BrowsingLevelBadge
            browsingLevel={nsfwLevel}
            size="lg"
            onClick={
              !isBlocked ? () => openSetBrowsingLevelModal({ imageId: id, nsfwLevel }) : undefined
            }
            className={!isBlocked ? 'cursor-pointer' : ''}
          />
          {imageFlag && (
            <Badge size="lg" color="yellow" variant="filled">
              {imageFlag}
            </Badge>
          )}
        </div>
      )}
      {reactionCount}
      {menu}
    </div>
  );
}

// Get human-readable NSFW level name
const getNsfwLevelName = (level: NsfwLevel) => {
  return browsingLevelLabels[level] || 'Unknown';
};

function NsfwLicenseViolationAlert() {
  const { nsfwLicenseViolation } = useAddedImageContext();
  const { showPreview } = usePostPreviewContext();

  if (!nsfwLicenseViolation.violation) return null;

  const { restrictedResources, nsfwLevel } = nsfwLicenseViolation;
  const currentLevelName = getNsfwLevelName(nsfwLevel ?? 0);

  return (
    <Alert
      color="orange"
      className={`p-3 @container ${showPreview ? 'rounded-none' : 'rounded-lg'}`}
      classNames={{ message: 'flex flex-col gap-2' }}
    >
      <Text c="orange" className="font-bold">
        NSFW License Restriction Notice
      </Text>
      <Text size="sm">
        This {currentLevelName} image uses models with licenses that restrict this content level:
      </Text>
      <ul className="ml-4 list-disc">
        {restrictedResources?.map((resource, index) => (
          <li key={index} className="text-sm">
            <Text span className="font-medium">
              {resource.modelName}
            </Text>
            {resource.baseModel && (
              <Text span c="dimmed">
                {' '}
                ({resource.baseModel})
              </Text>
            )}
            {resource.restrictedLevels && resource.restrictedLevels.length > 0 && (
              <Text span size="xs" c="dimmed">
                {' '}
                - Restricts: {resource.restrictedLevels.map(getNsfwLevelName).join(', ')}
              </Text>
            )}
          </li>
        ))}
      </ul>
      <Text size="sm">
        Consider using alternative models or adjusting the content rating to comply with license
        terms.
      </Text>
    </Alert>
  );
}

function TosViolationBanner() {
  const currentUser = useCurrentUserRequired();
  const { image, onDelete, isDeleting } = useAddedImageContext();
  const { id } = image;
  const { reason: blockedFor } = editorBlockNotice(image, !!currentUser.isModerator);
  const { showPreview } = usePostPreviewContext();
  return (
    <Alert
      color="red"
      className={`p-3 @container ${showPreview ? 'rounded-none' : 'rounded-lg'}`}
      classNames={{ message: 'flex flex-col items-center justify-center' }}
    >
      <Text c="red" className="font-bold">
        TOS Violation
      </Text>
      <Text>This image has been flagged as a TOS violation.</Text>
      {blockedFor && (
        <Text className="flex flex-wrap items-center gap-1">
          <span>Blocked for:</span>
          <Text c="red" inline className="font-semibold">
            {blockedFor}
          </Text>
        </Text>
      )}
      <div className="flex justify-center gap-3">
        {currentUser.isModerator && (
          <UnblockImage imageId={id} skipConfirm>
            {({ onClick, isLoading }) => (
              <Button
                onClick={onClick}
                loading={isLoading}
                color="gray.6"
                mt="xs"
                leftSection={<IconArrowBackUp size={20} />}
              >
                Unblock
              </Button>
            )}
          </UnblockImage>
        )}
        <Button
          onClick={onDelete}
          loading={isDeleting}
          color="red.7"
          mt="xs"
          leftSection={<IconTrash size={20} />}
        >
          Delete
        </Button>
      </div>
    </Alert>
  );
}
