import { Anchor, Badge, Button, Group, Loader, Stack, Text, Title } from '@mantine/core';
import type { ComponentProps } from 'react';
import { useMemo, useState } from 'react';
import { CosmeticPreview } from '~/components/CosmeticShop/CosmeticPreview';
import { CosmeticOffsetInputs } from '~/components/Cosmetics/CosmeticOffsetInputs';
import { MysteryPackReviewPanel } from '~/components/CreatorShop/MysteryPack/MysteryPackReviewPanel';
import { PackContentsPanel } from '~/components/CreatorShop/Pack/PackContentsPanel';
import { PackCoverTiles } from '~/components/CreatorShop/Pack/PackCoverTiles';
import { PriorReviewCard } from '~/components/CreatorShop/PriorReviewCard';
import { ReviewFacts } from '~/components/CreatorShop/Review/ReviewFacts';
import { ReviewMoreDetails } from '~/components/CreatorShop/Review/ReviewMoreDetails';
import {
  itemTypeLabel,
  reviewKindOf,
  statusMeta,
  type ReviewQueueItem,
} from '~/components/CreatorShop/Review/review.constants';
import { priorReviewFromHistory } from '~/components/CreatorShop/review-history';
import { ShopItemEventTagsPanel } from '~/components/CreatorShop/ShopItemEventTagsPanel';
import { SimilarArtworkCard } from '~/components/CreatorShop/SimilarArtworkCard';
import { EdgeMedia } from '~/components/EdgeMedia/EdgeMedia';
import { NextLink } from '~/components/NextLink/NextLink';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import type { CosmeticShopItemMeta } from '~/server/schema/cosmetic-shop.schema';
import type { CosmeticOffsets } from '~/server/schema/creator-shop.schema';
import { MODERATOR_OFFSET_LIMIT } from '~/server/schema/creator-shop.schema';
import { CosmeticShopItemStatus } from '~/shared/utils/prisma/enums';
import { daysFromNow } from '~/utils/date-helpers';
import { showErrorNotification } from '~/utils/notifications';
import { trpc } from '~/utils/trpc';
import type { RouterOutput } from '~/types/router';

type PreviewCosmetic = ComponentProps<typeof CosmeticPreview>['cosmetic'];
type MysteryReviewQuery = {
  data?: RouterOutput['creatorShop']['getMysteryPackReview'];
  isError: boolean;
  error: { message: string } | null;
};

const ZERO_OFFSETS: CosmeticOffsets = { top: 0, right: 0, bottom: 0, left: 0 };
const artUrl = (data: unknown) => (data as { url?: string } | null)?.url ?? null;

export function ReviewPane({
  item,
  mysteryReview,
  usernameOf,
}: {
  item: ReviewQueueItem;
  mysteryReview: MysteryReviewQuery;
  usernameOf: (userId: number) => string;
}) {
  const features = useFeatureFlags();
  const queryUtils = trpc.useUtils();
  const kind = reviewKindOf(item);
  const meta = (item.meta ?? {}) as CosmeticShopItemMeta;
  const status = statusMeta(item.status);
  const submitter = item.cosmetic?.creator ?? item.addedBy ?? null;
  const isPack = kind === 'pack' || kind === 'mysteryPack';
  // The verdict the item stopped carrying the moment the creator edited it.
  const priorReview =
    item.status === CosmeticShopItemStatus.PendingReview
      ? priorReviewFromHistory(meta.history)
      : null;

  const storedOffsets =
    (item.cosmetic?.data as { offsets?: CosmeticOffsets } | null)?.offsets ?? null;
  const [modOffsets, setModOffsets] = useState<CosmeticOffsets>(storedOffsets ?? ZERO_OFFSETS);
  const normalizedOffsets = Object.values(modOffsets).some((v) => v !== 0) ? modOffsets : null;
  const fitChanged =
    kind === 'frame' && JSON.stringify(normalizedOffsets) !== JSON.stringify(storedOffsets);
  // Mods may adjust fit at any point, even post-publish; only archived items are locked server-side.
  const fitEditable = kind === 'frame' && item.status !== CosmeticShopItemStatus.Archived;

  const previewCosmetic = useMemo(() => {
    if (!item.cosmetic) return null;
    if (kind !== 'frame') return item.cosmetic as unknown as PreviewCosmetic;
    const { offsets: _stored, ...rest } = (item.cosmetic.data ?? {}) as Record<string, unknown>;
    return {
      ...item.cosmetic,
      data: normalizedOffsets ? { ...rest, offsets: normalizedOffsets } : rest,
    } as unknown as PreviewCosmetic;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item, kind, JSON.stringify(normalizedOffsets)]);

  const saveFit = trpc.creatorShop.updateItem.useMutation({
    async onSuccess() {
      await queryUtils.creatorShop.getReviewQueue.invalidate();
    },
    onError: (error) =>
      showErrorNotification({ title: 'Failed to save fit', error: new Error(error.message) }),
  });

  // Lazy, per selection: the lookup reads every fingerprinted cosmetic.
  const similarQuery = trpc.creatorShop.getSimilarCosmetics.useQuery(
    { cosmeticId: item.cosmetic?.id as number },
    {
      enabled: !!features.cosmeticSimilarity && !!item.cosmetic?.id,
      // The repo default `staleTime: Infinity` would freeze the "not fingerprinted yet, check back
      // in about 15 minutes" answer for the session, and it has to re-run after an artwork swap.
      staleTime: 0,
      refetchOnMount: 'always',
    }
  );

  return (
    <Stack gap="md" px="lg" pt="md" pb="lg">
      <Stack gap={4}>
        <Group gap={8} align="center" wrap="wrap">
          <Title order={2} className="text-xl">
            {item.title}
          </Title>
          <Badge variant="light" color="gray" radius="xl">
            {itemTypeLabel(item)}
          </Badge>
          <Badge variant="light" radius="xl" color={status.color}>
            {status.label}
          </Badge>
          <span className="flex-1" />
          <Text size="sm" c="dimmed">
            Item #{item.id}
          </Text>
        </Group>
        <Group gap={10} align="center" wrap="wrap">
          <Text size="sm" c="dimmed">
            {submitter?.username ? (
              <Anchor component={NextLink} href={`/user/${submitter.username}`} target="_blank">
                @{submitter.username}
              </Anchor>
            ) : (
              'unknown'
            )}{' '}
            · submitted {daysFromNow(item.createdAt)}
          </Text>
        </Group>
      </Stack>

      {!!priorReview && <PriorReviewCard prior={priorReview} usernameOf={usernameOf} />}

      {kind === 'mysteryPack' &&
        (mysteryReview.data ? (
          <MysteryPackReviewPanel review={mysteryReview.data} />
        ) : mysteryReview.isError ? (
          <Text size="sm" c="red">
            Couldn&apos;t load this mystery pack: {mysteryReview.error?.message}
          </Text>
        ) : (
          <Loader size="sm" />
        ))}

      <div className="flex flex-wrap items-start gap-6">
        <Stack gap={10} className="w-[340px] max-w-full">
          <div className="flex h-[300px] items-center justify-center overflow-hidden rounded-lg border border-gray-3 bg-dark-8 dark:border-dark-4">
            {artUrl(item.cosmetic?.data) ? (
              <EdgeMedia
                src={artUrl(item.cosmetic?.data)!}
                // Sticker art is capped at 512px, so the original is no bigger than the resize.
                {...(kind === 'sticker' ? { original: true } : { width: 340, optimized: true })}
                alt={item.title}
                className="max-h-[280px] max-w-[85%] object-contain"
              />
            ) : meta.coverUrl ? (
              <EdgeMedia
                src={meta.coverUrl}
                width={340}
                alt={item.title}
                className="max-h-[280px] max-w-[85%] object-contain"
                optimized
              />
            ) : isPack ? (
              <PackCoverTiles tiles={meta.coverTiles ?? []} size={240} fallbackIcon />
            ) : (
              <Text size="sm" c="dimmed">
                No artwork
              </Text>
            )}
          </div>
          {!!previewCosmetic && (
            <CosmeticPreview cosmetic={previewCosmetic} hideHeader sidebarSizingGuide />
          )}
          {kind === 'frame' && (
            <Stack gap={6}>
              <Text size="sm" fw={700}>
                Fit adjustment
              </Text>
              <CosmeticOffsetInputs
                size="xs"
                value={modOffsets}
                onChange={(side, px) => setModOffsets((prev) => ({ ...prev, [side]: px }))}
                limit={MODERATOR_OFFSET_LIMIT}
                disabled={!fitEditable}
              />
              {fitEditable ? (
                <Button
                  size="compact-sm"
                  disabled={!fitChanged}
                  loading={saveFit.isPending}
                  onClick={() => saveFit.mutate({ id: item.id, offsets: normalizedOffsets })}
                >
                  Save fit
                </Button>
              ) : (
                <Text size="xs" c="dimmed">
                  Archived items cannot be adjusted.
                </Text>
              )}
            </Stack>
          )}
        </Stack>

        <Stack gap="md" className="min-w-0 flex-[1_1_300px]">
          <ReviewFacts item={item} />
          {item.status !== CosmeticShopItemStatus.Archived && kind !== 'mysteryPack' && (
            <ShopItemEventTagsPanel shopItemId={item.id} />
          )}
          {kind === 'pack' && <PackContentsPanel shopItemId={item.id} />}
          {!isPack && features.cosmeticSimilarity && (
            <SimilarArtworkCard
              result={similarQuery.data}
              isLoading={similarQuery.isLoading}
              isError={similarQuery.isError}
            />
          )}
        </Stack>
      </div>

      <ReviewMoreDetails item={item} usernameOf={usernameOf} />
    </Stack>
  );
}
