import { SegmentedControl, Text } from '@mantine/core';
import type { ReactNode } from 'react';
import {
  placementRatingDescriptions,
  reviewKindOf,
  type ReviewQueueItem,
} from '~/components/CreatorShop/Review/review.constants';
import type { CosmeticShopItemMeta } from '~/server/schema/cosmetic-shop.schema';
import { CREATOR_SHOP_CREATOR_SHARE } from '~/server/schema/creator-shop.schema';
import type { StickerPlacementRating } from '~/shared/constants/cosmetic-flags.constants';
import { getStickerPlacementRating } from '~/shared/constants/cosmetic-flags.constants';
import { stickerEconomicsFromCosmeticData } from '~/shared/utils/sticker-token';
import { numberWithCommas } from '~/utils/number-helpers';
import { showErrorNotification, showSuccessNotification } from '~/utils/notifications';
import { trpc } from '~/utils/trpc';

export function FactRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex gap-3 text-sm">
      <div className="w-[92px] shrink-0 text-gray-6 dark:text-dark-2">{label}</div>
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}

const Sub = ({ children, warn }: { children: ReactNode; warn?: boolean }) => (
  <span className={warn ? 'text-yellow-7 dark:text-yellow-4' : 'text-gray-6 dark:text-dark-2'}>
    {children}
  </span>
);

export function ReviewFacts({
  item,
  packPartsTotal,
}: {
  item: ReviewQueueItem;
  /** What a pack's members cost bought one by one, once its contents have loaded. */
  packPartsTotal?: number;
}) {
  const kind = reviewKindOf(item);
  const meta = (item.meta ?? {}) as CosmeticShopItemMeta;
  const isPack = kind === 'pack' || kind === 'mysteryPack';
  const price = item.unitAmount;
  const creatorEarns = Math.floor(price * CREATOR_SHOP_CREATOR_SHARE);
  const sold = item._count?.purchases ?? 0;

  // A sticker is priced twice — the listing buys a block of uses, and the
  // per-use price is what a buyer pays to top up once they run dry. Reviewing
  // the list price alone approves half the economics.
  const stickerEconomics =
    kind === 'sticker' ? stickerEconomicsFromCosmeticData(item.cosmetic?.data) : undefined;
  const bulkRatePerUse = stickerEconomics?.uses
    ? Math.floor(price / stickerEconomics.uses)
    : undefined;
  const topUpRatio =
    stickerEconomics?.pricePerUse && bulkRatePerUse
      ? stickerEconomics.pricePerUse / bulkRatePerUse
      : 0;
  const slug =
    kind === 'sticker' ? (item.cosmetic?.data as { slug?: string } | null)?.slug : undefined;

  return (
    <div className="flex flex-col gap-2">
      <FactRow label="Description">
        {item.description?.trim() ? (
          <span className="whitespace-pre-wrap">{item.description.trim()}</span>
        ) : (
          <Sub>No description</Sub>
        )}
      </FactRow>
      {!!slug && (
        <FactRow label="Slug">
          <span className="font-bold">:{slug}:</span>
        </FactRow>
      )}
      <FactRow label="Price">
        <span className="font-bold">{numberWithCommas(price)} Buzz</span>
        {kind === 'pack' ? (
          packPartsTotal != null && (
            <Sub warn={packPartsTotal <= price}>
              {' '}
              · {numberWithCommas(packPartsTotal)} bought separately ·{' '}
              {packPartsTotal > price
                ? `${Math.round(100 * (1 - price / packPartsTotal))}% off`
                : 'no saving'}
            </Sub>
          )
        ) : kind === 'mysteryPack' ? null : (
          <Sub> · creator earns {numberWithCommas(creatorEarns)}</Sub>
        )}
      </FactRow>
      {kind === 'pack' && (
        <FactRow label="Creators earn">
          {numberWithCommas(creatorEarns)} Buzz
          <Sub> · split across the items’ creators</Sub>
        </FactRow>
      )}
      {kind === 'sticker' && (
        <>
          <FactRow label="Uses">
            {stickerEconomics?.uses ? (
              <>
                {numberWithCommas(stickerEconomics.uses)} per purchase
                {!!bulkRatePerUse && <Sub> · {numberWithCommas(bulkRatePerUse)} Buzz each</Sub>}
              </>
            ) : (
              <>
                <span className="text-yellow-7 dark:text-yellow-4">Not set</span>
                <Sub> · sells an unlimited balance</Sub>
              </>
            )}
          </FactRow>
          <FactRow label="Extra use">
            {stickerEconomics?.pricePerUse ? (
              <>
                <span className={topUpRatio >= 2 ? 'text-yellow-7 dark:text-yellow-4' : undefined}>
                  {numberWithCommas(stickerEconomics.pricePerUse)} Buzz each
                </span>
                <Sub warn={topUpRatio >= 2}>
                  {topUpRatio > 1
                    ? ` · ${topUpRatio.toFixed(1)}x the bulk rate`
                    : ' · same as the bulk rate'}
                </Sub>
              </>
            ) : (
              <>
                <span className="text-yellow-7 dark:text-yellow-4">Not set</span>
                <Sub> · cannot be topped up</Sub>
              </>
            )}
          </FactRow>
        </>
      )}
      <FactRow label="Quantity">
        {item.availableQuantity
          ? `${numberWithCommas(item.availableQuantity)} available`
          : 'Unlimited'}
        {sold > 0 && <Sub> · {numberWithCommas(sold)} sold</Sub>}
      </FactRow>
      <FactRow label="Resale">
        {/* A pack cannot be resold by reference — the split is computed from one
            cosmetic's creator and a pack has several. */}
        {isPack ? (
          <Sub>Packs can’t be resold</Sub>
        ) : meta.sellableByOthers ? (
          `Allowed · seller keeps ${meta.sellerShare ?? 0}%`
        ) : (
          'Owner only'
        )}
      </FactRow>
      {kind === 'sticker' && item.cosmetic && <StickerPlacements item={item} />}
    </div>
  );
}

function StickerPlacements({ item }: { item: ReviewQueueItem }) {
  const queryUtils = trpc.useUtils();
  const rating = getStickerPlacementRating(item.cosmetic?.flags ?? 0);
  const setPlacementRating = trpc.cosmetic.setStickerPlacementRating.useMutation({
    async onSuccess(_, { rating }) {
      showSuccessNotification({
        message: `Placements for “${item.title}”: ${placementLabels[rating]}.`,
      });
      await queryUtils.creatorShop.getReviewQueue.invalidate();
    },
    onError: (error) =>
      showErrorNotification({
        title: 'Failed to update placements',
        error: new Error(error.message),
      }),
  });

  return (
    <FactRow label="Placements">
      <div className="flex flex-col gap-1">
        <SegmentedControl
          size="xs"
          className="self-start"
          data={Object.entries(placementLabels).map(([value, label]) => ({ value, label }))}
          value={rating}
          disabled={setPlacementRating.isPending}
          onChange={(value) =>
            item.cosmetic &&
            setPlacementRating.mutate({
              id: item.cosmetic.id,
              rating: value as StickerPlacementRating,
            })
          }
        />
        <Text size="xs" c="dimmed">
          {placementRatingDescriptions[rating]}
        </Text>
      </div>
    </FactRow>
  );
}

const placementLabels: Record<StickerPlacementRating, string> = {
  any: 'Any',
  sfwOnly: 'SFW only',
  nsfwOnly: 'NSFW only',
};
