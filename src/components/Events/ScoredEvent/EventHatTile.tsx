import { Group, Text, UnstyledButton } from '@mantine/core';
import clsx from 'clsx';
import type { CSSProperties, ReactNode } from 'react';
import { useAvailableBuzz } from '~/components/Buzz/useAvailableBuzz';
import { CosmeticShopItemPreviewModal } from '~/components/CosmeticShop/CosmeticShopItemPreviewModal';
import { CurrencyIcon } from '~/components/Currency/CurrencyIcon';
import { useBuzzCurrencyConfig } from '~/components/Currency/useCurrencyConfig';
import { dialogStore } from '~/components/Dialog/dialogStore';
import { CornerCheck } from '~/components/Events/CornerCheck';
import { HatArt } from '~/components/Events/ScoredEvent/HatArt';
import { EVENT_CARD_SURFACE } from '~/components/Events/ScoredEvent/scored-event.utils';
import type { CosmeticShopItemMeta } from '~/server/schema/cosmetic-shop.schema';
import type { EventDecorationFit } from '~/shared/constants/event-decoration.constants';
import type { CosmeticShopItemGetById } from '~/types/router';
import { numberWithCommas } from '~/utils/number-helpers';

/**
 * How a tile is dressed by its price tier, cheapest first: plain; then a team-colour border over a
 * team-tinted fill; then a foil border of the team colour and gold over a fill that shades from the
 * team colour to gold. Every tier above the second keeps the foil.
 */
export function tierStyle(tier: number, color: string): CSSProperties | undefined {
  if (tier === 0) return undefined;
  const tint = (c: string, pct: number) => `color-mix(in srgb, ${c} ${pct}%, var(--tile-bg))`;
  // Custom properties, read by the TIERED classes: they beat the theme's dark: border and fill.
  if (tier === 1)
    return {
      '--tier-border': `color-mix(in srgb, ${color} 55%, transparent)`,
      '--tier-bg': `linear-gradient(170deg, ${tint(color, 14)}, var(--tile-bg) 70%)`,
      '--tier-shadow': `0 0 16px -6px ${color}`,
    } as CSSProperties;
  return {
    '--tier-border': 'transparent',
    '--tier-bg': `linear-gradient(160deg, ${tint(color, 18)}, var(--tile-bg) 55%, ${tint(
      '#fcc419',
      14
    )}) padding-box, linear-gradient(135deg, ${color}, #fcc419, ${color}) border-box`,
    '--tier-shadow': `0 0 22px -6px ${color}`,
  } as CSSProperties;
}

export const TIERED =
  '![border-color:var(--tier-border)] ![background:var(--tier-bg)] [box-shadow:var(--tier-shadow)]';

export function isSoldOut(item: CosmeticShopItemGetById) {
  const purchases = (item.meta as CosmeticShopItemMeta | null)?.purchases ?? 0;
  return item.availableQuantity != null && item.availableQuantity - purchases <= 0;
}

/**
 * A hat for sale on the event page. Opens the shop's own preview, so buying here is buying in the
 * shop: same checks, same purchase. `children` sit in the frame under the preview button, not in
 * it, so they can hold buttons of their own.
 */
export function EventHatTile({
  item,
  color = 'var(--mantine-color-blue-5)',
  tier = 0,
  owned = false,
  frame,
  children,
}: {
  item: CosmeticShopItemGetById;
  color?: string;
  /** The item's price tier on the shelf, 0 for the cheapest. */
  tier?: number;
  owned?: boolean;
  /** Replaces the tier's dress (`tierStyle`) with the caller's own TIERED variables. */
  frame?: CSSProperties;
  children?: ReactNode;
}) {
  const { url, fit } = (item.cosmetic?.data ?? {}) as { url?: unknown; fit?: EventDecorationFit };
  const soldOut = isSoldOut(item);
  // The price is in the site's Buzz (yellow, or green on the green site), coloured as the shop does.
  const [buzzType] = useAvailableBuzz();
  const buzz = useBuzzCurrencyConfig(buzzType);

  const disabled = soldOut || !item.cosmetic;

  return (
    <div
      data-tier={tier}
      className={clsx(
        'group relative flex flex-col gap-2 rounded-lg border-2 border-solid border-gray-3 p-2 transition [--tile-bg:white]',
        'dark:border-dark-4 dark:[--tile-bg:var(--mantine-color-dark-6)]',
        EVENT_CARD_SURFACE,
        disabled ? 'opacity-50' : 'hover:-translate-y-0.5 hover:shadow-lg',
        'motion-reduce:transition-none motion-reduce:hover:translate-y-0',
        tier > 0 && TIERED
      )}
      style={frame ?? tierStyle(tier, color)}
    >
      {owned && <CornerCheck color="green" testId="tile-owned" />}
      <UnstyledButton
        disabled={disabled}
        onClick={() =>
          dialogStore.trigger({
            component: CosmeticShopItemPreviewModal,
            props: { shopItem: item },
          })
        }
        aria-label={
          (soldOut ? `${item.title}, sold out` : item.cosmetic ? `Buy ${item.title}` : item.title) +
          (owned ? ', owned' : '')
        }
        className="flex flex-col gap-2"
      >
        {typeof url === 'string' && <HatArt url={url} color={color} width={192} fit={fit} />}
        <Text fw={700} size="sm" truncate px={2}>
          {item.title}
        </Text>
        <Group
          gap={4}
          justify="center"
          wrap="nowrap"
          className="rounded-full py-1 text-sm font-bold transition-colors"
          style={
            soldOut
              ? undefined
              : {
                  background: `color-mix(in srgb, ${buzz.color} 16%, transparent)`,
                  color: buzz.color,
                }
          }
          data-testid="tile-buy"
        >
          {soldOut ? (
            <Text size="sm" fw={700} c="dimmed">
              Sold out
            </Text>
          ) : (
            <>
              <span>Buy</span>
              <CurrencyIcon currency="BUZZ" type={buzzType} size={14} />
              <span className="tabular-nums">{numberWithCommas(item.unitAmount)}</span>
            </>
          )}
        </Group>
      </UnstyledButton>
      {children}
    </div>
  );
}
