import { Badge, Text } from '@mantine/core';
import { memo, useMemo } from 'react';
import { IconBolt, IconBookmark, IconDownload, IconMessageCircle2 } from '@tabler/icons-react';
import clsx from 'clsx';
import {
  InteractiveTipBuzzButton,
  useBuzzTippingStore,
} from '~/components/Buzz/InteractiveTipBuzzButton';
import cardClasses from '~/components/Cards/Cards.module.css';
import HoverActionButton from '~/components/Cards/components/HoverActionButton';
import { RemixButton } from '~/components/Cards/components/RemixButton';
import { useModelCardContext, useModelSaleBadge } from '~/components/Cards/ModelCardContext';
import { ModelCardChips } from '~/components/Cards/ModelCardChips';
import { ModelCardContextMenu } from '~/components/Cards/ModelCardContextMenu';
import { getCardBaseModels, getModelRecency } from '~/components/Cards/model-card.utils';
import { AspectRatioImageCard } from '~/components/CardTemplates/AspectRatioImageCard';
import { CivitaiLinkManageButton } from '~/components/CivitaiLink/CivitaiLinkManageButton';
import { useElementInView } from '~/components/IntersectionObserver/ElementInView';
import { AnimatedCount, Metrics } from '~/components/Metrics';
import { HiddenMetricNotice } from '~/components/Model/HiddenMetricNotice';
import type { UseQueryModelReturn } from '~/components/Model/model.utils';
import type { HiddenModelMetrics } from '~/server/utils/model-metric-privacy';
import { ThumbsUpIcon } from '~/components/ThumbsIcon/ThumbsIcon';
import { UserAvatarSimple } from '~/components/UserAvatar/UserAvatarSimple';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useEngagedModelMembership } from '~/hooks/useEngagedModelMembership';
import { Availability, ModelModifier } from '~/shared/utils/prisma/enums';
import { getModelUrl } from '~/utils/string-helpers';
import { useShowsSfwFace } from '~/hooks/useShowsSfwFace';
import { isNonCommercialBaseModel } from '@civitai/shared/basemodel2';
import { pickCoverImageId } from '~/shared/utils/model-sfw-face';

export const ModelCard = memo(function ModelCard({
  data,
  linkVersionId,
  compact,
  priority,
  sponsored,
}: Props) {
  return (
    <ModelCardContent
      data={data}
      linkVersionId={linkVersionId}
      compact={compact}
      priority={priority}
      sponsored={sponsored}
    />
  );
});

function ModelCardContent({ data, linkVersionId, compact, priority, sponsored }: Props) {
  const currentUser = useCurrentUser();

  const { isNew, isUpdated } = getModelRecency(data);
  const isEarlyAccess = data.earlyAccessDeadline && data.earlyAccessDeadline > new Date();
  // Any live gate. `isEarlyAccess` stays a client-side deadline check because a search document can
  // be 15 minutes stale; this flag covers the gates with no deadline to check — permanent ones, and
  // timed ones whose end date was never materialized.
  const isPaidAccess = !!data.hasActivePaidAccess;
  const isArchived = data.mode === ModelModifier.Archived;

  const isPOI = data.poi;
  // Ensures we don't show both flags for the most part. But it makes sense something can be both.
  const isMinor = data.minor;
  const isNSFW = data.nsfw;
  const isPrivate = data.availability === Availability.Private;

  const modFlagLabels: string[] = [];
  if (currentUser?.isModerator) {
    if (isPOI) modFlagLabels.push('POI');
    if (isMinor) modFlagLabels.push('Minor');
    if (isNSFW) modFlagLabels.push('NSFW');
  }

  const { useModelVersionRedirect, activeBaseModels, salesByModelId, hasSaleProvider } =
    useModelCardContext();
  // Absent until the batched lookup lands, so the badge appears a beat after the card — deliberate: a
  // sale is worth an extra request, not a slower feed.
  // The feed passes a map down; surfaces that cannot ask for their own. `hasSaleProvider` is set by the
  // provider itself, so a card does not fire its own query during the render before the map resolves —
  // reading `!!salesByModelId` fired every card once on first paint and the requests were already gone
  // by the time the flag flipped.
  const ownSale = useModelSaleBadge(data.id, !!hasSaleProvider);
  // A non-commercial base can't be bought, so a sale or price hint would advertise nothing.
  const isNonCommercial = isNonCommercialBaseModel(data.version.baseModel);
  const sale = isNonCommercial ? undefined : salesByModelId?.[data.id] ?? ownSale;

  const showSfwFace = useShowsSfwFace();
  // Search hits carry both names; feed items arrive resolved.
  const modelName = (showSfwFace && (data as { sfwName?: string | null }).sfwName) || data.name;

  const cardBaseModels = getCardBaseModels(
    data as Parameters<typeof getCardBaseModels>[0],
    activeBaseModels
  );
  // In search, data.version is the primary version; data.versions[] carries all of
  // them, so link to the version that matched the active base-model filter. The feed
  // has no versions[] (data.version is already the matched one), so it falls back.
  const targetVersionId =
    (activeBaseModels?.length
      ? (data as { versions?: { id: number; baseModel: string }[] }).versions?.find((v) =>
          activeBaseModels.includes(v.baseModel)
        )?.id
      : undefined) ?? data.version.id;
  const href = useMemo(
    () =>
      getModelUrl({
        modelId: data.id,
        modelName,
        modelVersionId: linkVersionId ?? (useModelVersionRedirect ? targetVersionId : null),
      }),
    [data.id, modelName, targetVersionId, useModelVersionRedirect, linkVersionId]
  );

  // The search doc carries images for the newest version of each base model, but
  // images[0] is always the latest version's cover — show the matched version's
  // cover instead when a base-model filter is active. The feed type omits
  // modelVersionId (its images are already the matched version's), so it falls back.
  const coverId = activeBaseModels?.length
    ? null
    : pickCoverImageId(
        data as {
          hasSfwFace?: boolean;
          nsfw?: boolean;
          coverImageId?: number;
          sfwCoverImageId?: number;
        },
        showSfwFace
      );
  const image =
    (coverId ? data.images.find((i) => i.id === coverId) : undefined) ??
    (activeBaseModels?.length
      ? data.images.find(
          (i) => (i as { modelVersionId?: number }).modelVersionId === targetVersionId
        )
      : undefined) ??
    data.images[0];

  const coverCredit =
    image && 'authorUsername' in image && typeof image.authorUsername === 'string'
      ? image.authorUsername
      : null;

  return (
    <AspectRatioImageCard
      impression={{ entityType: 'Model', entityId: data.id }}
      href={href}
      cosmetic={data.cosmetic?.data}
      eventDecoration={data.eventDecoration?.data}
      eventDecorationOn={{ entityType: 'Model', entityId: data.id }}
      contentType="model"
      contentId={data.id}
      image={image}
      alt={modelName}
      onSite={!!data.version.trainingStatus}
      isRemix={!!image?.remixOfId}
      priority={priority}
      header={
        <div className="flex w-full items-start justify-between">
          <ModelCardChips
            sponsored={sponsored}
            modFlagLabels={modFlagLabels}
            isPrivate={isPrivate}
            type={data.type}
            baseModel={data.version.baseModel}
            baseModels={cardBaseModels}
            sale={sale}
            isNew={isNew}
            isUpdated={isUpdated}
            isEarlyAccess={!!isEarlyAccess}
            isPaidAccess={isPaidAccess}
            isNonCommercial={isNonCommercial}
            isArchived={isArchived}
            href={href}
          />
          <div className="flex flex-col items-center gap-2">
            <ModelCardContextMenu data={data} />
            <RemixButton id={data.version.id} canGenerate={data.canGenerate} />

            <CivitaiLinkManageButton
              modelId={data.id}
              modelName={modelName}
              modelType={data.type}
              hashes={data.hashes}
              noTooltip
              iconSize={16}
            >
              {({ color, onClick, icon, label }) => (
                <HoverActionButton
                  onClick={onClick}
                  label={label}
                  size={30}
                  color={color}
                  variant="filled"
                  keepIconOnHover
                >
                  {icon}
                </HoverActionButton>
              )}
            </CivitaiLinkManageButton>
          </div>
        </div>
      }
      footer={
        <div className="flex w-full flex-col items-start gap-1">
          <UserAvatarSimple {...data.user} />
          <Text
            className={cardClasses.dropShadow}
            size={compact ? 'md' : 'xl'}
            fw={700}
            lineClamp={compact ? 2 : 3}
            lh={1.2}
          >
            {modelName}
          </Text>
          {coverCredit && (
            <Text className={cardClasses.dropShadow} size="xs" c="white" lineClamp={1}>
              Cover image by {coverCredit}
            </Text>
          )}
          {data.rank && <ModelCardStats data={data} compact={compact} />}
        </div>
      }
    />
  );
}

/**
 * Gated live-metrics render for the ModelCard footer stats. Lives inside the
 * AspectRatioCard's ElementInView subtree so it can read visibility context
 * and pass `useLive` into Metrics. Only subscribes + renders live values when
 * the card is visible; matches the old `MetricSubscriptionProvider` gating.
 */
function ModelCardStats({ data, compact }: Pick<Props, 'data' | 'compact'>) {
  const iconSize = compact ? 12 : 14;
  const statFz = compact ? 11 : undefined;
  const inView = useElementInView();
  const tippedAmount = useBuzzTippingStore({ entityType: 'Model', entityId: data.id });
  const { isEngaged } = useEngagedModelMembership(data.id);
  const hasReview = isEngaged('Recommended');
  const isPOI = data.poi;
  const hiddenMetrics = (data as { hiddenMetrics?: HiddenModelMetrics }).hiddenMetrics;

  const baseMetrics = useMemo(
    () => ({
      downloadCount: data.rank?.downloadCount ?? 0,
      collectedCount: data.rank?.collectedCount ?? 0,
      commentCount: data.rank?.commentCount ?? 0,
      tippedAmountCount: data.rank?.tippedAmountCount ?? 0,
      thumbsUpCount: data.rank?.thumbsUpCount ?? 0,
      thumbsDownCount: data.rank?.thumbsDownCount ?? 0,
    }),
    [data.rank]
  );

  return (
    <Metrics entityType="Model" entityId={data.id} initial={baseMetrics} useLive={inView !== false}>
      {(m) => {
        const totalCount = m.thumbsUpCount + m.thumbsDownCount;
        const positiveRating = totalCount > 0 ? m.thumbsUpCount / totalCount : 0;
        return (
          <div className="flex flex-wrap items-center justify-between gap-1">
            {(!!m.downloadCount || !!m.collectedCount || !!m.tippedAmountCount) && (
              <Badge
                className={clsx(cardClasses.statChip, cardClasses.chip)}
                classNames={{ label: clsx('flex flex-nowrap', compact ? 'gap-1.5' : 'gap-2') }}
                variant="light"
                radius="xl"
              >
                <div className="flex items-center gap-0.5">
                  <IconDownload size={iconSize} strokeWidth={2.5} />
                  <Text size="xs" fz={statFz} lh={1} fw="bold">
                    {hiddenMetrics?.downloads ? (
                      <HiddenMetricNotice size={12} />
                    ) : (
                      <AnimatedCount value={m.downloadCount} />
                    )}
                  </Text>
                </div>
                <div className="flex items-center gap-0.5">
                  <IconBookmark size={iconSize} strokeWidth={2.5} />
                  <Text size="xs" fz={statFz} lh={1} fw="bold">
                    <AnimatedCount value={m.collectedCount} />
                  </Text>
                </div>
                <div className="flex items-center gap-0.5">
                  <IconMessageCircle2 size={iconSize} strokeWidth={2.5} />
                  <Text size="xs" fz={statFz} lh={1} fw="bold">
                    <AnimatedCount value={m.commentCount} />
                  </Text>
                </div>
                {!isPOI && (
                  <InteractiveTipBuzzButton
                    toUserId={data.user.id}
                    entityType={'Model'}
                    entityId={data.id}
                  >
                    <div className="flex items-center gap-0.5">
                      <IconBolt size={iconSize} strokeWidth={2.5} />
                      <Text size="xs" fz={statFz} lh={1} fw="bold">
                        {hiddenMetrics?.buzz ? (
                          <HiddenMetricNotice size={12} />
                        ) : (
                          <AnimatedCount value={m.tippedAmountCount + tippedAmount} />
                        )}
                      </Text>
                    </div>
                  </InteractiveTipBuzzButton>
                )}
              </Badge>
            )}
            {!data.locked && !!m.thumbsUpCount && (
              <Badge
                className={clsx(cardClasses.statChip, cardClasses.chip)}
                pl={6}
                pr={8}
                data-reviewed={hasReview}
                radius="xl"
                title={`${Math.round(positiveRating * 100)}% of reviews are positive`}
                classNames={{ label: 'gap-2 flex items-center' }}
              >
                <Text c={hasReview ? 'success.5' : 'yellow.8'} mt={2} lh={1} span>
                  <ThumbsUpIcon size={compact ? 16 : 20} filled={hasReview} strokeWidth={2.5} />
                </Text>
                <Text fz={compact ? 14 : 16} fw={500} lh={1} span>
                  <AnimatedCount value={m.thumbsUpCount} />
                </Text>
              </Badge>
            )}
          </div>
        );
      }}
    </Metrics>
  );
}

type Props = {
  data: UseQueryModelReturn[number];
  forceInView?: boolean;
  /** Links to this version instead of the model; set by article embeds of a version URL. */
  linkVersionId?: number;
  /** A smaller title and stat row, for cards narrower than the feed's (the /models landing rows). */
  compact?: boolean;
  /** In the feed's first row; see `AspectRatioImageCard`. */
  priority?: boolean;
  sponsored?: boolean;
};
