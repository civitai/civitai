import { Button, Center, Group, Loader, SimpleGrid, Stack, Text } from '@mantine/core';
import { useMemo } from 'react';
import { BuzzTransactionButton } from '~/components/Buzz/BuzzTransactionButton';
import { useAvailableBuzz } from '~/components/Buzz/useAvailableBuzz';
import { useMutateCosmeticShop } from '~/components/CosmeticShop/cosmetic-shop.util';
import { CurrencyIcon } from '~/components/Currency/CurrencyIcon';
import { EventHatTile } from '~/components/Events/ScoredEvent/EventHatTile';
import type { CosmeticShopItemGetById } from '~/types/router';
import { capitalize } from '~/utils/string-helpers';
import { numberWithCommas } from '~/utils/number-helpers';
import { trpc } from '~/utils/trpc';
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
                const tile = (
                  <EventHatTile
                    key={item.id}
                    item={item}
                    color={color}
                    tier={Math.min(rank, 3)}
                    frame={ornamentFrameStyle(rank)}
                    owned={!!item.cosmetic && owned.has(item.cosmetic.id)}
                  />
                );
                if (!blue) return tile;
                // Beside the tile, not in it: the tile is itself a button.
                return (
                  <Stack key={item.id} gap={4}>
                    {tile}
                    {blue.usedToday ? (
                      <Button size="xs" variant="default" disabled data-testid="ornament-blue-used">
                        Blue used today
                      </Button>
                    ) : (
                      <BuzzTransactionButton
                        size="xs"
                        buzzAmount={item.unitAmount}
                        exactAccountTypes={['blue']}
                        colorType="blue"
                        label="Blue · 1/day"
                        compact
                        loading={purchasingShopItem}
                        onPerformTransaction={() => buyWithBlue(item)}
                        data-testid="ornament-buy-blue"
                      />
                    )}
                  </Stack>
                );
              })}
            </SimpleGrid>
          </Stack>
        );
      })}
    </Stack>
  );
}
