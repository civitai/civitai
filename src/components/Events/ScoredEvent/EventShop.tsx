import { Badge, Button, Group, Stack, Text } from '@mantine/core';
import { IconShoppingBag } from '@tabler/icons-react';
import { BuzzTransactionButton } from '~/components/Buzz/BuzzTransactionButton';
import { useAvailableBuzz } from '~/components/Buzz/useAvailableBuzz';
import { dialogStore } from '~/components/Dialog/dialogStore';
import { EventSectionHeading } from '~/components/Events/ScoredEvent/EventSectionHeading';
import { MysteryBoxArt } from '~/components/MysteryBox/MysteryBoxArt';
import { MysteryBoxCatalogCard } from '~/components/MysteryBox/MysteryBoxCatalogCard';
import MysteryBoxModal from '~/components/MysteryBox/MysteryBoxModal';
import { MysteryBoxOddsBar } from '~/components/MysteryBox/MysteryBoxOddsBar';
import type { MysteryBoxView } from '~/components/MysteryBox/mystery-box.utils';
import {
  boxActions,
  collectedCount,
  MYSTERY_BOX_FALLBACK_DESCRIPTION,
  tierSummaries,
} from '~/components/MysteryBox/mystery-box.utils';
import {
  useEventMysteryBoxCatalog,
  useEventMysteryBoxes,
} from '~/components/MysteryBox/useEventMysteryBoxes';
import { useMysteryBoxesShown } from '~/components/MysteryBox/useMysteryBoxesShown';
import { NextLink } from '~/components/NextLink/NextLink';
import { numberWithCommas } from '~/utils/number-helpers';

/**
 * An event's mystery box as one banner: the box's art (the drawn box in the event colour when it has
 * none), its odds, Look inside, and the buy-one and buy-ten buttons. Both buttons open the box's
 * modal, which does the buying.
 */
export function EventMysteryBoxBanner({
  event,
  view,
  color,
}: {
  event: string;
  view: MysteryBoxView;
  color: string;
}) {
  const [buzzType] = useAvailableBuzz();
  const { collected, total } = collectedCount(view);
  const actions = boxActions(view);
  const pack = view.packListing;
  const show = (start?: 'buy' | 'open' | 'buyPack') =>
    dialogStore.trigger({
      component: MysteryBoxModal,
      props: { source: { event }, boxDefinitionId: view.boxDefinitionId, color, start },
    });

  return (
    <div
      className="grid grid-cols-1 items-center gap-4 rounded-xl border border-solid p-4 sm:grid-cols-[140px_1fr_auto]"
      style={{
        borderColor: color,
        background: `linear-gradient(120deg, color-mix(in srgb, ${color} 18%, transparent), transparent 60%)`,
      }}
      data-testid="event-mystery-box-banner"
    >
      <MysteryBoxArt art={view.art} color={color} size={140} className="mx-auto" />
      <Stack gap={6}>
        <Group gap="xs">
          <Badge variant="filled" style={{ background: color }}>
            Mystery Box
          </Badge>
          {view.heldBoxItemIds.length > 0 && (
            <Badge variant="light" color="gray">
              {view.heldBoxItemIds.length} unopened
            </Badge>
          )}
        </Group>
        <Text fw={700} size="lg">
          {view.name}
        </Text>
        <Text size="sm" c="dimmed">
          {view.description ?? MYSTERY_BOX_FALLBACK_DESCRIPTION}
        </Text>
        <MysteryBoxOddsBar tiers={tierSummaries(view)} />
        <Text size="xs">
          Odds by tier · <b>{collected}</b> / {total} collected
        </Text>
      </Stack>
      <Stack gap="xs">
        <Button variant="light" onClick={() => show()} data-testid="event-box-look-inside">
          Look inside
        </Button>
        {actions.canOpen && (
          <Button onClick={() => show('open')} data-testid="event-box-open">
            Open your box
          </Button>
        )}
        {actions.canBuy && view.listing && (
          <BuzzTransactionButton
            buzzAmount={view.listing.unitAmount}
            accountTypes={[buzzType]}
            label="Buy 1×"
            onPerformTransaction={() => show('buy')}
            data-testid="event-box-buy"
          />
        )}
        {pack && actions.canBuyPack && (
          <BuzzTransactionButton
            buzzAmount={pack.unitAmount}
            accountTypes={[buzzType]}
            label={`Buy ${pack.size}×`}
            onPerformTransaction={() => show('buyPack')}
            data-testid="event-box-buy-pack"
          />
        )}
        {actions.complete && (
          <Badge size="lg" color="yellow" variant="light">
            Complete
          </Badge>
        )}
        {view.listing && (
          <Text size="xs" c="dimmed" ta="center">
            {numberWithCommas(view.listing.unitAmount)} Buzz each
          </Text>
        )}
      </Stack>
    </div>
  );
}

/**
 * The shop section of an event page: the event's mystery box banner. A viewer who holds or can buy
 * the box gets the full banner; anyone else (signed out) gets the catalog card with the odds page.
 * With boxes hidden in the viewer's settings nothing but the heading is shown.
 */
export function EventShop({
  event,
  color,
  boxColor = 'var(--mantine-color-violet-5)',
  title = 'Ornament shop',
  subtitle,
}: {
  event: string;
  color: string;
  boxColor?: string;
  title?: string;
  subtitle: (boxesShown: boolean) => string;
}) {
  const boxes = useEventMysteryBoxes(event);
  const catalog = useEventMysteryBoxCatalog(event, boxes.length === 0);
  const boxesShown = useMysteryBoxesShown();
  return (
    <section className="flex flex-col gap-4" aria-label={title}>
      <EventSectionHeading
        icon={IconShoppingBag}
        color={color}
        title={title}
        subtitle={subtitle(boxesShown)}
      >
        <Button component={NextLink} href="/shop" variant="subtle" size="compact-sm">
          Open the shop
        </Button>
      </EventSectionHeading>
      {boxes.length > 0
        ? boxes.map((view) => (
            <EventMysteryBoxBanner
              key={view.boxDefinitionId}
              event={event}
              view={view}
              color={boxColor}
            />
          ))
        : catalog.map((box) => (
            <MysteryBoxCatalogCard key={box.boxDefinitionId} box={box} signedInNote={null} />
          ))}
    </section>
  );
}
