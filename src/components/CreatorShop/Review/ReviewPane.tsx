import {
  Anchor,
  Badge,
  Button,
  Group,
  Loader,
  Stack,
  Text,
  Title,
  UnstyledButton,
} from '@mantine/core';
import { IconAlertTriangle, IconPackage } from '@tabler/icons-react';
import type { ComponentProps } from 'react';
import { useMemo, useState } from 'react';
import type { CosmeticPreview } from '~/components/CosmeticShop/CosmeticPreview';
import { getEdgeUrl } from '~/client-utils/edge-url';
import { CosmeticThumb } from '~/components/CreatorShop/CosmeticThumb';
import { MysteryPackReviewPanel } from '~/components/CreatorShop/MysteryPack/MysteryPackReviewPanel';
import { PackContentsPanel } from '~/components/CreatorShop/Pack/PackContentsPanel';
import { PriorReviewCard } from '~/components/CreatorShop/PriorReviewCard';
import { AtRealSize } from '~/components/CreatorShop/Review/AtRealSize';
import { FrameFitPanel } from '~/components/CreatorShop/Review/FrameFitPanel';
import { ListingTextPanel } from '~/components/CreatorShop/Review/ListingTextPanel';
import { ReviewFacts } from '~/components/CreatorShop/Review/ReviewFacts';
import { ReviewMoreDetails } from '~/components/CreatorShop/Review/ReviewMoreDetails';
import { ReviewStage, useStagePrefs } from '~/components/CreatorShop/Review/ReviewStage';
import {
  itemTypeLabel,
  listingTextLock,
  reviewKindOf,
  statusMeta,
  type ReviewKind,
  type ReviewQueueItem,
} from '~/components/CreatorShop/Review/review.constants';
import { priorReviewFromHistory } from '~/components/CreatorShop/review-history';
import { ShopItemEventTagsPanel } from '~/components/CreatorShop/ShopItemEventTagsPanel';
import { SimilarArtworkCard } from '~/components/CreatorShop/SimilarArtworkCard';
import { useMutateCreatorShop } from '~/components/CreatorShop/creator-shop.util';
import { NextLink } from '~/components/NextLink/NextLink';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import type { CosmeticShopItemMeta } from '~/server/schema/cosmetic-shop.schema';
import type { CosmeticOffsets } from '~/server/schema/creator-shop.schema';
import { CosmeticShopItemStatus } from '~/shared/utils/prisma/enums';
import { daysFromNow } from '~/utils/date-helpers';
import { numberWithCommas } from '~/utils/number-helpers';
import { showErrorNotification, showSuccessNotification } from '~/utils/notifications';
import { getDisplayName } from '~/utils/string-helpers';
import { trpc } from '~/utils/trpc';
import type { RouterOutput } from '~/types/router';

type PreviewCosmetic = ComponentProps<typeof CosmeticPreview>['cosmetic'];
type MysteryReviewQuery = {
  data?: RouterOutput['creatorShop']['getMysteryPackReview'];
  isError: boolean;
  error: { message: string } | null;
};

const MORE_FROM_CREATOR = 12;
const ZERO_OFFSETS: CosmeticOffsets = { top: 0, right: 0, bottom: 0, left: 0 };
const artUrlOf = (data: unknown) => (data as { url?: string } | null)?.url ?? null;
const hasRealSize = (kind: ReviewKind) =>
  kind === 'badge' || kind === 'frame' || kind === 'sticker';

const shownAt: Partial<Record<ReviewKind, string>> = {
  frame: 'shown at 170px, as on a profile',
  profileBackground: 'the card is 450px wide, as on the site',
  sidebarBackground: 'the sidebar is 320px wide, as on a profile',
};

function WebImageSearch({ imageUrl }: { imageUrl: string }) {
  const encoded = encodeURIComponent(imageUrl);
  return (
    <Text size="sm" c="dimmed">
      Search the web for this image:{' '}
      <Anchor
        href={`https://lens.google.com/uploadbyurl?url=${encoded}`}
        target="_blank"
        rel="noopener noreferrer"
      >
        Google Lens
      </Anchor>{' '}
      ·{' '}
      <Anchor
        href={`https://tineye.com/search?url=${encoded}`}
        target="_blank"
        rel="noopener noreferrer"
      >
        TinEye
      </Anchor>
    </Text>
  );
}

export function ReviewPane({
  item,
  mysteryReview,
  usernameOf,
  onFindTag,
  onShowCreator,
  onOpenItem,
}: {
  item: ReviewQueueItem;
  mysteryReview: MysteryReviewQuery;
  usernameOf: (userId: number) => string;
  onFindTag: (tag: string) => void;
  onShowCreator: (creator: { id: number; username: string }) => void;
  onOpenItem: (item: { id: number; status: CosmeticShopItemStatus | null }) => void;
}) {
  const features = useFeatureFlags();
  const queryUtils = trpc.useUtils();
  const prefs = useStagePrefs();
  const kind = reviewKindOf(item);
  const meta = (item.meta ?? {}) as CosmeticShopItemMeta;
  const status = statusMeta(item.status);
  const submitter = item.cosmetic?.creator ?? item.addedBy ?? null;
  const isPack = kind === 'pack' || kind === 'mysteryPack';
  const artUrl = artUrlOf(item.cosmetic?.data);
  const isAnimated = !!(item.cosmetic?.data as { animated?: boolean } | null)?.animated;
  const priorReview =
    item.status === CosmeticShopItemStatus.PendingReview
      ? priorReviewFromHistory(meta.history)
      : null;

  const storedOffsets =
    (item.cosmetic?.data as { offsets?: CosmeticOffsets } | null)?.offsets ?? null;
  const [modOffsets, setModOffsets] = useState<CosmeticOffsets>(storedOffsets ?? ZERO_OFFSETS);
  const liveOffsets = Object.values(modOffsets).some((v) => v !== 0) ? modOffsets : null;
  const fitChanged =
    kind === 'frame' && JSON.stringify(liveOffsets) !== JSON.stringify(storedOffsets);
  // Mods may adjust fit at any point, even post-publish; the server refuses edits to archived and
  // rejected items.
  const fitEditable =
    kind === 'frame' &&
    item.status !== CosmeticShopItemStatus.Archived &&
    item.status !== CosmeticShopItemStatus.Rejected;

  const textLock = listingTextLock(item.status);

  const previewCosmetic = useMemo(() => {
    if (!item.cosmetic) return null;
    if (kind !== 'frame') return item.cosmetic as unknown as PreviewCosmetic;
    const { offsets: _stored, ...rest } = (item.cosmetic.data ?? {}) as Record<string, unknown>;
    return {
      ...item.cosmetic,
      data: liveOffsets ? { ...rest, offsets: liveOffsets } : rest,
    } as unknown as PreviewCosmetic;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item, kind, JSON.stringify(liveOffsets)]);

  const saveFit = trpc.creatorShop.updateItem.useMutation({
    async onSuccess() {
      showSuccessNotification({ message: `Fit saved for “${item.title}”.` });
      await queryUtils.creatorShop.getReviewQueue.invalidate();
    },
    onError: (error) =>
      showErrorNotification({ title: 'Failed to save fit', error: new Error(error.message) }),
  });

  const { updateItem: saveText } = useMutateCreatorShop();

  const { data: pack } = trpc.creatorShop.getPack.useQuery(
    { id: item.id },
    { enabled: kind === 'pack' }
  );
  const [pickedMember, setPickedMember] = useState<number | null>(null);
  const members = useMemo(
    () =>
      pack?.members.map((m) => ({
        cosmeticId: m.cosmeticId,
        name: m.name,
        type: getDisplayName(m.type),
        url: artUrlOf(m.data) ?? undefined,
      })),
    [pack]
  );
  const picked = members?.find((m) => m.cosmeticId === pickedMember);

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

  const creatorRecord = trpc.creatorShop.getCreatorReviewRecord.useQuery(
    { userId: submitter?.id as number },
    { enabled: !!submitter }
  );
  const creatorStats = creatorRecord.data
    ? `${numberWithCommas(creatorRecord.data.approved)} approved · ${numberWithCommas(
        creatorRecord.data.rejected
      )} rejected`
    : null;
  const moreFromCreator = trpc.creatorShop.getReviewQueue.useQuery(
    { userId: submitter?.id, limit: MORE_FROM_CREATOR + 1, sort: 'newest' },
    { enabled: !!submitter }
  );
  const otherItems = (moreFromCreator.data?.items ?? [])
    .filter((other) => other.id !== item.id)
    .slice(0, MORE_FROM_CREATOR);

  const artNote = isPack
    ? picked
      ? `${picked.name} · ${picked.type} · already reviewed as its own listing`
      : meta.coverUrl
      ? 'Uploaded cover · new artwork, not reviewed before'
      : 'No cover uploaded · the shop shows the items as tiles'
    : [
        meta.imageMeta && `${meta.imageMeta.width}×${meta.imageMeta.height}`,
        isAnimated ? 'animated' : 'not animated',
        shownAt[kind],
      ]
        .filter(Boolean)
        .join(' · ');

  // Items from before rights confirmation and automated checks existed carry neither.
  const isLegacy = !isPack && !meta.rightsAffirmation && !meta.autoChecks?.length;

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
          {!!creatorStats && (
            <Text size="sm" c="dimmed">
              {creatorStats}
            </Text>
          )}
          {!!submitter?.username && (
            <Button
              size="compact-xs"
              variant="default"
              radius="xl"
              onClick={() =>
                onShowCreator({ id: submitter.id, username: submitter.username as string })
              }
            >
              Show only this creator
            </Button>
          )}
        </Group>
      </Stack>

      {!!priorReview && (
        <PriorReviewCard prior={priorReview} usernameOf={usernameOf} currentArtUrl={artUrl} />
      )}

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
        <Stack
          gap={10}
          className={kind === 'profileBackground' ? 'w-[476px] max-w-full' : 'w-[340px] max-w-full'}
        >
          <ReviewStage
            kind={kind}
            title={item.title}
            artUrl={artUrl}
            cosmetic={previewCosmetic}
            offsets={liveOffsets}
            coverUrl={meta.coverUrl}
            coverTiles={meta.coverTiles}
            members={members}
            pickedMember={pickedMember}
            onPickMember={setPickedMember}
            prefs={prefs}
          />
          <Text size="xs" c="dimmed">
            {artNote}
          </Text>
          {kind === 'frame' && (
            <FrameFitPanel
              artUrl={artUrl}
              value={modOffsets}
              onChange={setModOffsets}
              changed={fitChanged}
              editable={fitEditable}
              saving={saveFit.isPending}
              onSave={() => saveFit.mutate({ id: item.id, offsets: liveOffsets })}
              onReset={() => setModOffsets(storedOffsets ?? ZERO_OFFSETS)}
            />
          )}
          {hasRealSize(kind) && !!artUrl && (
            <AtRealSize kind={kind} artUrl={artUrl} offsets={liveOffsets} avatar={prefs.avatar} />
          )}
        </Stack>

        <Stack gap="md" className="min-w-0 flex-[1_1_300px]">
          <ReviewFacts
            item={item}
            packPartsTotal={pack?.members.reduce((sum, m) => sum + m.listPrice, 0)}
          />
          {!isPack && !!item.cosmetic && (
            <ListingTextPanel
              cosmeticName={item.cosmetic.name}
              cosmeticDescription={item.cosmetic.description}
              listingTitle={item.title}
              editable={textLock.editable}
              lockedReason={textLock.reason ?? ''}
              saving={saveText.isPending}
              onSave={(changes) => saveText.mutate({ id: item.id, ...changes })}
            />
          )}
          {item.status !== CosmeticShopItemStatus.Archived && kind !== 'mysteryPack' && (
            <ShopItemEventTagsPanel shopItemId={item.id} onFindTag={onFindTag} />
          )}
          {kind === 'pack' && (
            <PackContentsPanel
              shopItemId={item.id}
              selectedCosmeticId={pickedMember}
              onSelect={setPickedMember}
            />
          )}
          {isLegacy && (
            <Group
              gap={8}
              wrap="nowrap"
              align="flex-start"
              className="rounded-md bg-yellow-0 px-2.5 py-2 text-yellow-9 dark:bg-yellow-9/15 dark:text-yellow-3"
            >
              <IconAlertTriangle size={16} className="mt-0.5 shrink-0" />
              <Text size="sm">
                No rights confirmation or automated checks on record: submitted before both were
                required.
              </Text>
            </Group>
          )}
          {!isPack && features.cosmeticSimilarity && (
            <SimilarArtworkCard
              result={similarQuery.data}
              isLoading={similarQuery.isLoading}
              isError={similarQuery.isError}
              onOpenMatch={(match) =>
                match.shopItemId != null &&
                onOpenItem({ id: match.shopItemId, status: match.shopStatus })
              }
            />
          )}
          {!isPack && !!artUrl && (
            <WebImageSearch imageUrl={getEdgeUrl(artUrl, { original: true })} />
          )}
          {otherItems.length > 0 && (
            <Stack gap={8}>
              <Text fw={700}>More from @{submitter?.username ?? 'this creator'}</Text>
              <div className="flex flex-wrap gap-2">
                {otherItems.map((other) => {
                  const otherStatus = statusMeta(other.status);
                  return (
                    <UnstyledButton
                      key={other.id}
                      title={other.title}
                      onClick={() => onOpenItem({ id: other.id, status: other.status })}
                      className="flex w-[92px] flex-col items-center gap-1 rounded-lg border border-gray-3 bg-white px-1 py-1.5 dark:border-dark-4 dark:bg-dark-6"
                    >
                      {other.cosmetic ? (
                        <CosmeticThumb data={other.cosmetic.data} name={other.title} bare />
                      ) : (
                        <IconPackage size={28} className="my-2 text-gray-6" />
                      )}
                      <Text size="xs" fw={600} c={otherStatus.color}>
                        {other.status === CosmeticShopItemStatus.RequestedChanges
                          ? 'Changes'
                          : otherStatus.label}
                      </Text>
                    </UnstyledButton>
                  );
                })}
              </div>
            </Stack>
          )}
        </Stack>
      </div>

      <ReviewMoreDetails item={item} usernameOf={usernameOf} />
    </Stack>
  );
}
