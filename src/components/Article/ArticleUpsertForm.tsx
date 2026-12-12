import type { ButtonProps, StackProps, TooltipProps } from '@mantine/core';
import { Alert, Anchor, Button, Group, Input, Paper, Stack, Text, Title } from '@mantine/core';
import { Tooltip } from '~/components/MantineOverlays';
import { aspectRatioMap } from '~/components/CardTemplates/AspectRatioCard';
import { openConfirm } from '~/components/Dialog/Common/ConfirmDialog';
import { IconLink, IconQuestionMark, IconSparkles, IconTrash } from '@tabler/icons-react';
import { useRouter } from 'next/router';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import * as z from 'zod';

import { ArticleEditEventCard } from '~/components/Article/ArticleEditEventCard';
import { articleEditEventCard } from '~/components/Article/article-edit-event-card.utils';
import { openArticleReframeModal } from '~/components/Article/ArticleReframeModal';
import { ArticleScanStatus } from '~/components/Article/ArticleScanStatus';
import { ArticleUnshownImagesAlert } from '~/components/Article/ArticleUnshownImagesAlert';
import { openArticleShareDraftModal } from '~/components/Article/ArticleShareDraftModal';
import { getUserNsfwLevelSubmit } from '~/components/Article/article-nsfw-submit';
import { getArticleScheduleSubmit } from '~/components/Article/article-schedule-submit';
import { BackButton } from '~/components/BackButton/BackButton';
import { dialogStore } from '~/components/Dialog/dialogStore';
import { ContainerGrid2 } from '~/components/ContainerGrid/ContainerGrid';
import { ContentPolicyLink } from '~/components/ContentPolicyLink/ContentPolicyLink';
import { openBrowsingLevelGuide } from '~/components/Dialog/triggers/browsing-level-guide';
import { FeatureIntroductionHelpButton } from '~/components/FeatureIntroduction/FeatureIntroduction';
import { InfoPopover } from '~/components/InfoPopover/InfoPopover';
import { SchedulePostModal } from '~/components/Post/EditV2/SchedulePostModal';
import { LegacyActionIcon } from '~/components/LegacyActionIcon/LegacyActionIcon';
import { ReadOnlyAlert } from '~/components/ReadOnlyAlert/ReadOnlyAlert';
import { UploadNotice } from '~/components/UploadNotice/UploadNotice';
import { useArticleScanStatus } from '~/hooks/useArticleScanStatus';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { persistedValueLostIdentity, useFormStorage } from '~/hooks/useFormStorage';
import { Form } from '~/libs/form/components/Form';
import { InputMultiFileUpload } from '~/libs/form/inputs/InputMultiFileUpload';
import { InputMultiSelect } from '~/libs/form/inputs/InputMultiSelect';
import { InputRTE } from '~/libs/form/inputs/InputRTE';
import { InputSwitch } from '~/libs/form/inputs/InputSwitch';
import { InputSelect } from '~/libs/form/inputs/InputSelect';
import { InputSimpleImageUpload } from '~/libs/form/inputs/InputSimpleImageUpload';
import { InputTags } from '~/libs/form/inputs/InputTags';
import { InputText } from '~/libs/form/inputs/InputText';
import { useForm } from '~/libs/form/hooks/useForm';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { constants } from '~/server/common/constants';
import { articleFormSchema } from '~/components/Article/article-form.schema';
import type { ImageSchema } from '~/server/schema/image.schema';
import { getReframeRefusal, type ArticleReframeTarget } from '~/shared/utils/article-reframe';
import type { ArticleGetById } from '~/server/services/article.service';
import { browsingLevelLabels, browsingLevels } from '~/shared/constants/browsingLevel.constants';
import { ArticleStatus, TagTarget } from '~/shared/utils/prisma/enums';
import { extractImagesFromArticle } from '~/utils/article-helpers';
import { formatDate } from '~/utils/date-helpers';
import { showErrorNotification } from '~/utils/notifications';
import { parseNumericString } from '~/utils/query-string-helpers';
import { titleCase } from '~/utils/string-helpers';
import { trpc } from '~/utils/trpc';
import { MatureRestrictedBadge } from '~/components/Image/MatureRestrictedBadge/MatureRestrictedBadge';
import { isRestrictedImage } from '~/shared/utils/restricted-image';

const schema = articleFormSchema(true);
const querySchema = z.object({
  category: z.preprocess(parseNumericString, z.number().optional().default(-1)),
});

const tooltipProps: Partial<TooltipProps> = {
  maw: 300,
  multiline: true,
  position: 'bottom',
  withArrow: true,
  zIndex: 10,
  withinPortal: true,
};

const lockableProperties = ['userNsfwLevel'];

export const browsingLevelSelectOptions = browsingLevels.map((level) => ({
  label: browsingLevelLabels[level],
  value: String(level),
}));

// Moderator override picker prepends an Auto option (empty string = clear
// override = fall back to GREATEST derivation on the server).
const moderatorNsfwLevelSelectOptions = [
  { label: 'Auto (derived from content)', value: '' },
  ...browsingLevelSelectOptions,
];

export function ArticleUpsertForm({ article }: Props) {
  const currentUser = useCurrentUser();
  const queryUtils = trpc.useUtils();
  const router = useRouter();
  const features = useFeatureFlags();
  const hasWithheldImage = !!(article?.coverImageWithheld || article?.bannerImageWithheld);
  const formSchema = useMemo(
    () => articleFormSchema(!!features.articleTypography, hasWithheldImage),
    [features.articleTypography, hasWithheldImage]
  );
  const result = querySchema.safeParse(router.query);

  const defaultCategory = result.success ? result.data.category : -1;

  const lockedPropertiesRef = useRef<string[]>(article?.lockedProperties ?? []);
  const canEditUserNsfwLevel = !currentUser?.isModerator
    ? !article?.lockedProperties?.includes('userNsfwLevel')
    : true;

  const form = useForm({
    schema: formSchema,
    shouldUnregister: false,
    defaultValues: {
      ...article,
      title: article?.title ?? '',
      content: article?.content ?? '',
      userNsfwLevel: article?.userNsfwLevel ? String(article.userNsfwLevel) : undefined,
      moderatorNsfwLevel: article?.moderatorNsfwLevel ? String(article.moderatorNsfwLevel) : '',
      categoryId: article?.tags.find((tag) => tag.isCategory)?.id ?? defaultCategory,
      tags: article?.tags.filter((tag) => !tag.isCategory) ?? [],
      coverImage: article?.coverImage ?? null,
      bannerImage: article?.bannerImage ?? null,
      lockedProperties: article?.lockedProperties ?? [],
      isOfficial: article?.isOfficial ?? false,
    } as any,
  });
  const clearStorage = useFormStorage({
    schema: formSchema,
    form,
    timeout: 1000,
    key: `article${article?.id ? `_${article?.id}` : 'new'}`,
    watch: ({ content, coverImage, bannerImage, categoryId, tags, title }) => ({
      content,
      coverImage,
      bannerImage,
      categoryId,
      tags,
      title,
    }),
    // The cover upload widget emits `{ url, name }` with no `id`, so a persisted draft is a
    // strictly less complete copy of the loaded cover. Restoring it verbatim makes the server
    // treat an image it already has a row for as brand new. Keep the loaded value when the
    // persisted one is the same object minus its id; a genuinely different url still wins.
    shouldRestoreField: ({ name, storedValue, currentValue }) =>
      (name !== 'coverImage' && name !== 'bannerImage') ||
      !persistedValueLostIdentity(storedValue, currentValue),
  });
  const [userNsfwLevel, content] = form.watch(['userNsfwLevel', 'content']);
  const [watchedCover, watchedBanner] = form.watch(['coverImage', 'bannerImage']);
  // The saved image, while it is still selected: its owner and moderators see it, its readers don't.
  const isSavedRestricted = (
    saved: ArticleGetById['coverImage'],
    watched: { id?: number } | null | undefined
  ) => !!saved && watched?.id === saved.id && isRestrictedImage(saved);
  useEffect(() => {
    if (currentUser?.isModerator) {
      if (userNsfwLevel)
        lockedPropertiesRef.current = [
          ...new Set([...lockedPropertiesRef.current, 'userNsfwLevel']),
        ];
      else
        lockedPropertiesRef.current = lockedPropertiesRef.current.filter(
          (x) => x !== 'userNsfwLevel'
        );
    }
  }, [currentUser?.isModerator, userNsfwLevel]);

  const [publishing, setPublishing] = useState(false);
  // A ref, not state: the schedule dialog sets it and submits in the same tick.
  const scheduleIntentRef = useRef<Date | null | undefined>(undefined);
  const eventCard = articleEditEventCard(article, currentUser);

  const { data, isLoading: loadingCategories } = trpc.tag.getAll.useQuery({
    categories: true,
    entityType: [TagTarget.Article],
    unlisted: false,
    limit: 100,
  });
  const categories =
    data?.items.map((tag) => ({ label: titleCase(tag.name), value: tag.id })) ?? [];

  const upsertArticleMutation = trpc.article.upsert.useMutation();

  const handleSubmit = ({
    categoryId,
    tags: selectedTags,
    coverImage,
    bannerImage,
    userNsfwLevel,
    moderatorNsfwLevel,
    lockedProperties,
    isOfficial,
    content,
    ...values
  }: z.infer<typeof schema>) => {
    const { rest, scheduledAt, publishNow } = getArticleScheduleSubmit(values, {
      publishing,
      scheduleIntent: scheduleIntentRef.current,
    });
    scheduleIntentRef.current = undefined;
    const selectedCategory = data?.items.find((cat) => cat.id === categoryId);
    const tags =
      selectedTags && selectedCategory ? selectedTags.concat([selectedCategory]) : selectedTags;

    // §7b — if a moderator previously locked the rating with a manual override,
    // warn the owner that saving will trigger a rescan that may reset the
    // override. Mods bypass this guard (they can adjust the override directly).
    const hasModeratorOverride = !!article?.moderatorNsfwLevel && !currentUser?.isModerator;

    const performUpsert = (args?: { status?: ArticleStatus }) => {
      upsertArticleMutation.mutate(
        {
          ...rest,
          content,
          editForm: true,
          userNsfwLevel: getUserNsfwLevelSubmit(userNsfwLevel, canEditUserNsfwLevel),
          // moderatorNsfwLevel is gated server-side too, but only send it from
          // the mod-only picker so non-mod payloads never carry the key.
          // Empty string means "clear override" -> null.
          moderatorNsfwLevel: currentUser?.isModerator
            ? moderatorNsfwLevel
              ? Number(moderatorNsfwLevel)
              : null
            : undefined,
          tags,
          // publishedAt will be set server-side based on status
          status: args?.status ? args.status : publishNow ? ArticleStatus.Published : undefined,
          scheduledAt,
          coverImage,
          // Only flagged editors see the banner field; the server drops it for everyone else too.
          bannerImage: features.articleTypography ? bannerImage ?? null : undefined,
          lockedProperties: lockedPropertiesRef.current,
          // Same shape as moderatorNsfwLevel above, and for a stronger reason: the server
          // DROPS this field for a non-moderator rather than refusing the save, so a
          // non-mod payload carrying it would be silently ignored. Not sending the key at
          // all keeps the client honest about what it is asking for.
          isOfficial: currentUser?.isModerator ? isOfficial : undefined,
        },
        {
          async onSuccess(result) {
            clearStorage();

            await Promise.all([
              queryUtils.article.getById.invalidate({ id: result.id }),
              queryUtils.article.getScanStatus.invalidate({ id: result.id }),
              queryUtils.article.getUnshownContentImages.invalidate({ id: result.id }),
              queryUtils.article.getInfinite.invalidate(),
            ]);
            await router.push(`/articles/${result.id}`);
          },
          onError(error) {
            showErrorNotification({
              title: 'Failed to save article',
              error: new Error(error.message),
            });
          },
        }
      );
    };

    // Check if publishing or updating published article with embedded images.
    const contentImages = features.articleImageScanning ? extractImagesFromArticle(content) : [];
    const needsImageScanConfirm =
      contentImages.length > 0 && (publishNow || article?.status === ArticleStatus.Published);
    const existingImageUrls = new Set(article?.contentImages?.map((img) => img.url) || []);
    const newImages = needsImageScanConfirm
      ? contentImages.filter((img) => !existingImageUrls.has(img.url))
      : [];
    const requiresImageScanModal = needsImageScanConfirm && newImages.length > 0;

    // After the (optional) override warning confirms, advance to the image
    // scan confirm (if any), or straight to the mutation. Each modal's
    // onConfirm advances to the next gate — never re-enters the outer flow.
    const continueAfterOverrideCheck = () => {
      if (!requiresImageScanModal) {
        performUpsert();
        return;
      }

      openConfirm({
        title: 'Article Image Processing',
        message: (
          <Stack gap="sm">
            <Text>
              Your article contains {newImages.length} new embedded image
              {newImages.length > 1 ? 's' : ''} that need to be scanned for content safety.
            </Text>
            {existingImageUrls.size > 0 && (
              <Text size="sm" c="dimmed">
                ({existingImageUrls.size} existing image{existingImageUrls.size > 1 ? 's' : ''}{' '}
                already processed)
              </Text>
            )}
            <Text>
              This article will be set to <strong>Processing</strong> status while images are being
              scanned. This could take some time, and your article will automatically publish when
              complete.
            </Text>
            <Text size="sm" c="dimmed">
              You&apos;ll receive a notification when your article is published.
            </Text>
          </Stack>
        ),
        labels: { cancel: 'Cancel', confirm: 'Continue' },
        confirmProps: { color: 'blue' },
        onConfirm: () => performUpsert({ status: ArticleStatus.Processing }),
      });
    };

    // Gate 1: moderator-override warning. If absent, fall through to gate 2.
    if (!hasModeratorOverride) {
      continueAfterOverrideCheck();
      return;
    }

    openConfirm({
      title: 'Moderator rating will be re-evaluated',
      message: (
        <Text>
          A moderator previously set this article&apos;s rating manually. Saving will trigger a
          rescan and may reset that rating. Continue?
        </Text>
      ),
      labels: { cancel: 'Cancel', confirm: 'Save and rescan' },
      confirmProps: { color: 'yellow' },
      onConfirm: continueAfterOverrideCheck,
    });
  };

  const submitWithSchedule = (intent: Date | null) => {
    setPublishing(false);
    scheduleIntentRef.current = intent;
    void form.handleSubmit(handleSubmit, () => {
      scheduleIntentRef.current = undefined;
    })();
  };
  const handleSchedule = () =>
    dialogStore.trigger({
      component: SchedulePostModal,
      props: {
        entity: 'article',
        publishedAt: article?.scheduledAt,
        onSubmit: submitWithSchedule,
      },
    });
  const handleCancelSchedule = () => submitWithSchedule(null);

  return (
    <Form form={form} onSubmit={handleSubmit}>
      <ReadOnlyAlert
        message={
          "Civitai is currently in read-only mode and you won't be able to publish or see changes made to this article."
        }
      />
      <ContainerGrid2 gutter="xl">
        <ContainerGrid2.Col span={{ base: 12, md: 8 }}>
          <Stack gap="xl">
            <Group gap={8} wrap="nowrap">
              <BackButton url="/articles" />
              <Title>{article?.id ? 'Editing article' : 'Create an Article'}</Title>
              <FeatureIntroductionHelpButton
                feature="article-create"
                contentSlug={['feature-introduction', 'article-create']}
              />
            </Group>
            <InputText
              name="title"
              label="Title"
              placeholder="e.g.: How to create your own LoRA"
              withAsterisk
            />
            <InputRTE
              name="content"
              label="Content"
              editorSize="xl"
              includeControls={[
                'heading',
                'formatting',
                'list',
                'link',
                'mentions',
                'media',
                'video',
                'polls',
                'colors',
                'timestamp',
                'blurb',
                'imageSize',
                'align',
                'civitaiEmbed',
                'spoiler',
                'markdown',
              ]}
              withAsterisk
              stickyToolbar
            />
          </Stack>
        </ContainerGrid2.Col>
        <ContainerGrid2.Col span={{ base: 12, md: 4 }}>
          <Stack
            style={{
              position: 'sticky',
              top: 'calc(var(--header-height) + var(--mantine-spacing-md))',
            }}
            gap="xl"
          >
            {article?.id && article.status === ArticleStatus.Processing && (
              <ArticleScanStatus
                articleId={article.id}
                onComplete={() => queryUtils.article.getById.invalidate({ id: article.id })}
              />
            )}
            {article?.id && article.user?.id === currentUser?.id && (
              <ArticleUnshownImagesAlert articleId={article.id} />
            )}
            <ActionButtons
              article={article}
              currentContent={content as string}
              saveButtonProps={{
                loading: upsertArticleMutation.isPending && !publishing,
                disabled: upsertArticleMutation.isPending || !features.canWrite,
                onClick: () => setPublishing(false),
              }}
              publishButtonProps={{
                loading: upsertArticleMutation.isPending && publishing,
                disabled: upsertArticleMutation.isPending || !features.canWrite,
                onClick: () => setPublishing(true),
              }}
              scheduleProps={
                features.articleScheduling
                  ? {
                      disabled: upsertArticleMutation.isPending || !features.canWrite,
                      onSchedule: handleSchedule,
                      onCancelSchedule: handleCancelSchedule,
                    }
                  : undefined
              }
              className="hidden @sm:flex"
            />
            {eventCard && <ArticleEditEventCard {...eventCard} />}
            <InputSelect
              name="userNsfwLevel"
              data={browsingLevelSelectOptions}
              label={
                <Group gap={4} wrap="nowrap">
                  Maturity Level
                  <LegacyActionIcon
                    radius="xl"
                    size="xs"
                    variant="outline"
                    color="gray"
                    onClick={openBrowsingLevelGuide}
                  >
                    <IconQuestionMark size={18} />
                  </LegacyActionIcon>
                  <ContentPolicyLink size="xs" variant="text" c="dimmed" td="underline" />
                </Group>
              }
              description="Your preferred rating. The final rating is the max of your choice, cover and content images, text moderation, and any actioned NSFW reports. Updates automatically when those signals change."
            />
            {currentUser?.isModerator && (
              <InputSelect
                name="moderatorNsfwLevel"
                data={moderatorNsfwLevelSelectOptions}
                label={
                  <Group gap={4} wrap="nowrap">
                    <Text span fw={600}>
                      Moderator Override
                    </Text>
                    <Text span c="dimmed" size="xs">
                      (mod-only)
                    </Text>
                  </Group>
                }
                description="Pin the article to a specific rating regardless of scans, user preference, or reports. Select Auto to clear the override and return to content-derived rating."
              />
            )}
            {article?.moderatorNsfwLevel != null &&
              browsingLevelLabels[
                article.moderatorNsfwLevel as keyof typeof browsingLevelLabels
              ] && (
                <Alert color="blue" py="xs">
                  <Text size="xs">
                    A moderator has set this article&apos;s rating to{' '}
                    <Text span fw={600}>
                      {
                        browsingLevelLabels[
                          article.moderatorNsfwLevel as keyof typeof browsingLevelLabels
                        ]
                      }
                    </Text>
                    . Your preferred rating is saved and will apply again if the override is
                    cleared.
                  </Text>
                </Alert>
              )}
            {article?.moderatorNsfwLevel == null &&
              article?.nsfwLevel != null &&
              article.nsfwLevel > (article.userNsfwLevel ?? 0) &&
              browsingLevelLabels[article.nsfwLevel as keyof typeof browsingLevelLabels] && (
                <Alert color="yellow" py="xs">
                  <Text size="xs">
                    This article is currently rated{' '}
                    <Text span fw={600}>
                      {browsingLevelLabels[article.nsfwLevel as keyof typeof browsingLevelLabels]}
                    </Text>{' '}
                    because an image, text-moderation scan, or an actioned NSFW report raised it
                    above your preference
                    {article.userNsfwLevel &&
                    browsingLevelLabels[
                      article.userNsfwLevel as keyof typeof browsingLevelLabels
                    ] ? (
                      <>
                        {' '}
                        of{' '}
                        <Text span fw={600}>
                          {
                            browsingLevelLabels[
                              article.userNsfwLevel as keyof typeof browsingLevelLabels
                            ]
                          }
                        </Text>
                      </>
                    ) : null}
                    . Your selection is saved and will apply again if those signals clear.
                  </Text>
                </Alert>
              )}
            <InputSimpleImageUpload
              name="coverImage"
              label="Cover Image"
              description={
                features.articleTypography
                  ? 'Portrait 7:9, e.g. 1400 x 1800. Cards crop it from the top. Optional if you add a banner.'
                  : 'Portrait 7:9, e.g. 1400 x 1800. Cards crop it from the top; keep the subject near the top center.'
              }
              cardCrop={aspectRatioMap.portrait}
              previewWidth={constants.article.coverImageWidth}
              ratingClickable
              withAsterisk={!features.articleTypography}
            />
            <MatureRestrictedBadge
              restricted={isSavedRestricted(article?.coverImage, watchedCover)}
            />
            {features.articleTypography && (
              <ReframeButton
                source={watchedCover}
                target="banner"
                onKeep={(image) => form.setValue('bannerImage', image, { shouldDirty: true })}
              />
            )}
            {features.articleTypography && (
              <InputSimpleImageUpload
                name="bannerImage"
                label="Banner Image"
                description="Optional. Wide 4:1, e.g. 2400 x 600, across the top of your article. Cards use it when there is no cover."
                aspectRatio={
                  constants.article.bannerImageHeight / constants.article.bannerImageWidth
                }
                ratingClickable
              />
            )}
            {features.articleTypography && (
              <MatureRestrictedBadge
                restricted={isSavedRestricted(article?.bannerImage, watchedBanner)}
              />
            )}
            {features.articleTypography && (
              <ReframeButton
                source={watchedBanner}
                target="cover"
                onKeep={(image) => form.setValue('coverImage', image, { shouldDirty: true })}
              />
            )}
            <InputSelect
              name="categoryId"
              label={
                <Group gap={4} wrap="nowrap">
                  <Input.Label required>Category</Input.Label>
                  <InfoPopover type="hover" size="xs" iconProps={{ size: 14 }}>
                    <Text>
                      Categories determine what kind of article you&apos;re making. Selecting a
                      category that&apos;s the closest match to your subject helps users find your
                      article
                    </Text>
                  </InfoPopover>
                </Group>
              }
              placeholder="Select a category"
              data={categories}
              nothingFoundMessage="Nothing found"
              loading={loadingCategories}
            />
            <InputTags
              name="tags"
              label={
                <Group gap={4} wrap="nowrap">
                  <Input.Label>Tags</Input.Label>
                  <InfoPopover type="hover" size="xs" iconProps={{ size: 14 }}>
                    <Text>
                      Tags are how users filter content on the site. It&apos;s important to
                      correctly tag your content so it can be found by interested users
                    </Text>
                  </InfoPopover>
                </Group>
              }
              target={[TagTarget.Article]}
              filter={(tag) =>
                data && tag.name ? !data.items.map((cat) => cat.name).includes(tag.name) : true
              }
            />
            <InputMultiFileUpload
              name="attachments"
              label={
                <Group gap={4} wrap="nowrap">
                  <Input.Label>Attachments</Input.Label>
                  <InfoPopover type="hover" size="xs" iconProps={{ size: 14 }}>
                    <Text>
                      Attachments may be additional context for your article, training data, or
                      larger files that don&apos;t make sense to post as a model
                    </Text>
                  </InfoPopover>
                </Group>
              }
              dropzoneProps={{
                maxSize: 30 * 1024 ** 2, // 30MB
                maxFiles: 10,
                accept: {
                  'application/pdf': ['.pdf'],
                  'application/zip': ['.zip'],
                  'application/json': ['.json'],
                  'application/x-yaml': ['.yaml', '.yml'],
                  'text/plain': ['.txt'],
                  'text/markdown': ['.md'],
                  'text/x-python-script': ['.py'],
                },
              }}
              renderItem={(file, onRemove) => (
                <Paper key={file.id} radius="sm" p={0} w="100%">
                  <Group justify="space-between">
                    {article && file.id ? (
                      <Anchor href={`/api/download/attachments/${file.id}`} lineClamp={1} download>
                        {file.name}
                      </Anchor>
                    ) : (
                      <Text size="sm" fw={500} lineClamp={1}>
                        {file.name}
                      </Text>
                    )}
                    <Tooltip label="Remove">
                      <LegacyActionIcon
                        size="sm"
                        color="red"
                        variant="transparent"
                        onClick={onRemove}
                      >
                        <IconTrash />
                      </LegacyActionIcon>
                    </Tooltip>
                  </Group>
                </Paper>
              )}
            />
            <UploadNotice className="-mt-2" />
            {currentUser?.isModerator && (
              <Paper radius="md" p="xl" withBorder>
                <Stack gap="md">
                  <InputSwitch
                    name="isOfficial"
                    label="Official Civitai article"
                    description="Shows the Official badge on the card and the article page. Moderators only."
                  />
                  <InputMultiSelect
                    name="lockedProperties"
                    label="Locked properties"
                    data={lockableProperties}
                  />
                </Stack>
              </Paper>
            )}
            <ActionButtons
              article={article}
              currentContent={content as string}
              saveButtonProps={{
                loading: upsertArticleMutation.isPending && !publishing,
                disabled: upsertArticleMutation.isPending || !features.canWrite,
                onClick: () => setPublishing(false),
              }}
              publishButtonProps={{
                loading: upsertArticleMutation.isPending && publishing,
                disabled: upsertArticleMutation.isPending || !features.canWrite,
                onClick: () => setPublishing(true),
              }}
              scheduleProps={
                features.articleScheduling
                  ? {
                      disabled: upsertArticleMutation.isPending || !features.canWrite,
                      onSchedule: handleSchedule,
                      onCancelSchedule: handleCancelSchedule,
                    }
                  : undefined
              }
              className="@sm:hidden"
            />
          </Stack>
        </ContainerGrid2.Col>
      </ContainerGrid2>
    </Form>
  );
}

type Props = { article?: ArticleGetById };

function ActionButtons({
  article,
  currentContent,
  saveButtonProps,
  publishButtonProps,
  scheduleProps,
  ...stackProps
}: ActionButtonProps) {
  // Get scan status for articles in Processing state
  const { status: scanStatus } = useArticleScanStatus({
    articleId: article?.id ?? 0,
    enabled: !!article?.id && article.status === ArticleStatus.Processing,
  });

  // Extract images from current editor content (memoized to avoid re-parsing on every render)
  const currentContentUrls = useMemo(() => {
    if (!currentContent) return new Set<string>();
    const images = extractImagesFromArticle(currentContent ?? '');
    return new Set(images.map((img) => img.url));
  }, [currentContent]);

  // Check if problematic images are STILL in current content (memoized)
  const hasProblematicImages = useMemo(() => {
    if (!scanStatus || (scanStatus.blocked === 0 && scanStatus.error === 0)) {
      return false;
    }

    const problematicImages = [
      ...(scanStatus.images?.blocked || []),
      ...(scanStatus.images?.error || []),
    ];

    // A blocked image sent without its url cannot be matched to the content, so it holds the
    // publish until a save drops it from the scan.
    return problematicImages.some((img) => img.url === null || currentContentUrls.has(img.url));
  }, [scanStatus, currentContentUrls]);

  const publishDisabled = publishButtonProps.disabled || hasProblematicImages;

  // Memoize tooltip label to avoid string concatenation on every render
  const publishTooltipLabel = useMemo(() => {
    if (!hasProblematicImages || !scanStatus) return undefined;

    const parts: string[] = [];
    if (scanStatus.blocked > 0) {
      parts.push(`${scanStatus.blocked} image(s) blocked (policy violation)`);
    }
    if (scanStatus.error > 0) {
      parts.push(`${scanStatus.error} image(s) failed to scan`);
    }

    return `Cannot publish: ${parts.join(' and ')}. Please remove or replace these images.`;
  }, [hasProblematicImages, scanStatus]);

  return (
    <Stack {...stackProps} gap={8}>
      {article?.publishedAt ? (
        <Tooltip
          label={publishTooltipLabel}
          disabled={!hasProblematicImages || article.status === ArticleStatus.Published}
          {...tooltipProps}
        >
          <Button
            {...(article.status !== ArticleStatus.Published ? publishButtonProps : saveButtonProps)}
            disabled={
              article.status !== ArticleStatus.Published
                ? publishDisabled
                : saveButtonProps.disabled
            }
            type="submit"
            fullWidth
          >
            {article.status !== ArticleStatus.Published ? 'Publish' : 'Save'}
          </Button>
        </Tooltip>
      ) : (
        <>
          <Button {...saveButtonProps} type="submit" variant="default" fullWidth>
            Save Draft
          </Button>
          <Tooltip label={publishTooltipLabel} disabled={!hasProblematicImages} {...tooltipProps}>
            <Button {...publishButtonProps} disabled={publishDisabled} type="submit" fullWidth>
              {article?.scheduledAt ? 'Publish now' : 'Publish'}
            </Button>
          </Tooltip>
          {scheduleProps && (
            <Button
              variant="light"
              type="button"
              fullWidth
              disabled={scheduleProps.disabled || hasProblematicImages}
              onClick={scheduleProps.onSchedule}
            >
              {article?.scheduledAt ? 'Reschedule' : 'Schedule'}
            </Button>
          )}
        </>
      )}
      {article?.id &&
        (article.status === ArticleStatus.Draft ||
          article.status === ArticleStatus.Unpublished) && (
          <Button
            variant="default"
            type="button"
            fullWidth
            leftSection={<IconLink size={16} />}
            onClick={() => openArticleShareDraftModal(article.id)}
          >
            Share draft
          </Button>
        )}
      {article?.publishedAt ? (
        <Text size="xs" c="dimmed">
          Published at {formatDate(article.publishedAt)}
        </Text>
      ) : article?.scheduledAt ? (
        <Text size="xs" c="dimmed">
          Scheduled to publish {formatDate(article.scheduledAt, 'lll')} your time (
          {formatDate(article.scheduledAt, 'MMM D, HH:mm', true)} UTC).{' '}
          {scheduleProps && (
            <Anchor
              component="button"
              type="button"
              size="xs"
              disabled={scheduleProps.disabled}
              onClick={scheduleProps.onCancelSchedule}
            >
              Cancel schedule
            </Anchor>
          )}
        </Text>
      ) : (
        <Text size="xs" c="dimmed">
          Your article is currently{' '}
          <Tooltip
            label="Click the publish button to make your article public to share with the Civitai community for comments and reactions."
            {...tooltipProps}
          >
            <Text td="underline" span inherit>
              hidden
            </Text>
          </Tooltip>
        </Text>
      )}
    </Stack>
  );
}

type FormButtonProps = Pick<ButtonProps, 'disabled' | 'loading'> & {
  onClick: React.MouseEventHandler<HTMLButtonElement>;
};

type ActionButtonProps = StackProps & {
  saveButtonProps: FormButtonProps;
  publishButtonProps: FormButtonProps;
  scheduleProps?: { disabled: boolean; onSchedule: () => void; onCancelSchedule: () => void };
  article?: ArticleGetById;
  currentContent?: string;
};

/** Only beside a saved image: the source must be an Image row the server can check. */
function ReframeButton({
  source,
  target,
  onKeep,
}: {
  source?: { id?: number; url: string; nsfwLevel?: number | null } | null;
  target: ArticleReframeTarget;
  onKeep: (image: ImageSchema) => void;
}) {
  const id = source?.id;
  if (!source || !id) return null;
  const refusal = getReframeRefusal(target, source);
  if (refusal)
    return (
      <Text size="xs" c="dimmed" ta="right" mt={-8}>
        {refusal}
      </Text>
    );
  return (
    <Group justify="flex-end" mt={-8}>
      <Button
        size="compact-sm"
        variant="light"
        leftSection={<IconSparkles size={14} />}
        onClick={() => openArticleReframeModal({ source: { id, url: source.url }, target, onKeep })}
      >
        Generate {target} from this image
      </Button>
    </Group>
  );
}
