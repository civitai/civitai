import { Center, Group, Loader, SimpleGrid, Stack, Text } from '@mantine/core';
import { useMemo } from 'react';
import { useAvailableBuzz } from '~/components/Buzz/useAvailableBuzz';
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
  const owned = useMemo(() => new Set(mine.ornaments.map((o) => o.cosmeticId)), [mine.ornaments]);
  const tiers = useMemo(() => {
    const seen = new Map<number, CosmeticShopItemGetById>();
    for (const section of sections ?? [])
      for (const { shopItem } of section.items)
        if (!seen.has(shopItem.id)) seen.set(shopItem.id, shopItem as CosmeticShopItemGetById);
    return groupByOrnamentTier([...seen.values()]);
  }, [sections]);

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
              {items.map((item) => (
                <EventHatTile
                  key={item.id}
                  item={item}
                  color={color}
                  tier={Math.min(rank, 3)}
                  frame={ornamentFrameStyle(rank)}
                  owned={!!item.cosmetic && owned.has(item.cosmetic.id)}
                />
              ))}
            </SimpleGrid>
          </Stack>
        );
      })}
    </Stack>
  );
}
