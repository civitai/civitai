import { PlacementSpaceToggle } from '~/components/Sticker/PlacementSpaceToggle';
import type { TooltipProps } from '@mantine/core';
import { Alert, Anchor, Badge, Button, Stack, Text, ThemeIcon, Title } from '@mantine/core';
import { Tooltip } from '~/components/MantineOverlays';
import { IconAlertCircle, IconClock, IconTrash } from '@tabler/icons-react';
import { showNotification } from '@mantine/notifications';
import { useIsMutating } from '@tanstack/react-query';
import { useRouter } from 'next/router';
import { useMemo, useRef, useState } from 'react';
import { DaysFromNow } from '~/components/Dates/DaysFromNow';
import { openConfirm } from '~/components/Dialog/Common/ConfirmDialog';
import { dialogStore } from '~/components/Dialog/dialogStore';
import { HelpButton } from '~/components/HelpButton/HelpButton';
import { PostingToModel3DCard } from '~/components/Model3D/Posting/PostingToModel3DCard';
import { ResourceReviewProgressCard } from '~/components/Post/EditV2/PostResourceReviews/ResourceReviewProgressCard';
import { PostEditEventCard } from '~/components/Post/EditV2/PostEditEventCard';
import { PostEditModelLink } from '~/components/Post/EditV2/PostEditModelLink';
import { postEditEventCard } from '~/components/Post/EditV2/post-edit-event-card.utils';
import { NextLink as Link } from '~/components/NextLink/NextLink';
import { DeletePostButton } from '~/components/Post/DeletePostButton';
import { usePostEditParams, usePostEditStore } from '~/components/Post/EditV2/PostEditProvider';
import { PostEditApplyPreset } from '~/components/Post/EditV2/PostEditApplyPreset';
import { ReorderImagesButton } from '~/components/Post/EditV2/PostReorderImages';
import { SchedulePostModal } from '~/components/Post/EditV2/SchedulePostModal';
import type { PostPublishOutcome } from '~/components/Post/EditV2/post-publish-handle';
import { useProvidePostPublish } from '~/components/Post/EditV2/post-publish-handle';
import { storylinePublishMessage } from '~/components/Storyline/editor/storyline-publish-message';
import { usePostStorylineDraft } from '~/components/Storyline/editor/usePostStorylineDraft';
import { useStorylineDraftPublish } from '~/components/Storyline/editor/useStorylineDraftPublish';
import { usePostContestCollectionDetails } from '~/components/Post/post.utils';
import { ShareButton } from '~/components/ShareButton/ShareButton';
import { useCatchNavigation } from '~/hooks/useCatchNavigation';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useTourContext } from '~/components/Tours/ToursProvider';
import type { PostDetailEditable } from '~/server/services/post.service';
import { CollectionType, MediaType } from '~/shared/utils/prisma/enums';
import { SONG_GENRE_REQUIRED_PUBLISH_REASON } from '~/shared/constants/song-genres';
import { formatDate } from '~/utils/date-helpers';
import { showErrorNotification } from '~/utils/notifications';
import { trpc } from '~/utils/trpc';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { removeEmpty } from '~/utils/object-helpers';
import { safeInternalPath } from '~/utils/url-helpers';
import { isValidAIGeneration, hasImageLicenseViolation } from '~/utils/image-utils';
import type { ImageMetaProps } from '~/server/schema/image.schema';
import type { ImageResourceHelper } from '~/shared/utils/prisma/models';

const getLicenseViolationDetails = (
  images: Array<{ nsfwLevel: number; resourceHelper: ImageResourceHelper[] }>
) => {
  const violatingImages = images.filter((image) => {
    return hasImageLicenseViolation(image).violation;
  });

  if (violatingImages.length === 0) return null;

  const count = violatingImages.length;
  const isPlural = count > 1;

  return `${count} image${isPlural ? 's' : ''} violate${
    isPlural ? '' : 's'
  } license restrictions for ${
    isPlural ? 'their' : 'its'
  } NSFW content level. Check the alerts on your images for details.`;
};

export function PostEditSidebar({ post }: { post: PostDetailEditable }) {
  // #region [state]
  const queryUtils = trpc.useUtils();
  const router = useRouter();
  const params = usePostEditParams();
  const currentUser = useCurrentUser();
  const { runTour } = useTourContext();
  const features = useFeatureFlags();

  const [deleted, setDeleted] = useState(false);
  const [
    updatePost,
    isReordering,
    hasImages,
    showReorder,
    collectionId,
    collectionTagId,
    images,
    flushPendingSaves,
  ] = usePostEditStore((state) => [
    state.updatePost,
    state.isReordering,
    state.images.filter((x) => x.type === 'added').length > 0,
    state.images.length > 1,
    state.collectionId,
    state.collectionTagId,
    state.images,
    state.flushPendingSaves,
  ]);
  const todayRef = useRef(new Date());

  const addedImages = useMemo(
    () => images.filter((image) => image.type === 'added').map((image) => image.data),
    [images]
  );

  const isAiVerified = !addedImages.some(
    (image) =>
      !isValidAIGeneration({
        id: image.id,
        nsfwLevel: image.nsfwLevel,
        resources: image.resourceHelper,
        tools: image.tools,
        meta: image.meta as ImageMetaProps,
        tags: image.tags,
      })
  );

  // Check for NSFW license violations
  const hasNsfwLicenseViolations = addedImages.some(
    (image) => hasImageLicenseViolation(image).violation
  );

  // As on the server: a post already public is left alone, so older songs never lock its edits.
  const isPublic = !!post.publishedAt && post.publishedAt.getTime() <= Date.now();
  const songsMissingGenre =
    !isPublic && addedImages.some((image) => image.type === MediaType.audio && !image.genre);

  const canPublish =
    hasImages &&
    !isReordering &&
    isAiVerified &&
    !hasNsfwLicenseViolations &&
    !songsMissingGenre &&
    features.canWrite;

  const canSchedule = post.publishedAt && post.publishedAt.getTime() > new Date().getTime();
  // Post was previously public, then unpublished via the parent
  // model/version flow. publishedAt is NULL while a `prevPublishedAt`
  // stash sits on Post.metadata. Hide Publish + Schedule controls — the
  // post is gated by the parent's status; the user has to republish the
  // parent model/version to bring this post back. Re-publishing the post
  // directly would just restore the stashed date (via the CASE in
  // updatePost) without making the post visible, which is confusing.
  const isUnpublishedByParent = post.wasPublished && !post.publishedAt;
  // Kept for now by a delete still queued: its owner cannot publish it, and is not told why.
  const isUnavailable = !!post.unavailable && !post.publishedAt;
  // Taken down by a moderator: only a moderator can publish it again, and not while a hold stands.
  const takedownNotice = !post.publishedAt ? post.takedownNotice : null;
  const publishBlocked =
    isUnpublishedByParent || isUnavailable || (!!takedownNotice && !currentUser?.isModerator);
  const eventCard = postEditEventCard({
    ownerId: post.user.id,
    viewerId: currentUser?.id,
    collectionId,
    publishedAt: post.publishedAt,
    unpublishedByParent: publishBlocked,
    // A blocked image has no media to decorate.
    addedImages: addedImages.filter((image) => image.url !== null),
    ownModelId: post.ownModelId,
  });
  // Build a link to the parent model edit page so the user can see why the
  // parent was taken down (the unpublish reason lives on the model/version,
  // not on the post). Use `post.parentModelId` from the unpublish-context
  // helper rather than `post.modelVersion?.id` — postSelect filters the
  // modelVersion subquery by `publishedAt IS NOT NULL`, so it's null when
  // the parent is unpublished (exactly the case we care about here).
  const parentModelHref =
    post.parentModelId && post.modelVersionId
      ? `/models/${post.parentModelId}?modelVersionId=${post.modelVersionId}`
      : null;
  const { returnUrl, afterPublish } = params;

  const { collection } = usePostContestCollectionDetails(
    { id: post.id },
    { enabled: !!collectionId }
  );
  // #endregion

  // #region [mutations]
  const updatePostMutation = trpc.post.update.useMutation();
  const mutating = useIsMutating({
    predicate: (mutation) => mutation.options.mutationKey?.flat().includes('post') ?? false,
    exact: false,
  });
  const { pending: storylineDraft } = usePostStorylineDraft(post.id);
  const isFirstChapterDraft = !!storylineDraft && !storylineDraft.parentChapter;
  const storylinePublish = useStorylineDraftPublish({ post, pending: storylineDraft });
  const storylineChapterNumber = storylineDraft?.parentChapter
    ? storylineDraft.parentChapter.depth + 2
    : 1;
  const publishLabel =
    storylinePublish.label ??
    (isFirstChapterDraft ? 'Publish chapter 1' : collectionId ? 'Submit' : 'Publish');
  // #endregion

  // #region [publish post]
  const publish = (publishedAt = new Date()) =>
    new Promise<PostPublishOutcome>((resolve) =>
      updatePostMutation.mutate(
        {
          id: post.id ?? 0,
          title: !post.title ? params.postTitle : undefined,
          publishedAt,
          collectionId,
          collectionTagId,
          expectedPrice: storylinePublish.expectedPrice,
        },
        {
          onSuccess: async (result, post) => {
            const { id, publishedAt } = post;
            updatePost((data) => {
              data.publishedAt = publishedAt ?? null;
            });
            if (result?.storyline) {
              const { link, message, ...said } = storylinePublishMessage(result.storyline, {
                chapterNumber: storylineChapterNumber,
                startsBranch: storylineDraft?.parentChapter?.startsBranch,
              });
              showNotification({
                ...said,
                message: link ? (
                  <>
                    {message}{' '}
                    <Anchor component={Link} href={link.href} inherit>
                      {link.label}
                    </Anchor>
                  </>
                ) : (
                  message
                ),
                autoClose: link ? false : 10000,
              });
              await Promise.all([
                queryUtils.storyline.getForPosts.invalidate(),
                queryUtils.storyline.getPendingForPost.invalidate({ postId: id }),
              ]);
            }
            if (publishedAt && afterPublish) await afterPublish({ postId: id, publishedAt });
            else {
              if (returnUrl) router.push(safeInternalPath(returnUrl, `/posts/${post.id}`));
              else
                router.push({ pathname: `/posts/${post.id}`, query: removeEmpty({ returnUrl }) });
            }
            await queryUtils.image.getImagesAsPostsInfinite.invalidate();
            queryUtils.orchestrator.getPostedOutputs.invalidate();
            resolve({ ok: true });
          },
          onError: async (error) => {
            resolve({ ok: false, error: error.message });
            if (await storylinePublish.handleError(error)) return;
            showErrorNotification({
              title: 'There was an error while trying to publish your post',
              error,
            });
          },
        }
      )
    );

  const imagesInReview = useMemo(
    () => addedImages.filter((image) => !!image.needsReview),
    [addedImages]
  );

  const handleShowConfirmPublish = (date?: Date) => {
    const reviewCount = imagesInReview.length;
    const isPlural = reviewCount > 1;
    const hasReview = reviewCount > 0;
    openConfirm({
      title: hasReview ? 'Images pending review' : params.confirmTitle,
      message: hasReview ? (
        <>
          <Text>
            {reviewCount} image{isPlural ? 's' : ''} in this post {isPlural ? 'are' : 'is'}{' '}
            currently flagged for moderation review and will remain hidden from other users until
            approved.
          </Text>
          {params.confirmMessage && <Text mt="sm">{params.confirmMessage}</Text>}
          <Text mt="sm">Do you want to publish anyway?</Text>
        </>
      ) : (
        params.confirmMessage ?? 'Are you sure you want to publish this post?'
      ),
      labels: hasReview
        ? { confirm: 'Publish anyway', cancel: 'Cancel' }
        : { confirm: 'Yes', cancel: 'No' },
      onConfirm: () => publish(date),
    });
  };

  // The same checks as the button, in words, for CivBot's publish_post.
  const publishProblems = useMemo(() => {
    const problems: string[] = [];
    if (post.publishedAt) problems.push('This post is already published or scheduled.');
    if (isUnpublishedByParent)
      problems.push('Its model was unpublished; publishing the model again brings the post back.');
    if (isUnavailable) problems.push('This post cannot be published.');
    if (takedownNotice && !currentUser?.isModerator)
      problems.push('A moderator took this post down.');
    if (!hasImages) problems.push('The post has no pictures or videos yet.');
    if (isReordering) problems.push('The pictures are being reordered.');
    if (!isAiVerified)
      problems.push(
        'A picture is missing the generation details an AI image needs; the editor shows which.'
      );
    const licenseViolations = getLicenseViolationDetails(addedImages);
    if (licenseViolations) problems.push(licenseViolations);
    if (songsMissingGenre) problems.push(SONG_GENRE_REQUIRED_PUBLISH_REASON);
    if (!features.canWrite) problems.push('Civitai is read-only right now.');
    if (storylinePublish.blocked) problems.push('The storyline chapter cannot be published yet.');
    return problems;
  }, [
    post.publishedAt,
    isUnpublishedByParent,
    isUnavailable,
    takedownNotice,
    currentUser?.isModerator,
    hasImages,
    isReordering,
    isAiVerified,
    addedImages,
    songsMissingGenre,
    features.canWrite,
    storylinePublish.blocked,
  ]);
  const publishRef = useRef(publish);
  publishRef.current = publish;
  useProvidePostPublish(
    useMemo(
      () => ({
        postId: post.id,
        label: publishLabel,
        problems: publishProblems,
        imagesInReview: imagesInReview.length,
        publish: () => {
          // What CivBot just filled in is still in the editor's debounced saves.
          flushPendingSaves();
          return publishRef.current();
        },
      }),
      [post.id, publishLabel, publishProblems, imagesInReview.length, flushPendingSaves]
    )
  );

  const handlePublish = (date?: Date, confirmPublish = params.confirmPublish) => {
    const needsConfirm = confirmPublish || imagesInReview.length > 0;
    needsConfirm ? handleShowConfirmPublish(date) : publish(date);
  };

  const handleScheduleClick = () => {
    // Defensive: the Schedule controls aren't rendered when publishing is
    // blocked, but guard the entry point in case a future call site
    // (keyboard shortcut, programmatic trigger) bypasses the UI.
    if (publishBlocked) return;
    dialogStore.trigger({
      component: SchedulePostModal,
      props: {
        onSubmit: handlePublish,
        publishedAt: post.publishedAt,
        publishingModel: !!post.modelVersionId,
        songCount: addedImages.filter((image) => image.type === MediaType.audio).length,
      },
    });
  };

  // Holds the url this handler pushed, so the guard below waives that navigation and no other.
  // The ref is what the guard reads (synchronously, mid-navigation); the state is only the
  // button's spinner, since the awaited push is a real round trip to the destination.
  const savingDraftRef = useRef<string | null>(null);
  const [savingDraft, setSavingDraft] = useState(false);

  const handleSaveAsDraft = async () => {
    // A second click would push again and let the first push's `finally` re-arm the guard
    // mid-navigation, prompting on a navigation the user explicitly asked for.
    if (savingDraftRef.current) return;

    flushPendingSaves();

    // Only the owner has a drafts section to land on — `/posts/[postId]/edit` also admits
    // moderators, and the profile posts page shows Published for anyone but the owner.
    const isOwner = currentUser?.id === post.user.id;
    // `section=draft` because the posts tab defaults to Published, where the post just saved
    // is by definition absent.
    const fallback =
      isOwner && currentUser.username
        ? `/user/${currentUser.username}/posts?section=draft`
        : `/posts/${post.id}`;
    const destination = safeInternalPath(returnUrl, fallback);

    savingDraftRef.current = destination;
    setSavingDraft(true);
    try {
      await router.push(destination);
    } catch {
      // swallowed: a rejected push is a navigation that didn't happen, and the only
      // thing to do about it is the reset below
    } finally {
      // A push that fails or is cancelled leaves this component mounted, and a bypass that
      // outlives its own navigation disables the unsaved-changes guard for good.
      savingDraftRef.current = null;
      setSavingDraft(false);
    }
  };

  useCatchNavigation({
    // When publishing is blocked (a parent unpublish, or a delete still
    // queued), the user can't publish from this page anyway — showing the
    // "you haven't published this post" warning is misleading.
    unsavedChanges: !post.publishedAt && !deleted && !publishBlocked,
    // Every edit is autosaved and the provider flushes anything still pending on the way out,
    // so nothing is lost here — what the user needs warning about is that a draft is invisible
    // until they publish it, which is the mistake this prompt was added to prevent.
    message: `Your changes are saved, but this post is still a draft — it stays hidden until you publish it. Leave anyway?`,
    bypassRef: savingDraftRef,
  });
  // #endregion

  const postLabel = collectionId ? 'Entry' : 'Post';

  return (
    <>
      <div className="flex flex-col gap-0">
        {collection?.metadata?.includeContestCallouts && (
          <Alert mb="xs">
            <div className="flex">
              <Text size="xs">
                Please add the AI and filmmaking tools you used in your entry. Depending on the
                tool, you&apos;ll automatically be eligible for the{' '}
                <Anchor
                  target="_blank"
                  rel="noopener nofollow"
                  href="https://www.projectodyssey.ai/free-trials-and-prizes"
                >
                  Title and Gold Sponsor Awards
                </Anchor>
                .
              </Text>
            </div>
          </Alert>
        )}
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Title size="sm">{postLabel}</Title>
            {features.appTour && (
              <HelpButton
                data-tour="post:reset"
                tooltip="Need help? Start the tour!"
                onClick={() =>
                  runTour({ key: 'post-generation', step: 0, forceRun: true, trigger: 'help' })
                }
              />
            )}
          </div>
          <Badge color={mutating > 0 ? 'yellow' : 'green'} size="lg">
            {mutating > 0 ? 'Saving' : 'Saved'}
          </Badge>
        </div>

        <Text size="xs" component="div">
          {isUnavailable ? (
            <>This {postLabel} isn&apos;t available right now.</>
          ) : takedownNotice ? (
            <>{takedownNotice}</>
          ) : isUnpublishedByParent ? (
            <>Your {postLabel} is currently hidden because its parent resource was unpublished.</>
          ) : !post.publishedAt ? (
            <>
              Your {postLabel} is currently{' '}
              <Tooltip
                label={`Click the ${publishLabel} button to make your post Public to share with the Civitai community for comments and reactions.`}
                {...tooltipProps}
              >
                <Text component="span" td="underline">
                  hidden
                </Text>
              </Tooltip>
            </>
          ) : post.publishedAt > todayRef.current ? (
            <div className="flex items-center gap-1">
              <ThemeIcon color="gray" variant="filled" radius="xl">
                <IconClock size={20} />
              </ThemeIcon>
              <span>Scheduled for {formatDate(post.publishedAt, 'MMMM D, h:mma')}</span>
            </div>
          ) : (
            <>
              Published <DaysFromNow date={post.publishedAt} />
            </>
          )}
        </Text>
      </div>

      {params.model3dId ? <PostingToModel3DCard model3dId={params.model3dId} /> : null}

      {isUnpublishedByParent && (
        <Alert color="yellow" icon={<IconAlertCircle size={16} />} radius="sm" className="shrink-0">
          <Stack gap="xs">
            <Text size="sm" fw={600}>
              Post unpublished
            </Text>
            {post.unpublishedAt && (
              <Text size="xs">
                Unpublished on {formatDate(post.unpublishedAt, 'MMMM D, YYYY')}.
              </Text>
            )}
            <Text size="xs">
              This post is hidden because its parent model or version was unpublished. Republish the
              parent to bring this post back — the original publish date will be preserved.
            </Text>
            {parentModelHref && (
              <Text size="xs">
                <Anchor href={parentModelHref}>View the parent model</Anchor> to see why it was
                unpublished.
              </Text>
            )}
          </Stack>
        </Alert>
      )}

      {publishBlocked ? null : !post.publishedAt ? (
        <Tooltip
          disabled={canPublish}
          label={
            songsMissingGenre
              ? SONG_GENRE_REQUIRED_PUBLISH_REASON
              : !isAiVerified
              ? 'We could not verify some of your NSFW images were AI generated. Please add proper metadata before publishing this post.'
              : hasNsfwLicenseViolations
              ? getLicenseViolationDetails(addedImages)
              : isReordering
              ? 'Finish rearranging your images before you publish'
              : 'At least one image is required in order to publish this post to the community'
          }
          multiline
          w="260px"
          withArrow
        >
          {collectionId ? (
            <Button
              disabled={!canPublish || !!mutating || storylinePublish.blocked}
              onClick={() => handlePublish()}
              loading={updatePostMutation.isPending}
              data-tour="post:publish"
            >
              {publishLabel}
            </Button>
          ) : (
            <Button.Group>
              <Button
                disabled={!canPublish || !!mutating || storylinePublish.blocked}
                onClick={() => handlePublish()}
                loading={updatePostMutation.isPending}
                className="flex-1"
                data-tour="post:publish"
              >
                {publishLabel}
              </Button>
              <Tooltip label="Schedule Publish" disabled={!hasImages} withArrow>
                <Button
                  aria-label="Schedule Publish"
                  variant="outline"
                  loading={updatePostMutation.isPending}
                  onClick={handleScheduleClick}
                  disabled={!canPublish || !!mutating || storylinePublish.blocked}
                >
                  <IconClock size={20} />
                </Button>
              </Tooltip>
            </Button.Group>
          )}
        </Tooltip>
      ) : (
        <Button.Group>
          <ShareButton
            title={post.title ?? undefined}
            url={`/posts/${post.id}`}
            collect={{ type: CollectionType.Post, postId: post.id }}
          >
            <Button variant="default" className="flex-1">
              Share
            </Button>
          </ShareButton>
          {canSchedule && (
            <Tooltip label="Reschedule Publish" disabled={!hasImages} withArrow>
              <Button
                aria-label="Reschedule Publish"
                variant="filled"
                color="gray"
                loading={updatePostMutation.isPending}
                onClick={handleScheduleClick}
                disabled={!canPublish}
              >
                <IconClock size={20} />
              </Button>
            </Tooltip>
          )}
        </Button.Group>
      )}

      {/* Touch screens have no hover, so the reason also shows under the button. */}
      {!post.publishedAt && !publishBlocked && songsMissingGenre && (
        <Text size="xs" c="dimmed">
          {SONG_GENRE_REQUIRED_PUBLISH_REASON}
        </Text>
      )}

      {!post.publishedAt && !publishBlocked && storylinePublish.caption && (
        <Text size="xs" c="dimmed" data-testid="storyline-publish-caption">
          {storylinePublish.caption}
        </Text>
      )}

      <ResourceReviewProgressCard postId={post.id} ownerId={post.user.id} />

      {eventCard && <PostEditEventCard {...eventCard} />}

      {!post.publishedAt && !publishBlocked && !deleted && (
        <Button
          variant="default"
          onClick={handleSaveAsDraft}
          loading={savingDraft}
          disabled={!features.canWrite}
        >
          Save as Draft
        </Button>
      )}

      {showReorder && <ReorderImagesButton />}

      {features.postPresets && features.canWrite && <PostEditApplyPreset post={post} />}

      {/*
        Always show the View button (gated only by having ≥1 image). Owners
        can preview how the post will render to the public even while it's
        still a draft or hidden via parent-unpublish — useful for staging
        + reviewing changes before publishing.
      */}
      {images.length > 0 && (
        <Button
          onClick={() => {
            if (collectionId) router.replace(`/posts/${post.id}`);
            else router.push(`/posts/${post.id}`);
          }}
          variant="outline"
          color="blue"
        >
          View {postLabel}
        </Button>
      )}

      <PostEditModelLink modelId={post.parentModelId} modelVersionId={post.modelVersionId} />

      <PlacementSpaceToggle level="post" entityId={post.id} />

      <DeletePostButton postId={post.id}>
        {({ onClick, isLoading }) => (
          <Button
            onClick={() => {
              setDeleted(true);
              onClick();
            }}
            color="red"
            loading={isLoading}
            variant="outline"
            leftSection={<IconTrash size={20} />}
            disabled={!features.canWrite}
          >
            Delete Post
          </Button>
        )}
      </DeletePostButton>
    </>
  );
}

const tooltipProps: Partial<TooltipProps> = {
  maw: 300,
  multiline: true,
  position: 'bottom',
  withArrow: true,
};
