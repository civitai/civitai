import { Center, Group, Loader, SimpleGrid, Stack, Text, UnstyledButton } from '@mantine/core';
import { useMemo } from 'react';
import { useBuzzTransaction } from '~/components/Buzz/buzz.utils';
import { useAvailableBuzz } from '~/components/Buzz/useAvailableBuzz';
import { useMutateCosmeticShop } from '~/components/CosmeticShop/cosmetic-shop.util';
import { CurrencyIcon } from '~/components/Currency/CurrencyIcon';
import { useBuzzCurrencyConfig } from '~/components/Currency/useCurrencyConfig';
import { EventHatTile, isSoldOut } from '~/components/Events/ScoredEvent/EventHatTile';
import type { CosmeticShopItemGetById } from '~/types/router';
import { capitalize } from '~/utils/string-helpers';
import { numberWithCommas } from '~/utils/number-helpers';
import { trpc } from '~/utils/trpc';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { useTreeFarmMine } from './tree-farm.data';
import { groupByOrnamentTier, ornamentFrameStyle } from './tree-farm.utils';

/**
 * The ornaments on sale, grouped by tier under the box. The shop decides who sees what and runs
 * the purchase; a tile opens the shop's own preview, so buying here is buying in the shop.
 */
export function TreeFarmOrnamentShelf({ event, color }: { event: string; color: string }) {
  const { data: sections, isLoading } = trpc.cosmeticShop.getShop.useQuery({ event });
  const [buzzType] = useAvailableBuzz();
  const { data: mine } = useTreeFarmMine();
  const queryUtils = trpc.useUtils();
  const { purchaseShopItem, purchasingShopItem } = useMutateCosmeticShop();
  const owned = useMemo(() => new Set(mine.ornaments.map((o) => o.cosmeticId)), [mine.ornaments]);
  const { tiers, dailyBlue } = useMemo(() => {
    const seen = new Map<number, CosmeticShopItemGetById>();
    const blue = new Map<number, { usedToday: boolean }>();
    for (const section of sections ?? [])
      for (const { shopItem } of section.items) {
        if (!seen.has(shopItem.id)) seen.set(shopItem.id, shopItem as CosmeticShopItemGetById);
        if (shopItem.dailyBlue) blue.set(shopItem.id, shopItem.dailyBlue);
      }
    return { tiers: groupByOrnamentTier([...seen.values()]), dailyBlue: blue };
  }, [sections]);

  const buyWithBlue = async (item: CosmeticShopItemGetById) => {
    await purchaseShopItem({
      shopItemId: item.id,
      payWith: 'blue',
      expectedUnitAmount: item.unitAmount,
    })
      // The mutation's own onError shows the refusal.
      .catch(() => undefined)
      .finally(() => queryUtils.cosmeticShop.getShop.invalidate({ event }));
  };

  if (isLoading)
    return (
      <Center py="xl">
        <Loader />
      </Center>
    );
  if (!tiers.length) return null;

  return (
    <Stack gap="lg">
      {tiers.map(({ tier, rank, items }) => {
        const prices = [...new Set(items.map((i) => i.unitAmount))];
        return (
          <Stack key={tier} gap="sm" data-testid="ornament-tier">
            <Group gap="sm" wrap="nowrap">
              <Text fw={800} className="shrink-0">
                {tier ? capitalize(tier) : 'More'}
              </Text>
              <Group gap={4} wrap="nowrap" className="shrink-0" c="dimmed">
                <CurrencyIcon currency="BUZZ" type={buzzType} size={14} />
                <Text size="sm" className="tabular-nums">
                  {prices.map((p) => numberWithCommas(p)).join(' – ')}
                </Text>
              </Group>
              <div className="h-px flex-1 bg-gray-3 dark:bg-dark-4" />
            </Group>
            <SimpleGrid cols={{ base: 2, xs: 3, sm: 4, md: 5, lg: 6 }} spacing="sm">
              {items.map((item) => {
                const blue = dailyBlue.get(item.id);
                return (
                  <EventHatTile
                    key={item.id}
                    item={item}
                    color={color}
                    tier={Math.min(rank, 3)}
                    frame={ornamentFrameStyle(rank)}
                    owned={!!item.cosmetic && owned.has(item.cosmetic.id)}
                  >
                    {/* Once today's Blue buy is spent, nothing: it comes back at the UTC reset. */}
                    {blue && !blue.usedToday && item.cosmetic && !isSoldOut(item) && (
                      <BlueBuy
                        price={item.unitAmount}
                        busy={purchasingShopItem}
                        onBuy={() => buyWithBlue(item)}
                      />
                    )}
                  </EventHatTile>
                );
              })}
            </SimpleGrid>
          </Stack>
        );
      })}
    </Stack>
  );
}

/**
 * The once-a-day Blue buy, drawn like the tile's own Buy pill in Blue's colour. Spends only Blue,
 * through the same balance check as BuzzTransactionButton.
 */
function BlueBuy({ price, busy, onBuy }: { price: number; busy: boolean; onBuy: () => void }) {
  const features = useFeatureFlags();
  const blue = useBuzzCurrencyConfig('blue');
  const { conditionalPerformTransaction, isLoadingBalance } = useBuzzTransaction({
    accountTypes: ['blue'],
  });
  if (!features.buzz) return null;

  return (
    <Stack gap={2}>
      <UnstyledButton
        disabled={busy || isLoadingBalance}
        onClick={() => conditionalPerformTransaction(price, onBuy)}
        aria-label={`Buy with Blue Buzz, ${numberWithCommas(price)}, 1 per day`}
        className="flex items-center justify-center gap-1 rounded-full py-1 text-sm font-bold transition-colors disabled:opacity-50"
        style={{
          background: `color-mix(in srgb, ${blue.color} 16%, transparent)`,
          color: blue.color,
        }}
        data-testid="ornament-buy-blue"
      >
        <span>Buy</span>
        <CurrencyIcon currency="BUZZ" type="blue" size={14} />
        <span className="tabular-nums">{numberWithCommas(price)}</span>
      </UnstyledButton>
      <Text
        c="dimmed"
        ta="center"
        className="text-[10px] leading-none"
        data-testid="ornament-blue-caption"
      >
        1 per day
      </Text>
    </Stack>
  );
}
