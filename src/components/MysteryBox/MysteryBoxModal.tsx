import {
  Anchor,
  Badge,
  Button,
  Center,
  CloseButton,
  Grid,
  Group,
  Loader,
  Modal,
  SimpleGrid,
  Stack,
  Text,
} from '@mantine/core';
import { IconCheck } from '@tabler/icons-react';
import clsx from 'clsx';
import type { CSSProperties, ReactNode } from 'react';
import { useEffect, useMemo, useRef } from 'react';
import { useAvailableBuzz } from '~/components/Buzz/useAvailableBuzz';
import { useBuzzCurrencyConfig } from '~/components/Currency/useCurrencyConfig';
import { BuzzTransactionButton } from '~/components/Buzz/BuzzTransactionButton';
import { useDialogContext } from '~/components/Dialog/DialogProvider';
import { dialogStore } from '~/components/Dialog/dialogStore';
import { HatArt } from '~/components/Events/ScoredEvent/HatArt';
import PlaceHatModal from '~/components/Events/ScoredEvent/PlaceHatModal';
import { TreeFarmHangNotice } from '~/components/Events/TreeFarm/TreeFarmHangNotice';
import { MysteryBoxArt } from '~/components/MysteryBox/MysteryBoxArt';
import { MysteryBoxOddsBar } from '~/components/MysteryBox/MysteryBoxOddsBar';
import type {
  MysteryBoxSource,
  MysteryBoxView,
  TierSummary,
} from '~/components/MysteryBox/mystery-box.utils';
import {
  boxActions,
  boxEventOf,
  boxNoun,
  shelfPricesByCosmetic,
  collectedCount,
  formatChance,
  mysteryBoxOddsPageUrl,
  revealChance,
  sortByRarity,
  tierColor,
  guaranteedTierSummaries,
  packGuarantee,
  tierSummaries,
} from '~/components/MysteryBox/mystery-box.utils';
import type { OpenPhase } from '~/components/MysteryBox/useMysteryBoxOpen';
import {
  OPEN_ALL_MAX,
  useMysteryBoxOpen,
  useMysteryBoxViews,
} from '~/components/MysteryBox/useMysteryBoxOpen';
import { useIsMobile } from '~/hooks/useIsMobile';
import { edgeMediaOptions, resolveEdgeImageUrl } from '~/client-utils/edge-url';
import { reportApplicationError } from '~/utils/application-error';
import { boxOpenClaimKey } from '@civitai/shared/mystery-box';
import type { EventDecorationFit } from '~/shared/constants/event-decoration.constants';
import { numberWithCommas } from '~/utils/number-helpers';
import { trpc } from '~/utils/trpc';
import styles from './MysteryBox.module.scss';

const PHASE_MESSAGE: Partial<Record<OpenPhase, string>> = {
  buying: 'Buying…',
  opening: 'Opening…',
};

/**
 * A box's contents and the viewer's odds, and where it is bought and opened. The odds are the
 * shared rule the draw uses, over what is left for the viewer, so they move as the viewer collects.
 */
export default function MysteryBoxModal({
  source,
  boxDefinitionId,
  color,
  start,
  boxItemId,
}: {
  source: MysteryBoxSource;
  boxDefinitionId: number;
  color: string;
  /** Start buying (one box or the pack) or opening as soon as it shows. */
  start?: 'buy' | 'buyBlue' | 'buyPack' | 'open';
  boxItemId?: string;
}) {
  const dialog = useDialogContext();
  const isMobile = useIsMobile();
  const utils = trpc.useUtils();
  const [buzzType] = useAvailableBuzz();
  const { views, isLoading } = useMysteryBoxViews(source);
  const view = views?.find((v) => v.boxDefinitionId === boxDefinitionId);
  const event = boxEventOf(source, view);
  const noun = boxNoun(view ?? {}, event);
  const opener = useMysteryBoxOpen(source);
  // The shelf's own query, to say when a reward is also sold there.
  const { data: shelf } = trpc.cosmeticShop.getShop.useQuery(
    { event: event ?? '' },
    { enabled: !!event }
  );
  const shelfPrices = useMemo(() => shelfPricesByCosmetic(shelf), [shelf]);

  const started = useRef(false);
  useEffect(() => {
    if (started.current || !view || !start) return;
    started.current = true;
    if (start === 'buy') void opener.buyAndOpen(view);
    else if (start === 'buyBlue') void opener.buyAndOpen(view, { blue: true });
    else if (start === 'buyPack') void opener.buyAndOpen(view, { pack: true });
    else void opener.openHeld(view, boxItemId);
  }, [view, start, opener, boxItemId]);

  const tiers = useMemo(() => (view ? tierSummaries(view) : []), [view]);
  const actions = view && (
    <BoxActions
      view={view}
      noun={noun}
      buzzType={buzzType}
      busy={opener.busy}
      onBuy={() => opener.buyAndOpen(view)}
      onBuyPack={() => opener.buyAndOpen(view, { pack: true })}
      onOpen={() => opener.openHeld(view)}
      onOpenAll={() => opener.openAll(view)}
    />
  );

  const placeReward = async () => {
    const result = opener.result;
    if (!result?.cosmeticId || !event) return dialog.onClose();
    await utils.event.getMyHats.invalidate({ event });
    const myHats = await utils.event.getMyHats.fetch({ event }, { staleTime: 0 });
    const hat = myHats.find(
      (h) => h.cosmeticId === result.cosmeticId && h.claimKey === boxOpenClaimKey(result.boxItemId)
    );
    dialog.onClose();
    if (hat) dialogStore.trigger({ component: PlaceHatModal, props: { event, hat, myHats } });
  };

  return (
    <Modal
      {...dialog}
      size="xl"
      radius="lg"
      fullScreen={isMobile}
      withCloseButton={false}
      classNames={{ body: 'p-0 relative' }}
    >
      {isLoading ? (
        <Center p="xl">
          <Loader />
        </Center>
      ) : !view ? (
        <Stack align="center" p="xl">
          <Text c="dimmed">This box isn&apos;t available right now.</Text>
          <Button variant="default" onClick={dialog.onClose}>
            Close
          </Button>
        </Stack>
      ) : (
        <>
          <Grid classNames={{ inner: 'my-0' }}>
            {/* The contents are the long column: the summary stays put while they scroll. */}
            <Grid.Col
              span={{ base: 12, md: 5 }}
              p="lg"
              className="md:sticky md:top-0 md:self-start"
            >
              <BoxSummary
                view={view}
                noun={noun}
                tiers={tiers}
                color={color}
                onClose={dialog.onClose}
              >
                <div className="hidden md:block">{actions}</div>
              </BoxSummary>
            </Grid.Col>
            <Grid.Col span={{ base: 12, md: 7 }} p="lg" className="bg-gray-0 dark:bg-dark-8">
              <BoxContents view={view} tiers={tiers} color={color} />
            </Grid.Col>
          </Grid>
          {/* On a phone the contents scroll under the button, as a bottom sheet's would. */}
          <div className="sticky bottom-0 z-[5] border-0 border-t border-solid border-gray-3 bg-white p-3 md:hidden dark:border-dark-4 dark:bg-dark-7">
            {actions}
          </div>
          {opener.phase !== 'idle' && (
            <OpenStage
              view={view}
              noun={noun}
              color={color}
              phase={opener.phase}
              result={opener.result}
              results={opener.results}
              shelfPrices={shelfPrices}
              busy={opener.busy}
              onPlace={event && noun === 'hat' ? placeReward : undefined}
              onAgain={() => opener.buyAndOpen(view)}
              onOpenNext={() => opener.openHeld(view)}
              onOpenAll={() => opener.openAll(view)}
              onBuyPack={() => opener.buyAndOpen(view, { pack: true })}
              onDone={opener.reset}
            />
          )}
        </>
      )}
    </Modal>
  );
}

function BoxSummary({
  view,
  noun,
  tiers,
  color,
  onClose,
  children,
}: {
  view: MysteryBoxView;
  noun: string;
  tiers: TierSummary[];
  color: string;
  onClose: () => void;
  /** The buy and open buttons, where the layout puts them. */
  children: ReactNode;
}) {
  return (
    <Stack gap="md" className="md:sticky md:top-0">
      <Group justify="space-between" align="flex-start" wrap="nowrap">
        <MysteryBoxArt art={view.art} color={color} size={120} />
        <CloseButton onClick={onClose} aria-label="Close" />
      </Group>
      <div>
        <Text fw={700} size="lg">
          {view.name}
        </Text>
        {view.team && (
          <Text size="sm" c="dimmed">
            Team {view.team} only
          </Text>
        )}
      </div>
      <Text size="sm">
        You get <b>{`1 ${noun} you don't own yet`}</b>.{' '}
        {`The rarity is rolled first, then every ${noun} you don't own in that rarity is equally likely.`}
      </Text>
      <MysteryBoxOddsBar tiers={tiers} legend={false} />
      {view.packListing && <PackOdds noun={noun} pack={view.packListing} view={view} />}
      <Stack gap={4} data-testid="box-tier-odds">
        {tiers.map((t) => (
          <Group key={t.tier.id} justify="space-between" wrap="nowrap">
            <Group gap={6} wrap="nowrap">
              <span
                className="inline-block size-2 rounded-full"
                style={{ background: tierColor(t.tier) }}
              />
              <Text size="sm">{t.tier.name}</Text>
            </Group>
            <Text size="sm">
              <b>{formatChance(t.probability, 1)}</b>{' '}
              <Text component="span" size="sm" c="dimmed">
                · {t.left ? `${formatChance(t.itemProbability)} each` : 'complete'}
              </Text>
            </Text>
          </Group>
        ))}
      </Stack>
      <Text size="xs" c="dimmed">
        Your odds change as you collect: once you own every {noun} in a rarity, it drops out and the
        others share its chance.{' '}
        <Anchor href={mysteryBoxOddsPageUrl(view)} target="_blank" inherit>
          Full odds &amp; history
        </Anchor>
      </Text>
      {children}
    </Stack>
  );
}

/**
 * The odds of a pack's guaranteed box: the pack's guaranteed tiers, or once the viewer owns all of
 * those, the rarest tier they have left.
 */
function PackOdds({
  view,
  noun,
  pack,
}: {
  view: MysteryBoxView;
  noun: string;
  pack: NonNullable<MysteryBoxView['packListing']>;
}) {
  const names = guaranteedTierSummaries(view, pack.guaranteedTierIds)
    .map((t) => t.tier.name)
    .join(' or ');
  const guarantee = packGuarantee(view, pack);
  const nothingLeft = collectedCount(view).left === 0;
  return (
    <Stack gap={4} data-testid="box-pack-odds">
      <Text size="sm">
        <b>{pack.size}-pack</b> · {numberWithCommas(pack.unitAmount)} Buzz. You get {pack.size}{' '}
        boxes. The first is guaranteed {guarantee.promise}; the other {pack.size - 1} use the odds
        above.
      </Text>
      {nothingLeft ? (
        <Text size="xs" c="dimmed" data-testid="box-pack-nothing-left">
          You own everything in this box, so the pack isn&apos;t offered.
        </Text>
      ) : (
        <PackGuaranteeOdds guarantee={guarantee} names={names} noun={noun} />
      )}
    </Stack>
  );
}

function PackGuaranteeOdds({
  guarantee,
  names,
  noun,
}: {
  guarantee: ReturnType<typeof packGuarantee>;
  names: string;
  noun: string;
}) {
  return (
    <>
      {guarantee.contested && (
        <Text size="xs" c="dimmed" data-testid="box-pack-contested">
          Your unopened packs could take the last {names} {noun}: whichever guaranteed box opens
          first gets it, and the others draw from the rarest you have left.
        </Text>
      )}
      {guarantee.fellBack && (
        <Text size="xs" c="dimmed" data-testid="box-pack-fell-back">
          You own every {names} {noun}, so the guaranteed box draws from the rarest you have left.
        </Text>
      )}
      {guarantee.tiers.map((t) => (
        <Group key={t.tier.id} justify="space-between" wrap="nowrap">
          <Text size="xs" c="dimmed">
            Guaranteed box: {t.tier.name} (nothing owned)
          </Text>
          <Text size="xs">
            <b>{formatChance(t.probability, 1)}</b>
          </Text>
        </Group>
      ))}
      <Text size="xs" c="dimmed">
        If you own every {names} {noun} by the time you open the guaranteed box, it draws from the
        rarest you have left.
      </Text>
    </>
  );
}

function BoxActions({
  view,
  noun,
  buzzType,
  busy,
  onBuy,
  onBuyPack,
  onOpen,
  onOpenAll,
}: {
  view: MysteryBoxView;
  noun: string;
  buzzType: ReturnType<typeof useAvailableBuzz>[number];
  busy: boolean;
  onBuy: () => void;
  onBuyPack: () => void;
  onOpen: () => void;
  onOpenAll: () => void;
}) {
  const { left, total } = collectedCount(view);
  const actions = boxActions(view);
  const held = view.heldBoxItemIds.length;

  return (
    <Stack gap={6}>
      {actions.complete ? (
        <Badge size="lg" color="yellow" variant="light" fullWidth>
          Complete · {total} / {total}
        </Badge>
      ) : (
        <>
          {actions.canOpen && held > 1 && (
            <Button radius="xl" onClick={onOpenAll} loading={busy} data-testid="box-open-all">
              Open {held > OPEN_ALL_MAX ? OPEN_ALL_MAX : 'all'} ({held} held)
            </Button>
          )}
          {actions.canOpen && (
            <Button
              radius="xl"
              variant={held > 1 ? 'light' : 'filled'}
              onClick={onOpen}
              loading={busy}
              data-testid="box-open-held"
            >
              {held > 1 ? 'Open one' : 'Open your box'}
            </Button>
          )}
          {noun === 'ornament' &&
            ((actions.canBuy && view.listing) || (actions.canBuyPack && view.packListing)) && (
              <TreeFarmHangNotice />
            )}
          {actions.canBuy && view.listing && (
            <BuzzTransactionButton
              radius="xl"
              buzzAmount={view.listing.unitAmount}
              accountTypes={[buzzType]}
              label="Buy and open"
              loading={busy}
              onPerformTransaction={onBuy}
              data-testid="box-buy-open"
            />
          )}
          {actions.canBuyPack && view.packListing && (
            <BuzzTransactionButton
              radius="xl"
              colorType={buzzType}
              buzzAmount={view.packListing.unitAmount}
              accountTypes={[buzzType]}
              label={`Buy ${view.packListing.size} and open`}
              loading={busy}
              onPerformTransaction={onBuyPack}
              data-testid="box-buy-pack"
            />
          )}
          {actions.covered && (
            <Text size="xs" c="dimmed" ta="center">
              Your unopened {held === 1 ? 'box covers' : 'boxes cover'} everything left. Open{' '}
              {held === 1 ? 'it' : 'them'} first.
            </Text>
          )}
        </>
      )}
      <Text size="xs" c="dimmed" ta="center">
        {left} {left === 1 ? noun : `${noun}s`} left for you
        {view.listing ? ' · paid Buzz only' : ''}
      </Text>
    </Stack>
  );
}

function BoxContents({
  view,
  tiers,
  color,
}: {
  view: MysteryBoxView;
  tiers: TierSummary[];
  color: string;
}) {
  return (
    <Stack gap="lg">
      <Text fw={700}>What&apos;s inside ({view.contents.length})</Text>
      {tiers.map((t) => (
        <Stack key={t.tier.id} gap="xs" data-testid="box-tier">
          <Group gap="xs">
            <Badge
              variant="light"
              style={{ color: tierColor(t.tier), background: `${tierColor(t.tier)}22` }}
            >
              {t.tier.name}
            </Badge>
            <Text size="sm" fw={700}>
              {formatChance(t.probability, 1)}
            </Text>
            <Text size="xs" c="dimmed">
              {t.left ? `${formatChance(t.itemProbability)} each · ` : ''}
              {t.left} left of {t.contents.length}
            </Text>
          </Group>
          <SimpleGrid cols={{ base: 4, sm: 6 }} spacing={6}>
            {t.contents.map((c) => (
              <div
                key={c.contentId}
                className="relative"
                title={c.name ?? undefined}
                data-owned={!c.left}
              >
                {c.url && (
                  <HatArt
                    url={c.url}
                    fit={c.fit as EventDecorationFit | undefined}
                    width={96}
                    color={c.left ? color : undefined}
                    className={clsx(!c.left && 'opacity-35 grayscale')}
                  />
                )}
                {!c.left && (
                  <span className="absolute right-1 top-1 grid size-4 place-items-center rounded-full bg-green-7 text-white">
                    <IconCheck size={11} stroke={3} />
                  </span>
                )}
              </div>
            ))}
          </SimpleGrid>
        </Stack>
      ))}
    </Stack>
  );
}

// The shelf tile's width, so an ornament also sold there reveals from the browser's cache.
const REWARD_ART_WIDTH = 192;

function OpenStage({
  view,
  noun,
  color,
  phase,
  result,
  results,
  shelfPrices,
  busy,
  onPlace,
  onAgain,
  onOpenNext,
  onOpenAll,
  onBuyPack,
  onDone,
}: {
  view: MysteryBoxView;
  noun: string;
  color: string;
  phase: OpenPhase;
  result: OpenResult | undefined;
  results: OpenResult[];
  shelfPrices: Record<number, number>;
  busy: boolean;
  /** Absent unless the reward is an event hat: only those are placed on posts. */
  onPlace?: () => void;
  onAgain: () => void;
  onOpenNext: () => void;
  onOpenAll: () => void;
  onBuyPack: () => void;
  onDone: () => void;
}) {
  const many = results.length > 1;
  // The rarest pull sets the glow of an "Open all".
  const sorted = useMemo(() => sortByRarity(view, results), [view, results]);
  const lead = many ? sorted[0] : result;
  const tier = lead ? view.tiers.find((t) => t.id === lead.tierId) : undefined;
  const reward = result ? view.contents.find((c) => c.contentId === result.contentId) : undefined;
  const glow = tier ? tierColor(tier) : color;
  const { collected, total } = collectedCount(view);
  const shelfPrice = reward ? shelfPrices[reward.cosmeticId] : undefined;
  const actions = boxActions(view);
  // The stage covers BoxActions, so its own buy buttons need the notice too.
  const hangNotice = noun === 'ornament' &&
    ((actions.canBuy && view.listing) || (actions.canBuyPack && view.packListing)) && (
      <TreeFarmHangNotice />
    );
  const revealed = phase === 'revealed';
  const held = view.heldBoxItemIds.length;
  const [buzzType] = useAvailableBuzz();
  const buzz = useBuzzCurrencyConfig(buzzType);

  // Warm the cache from the moment the result is known, the whole show (~2s) ahead of the reveal:
  // a variant the image CDN has not made yet can take most of a second.
  const rewardUrl = reward?.url;
  useEffect(() => {
    if (!rewardUrl) return;
    new Image().src = resolveEdgeImageUrl(
      rewardUrl,
      edgeMediaOptions({ width: REWARD_ART_WIDTH })
    ).url;
  }, [rewardUrl]);
  const gridUrls = sorted
    .map((r) => view.contents.find((c) => c.contentId === r.contentId)?.url)
    .join(' ');
  useEffect(() => {
    for (const url of gridUrls.split(' ').filter(Boolean))
      new Image().src = resolveEdgeImageUrl(url, edgeMediaOptions({ width: GRID_ART_WIDTH })).url;
  }, [gridUrls]);

  return (
    <div
      className="absolute inset-0 z-10 rounded-[inherit]"
      style={{ background: 'radial-gradient(circle at 50% 45%, #2a1220, #0e0e10 70%)' }}
      data-testid="box-stage"
      data-phase={phase}
      aria-live="polite"
    >
      <div
        className={clsx(styles.stageView, 'flex flex-col items-center justify-center gap-4 p-6')}
        data-testid="box-stage-view"
      >
        <div
          className={styles.glow}
          style={{ '--glow': glow } as CSSProperties}
          data-on={phase === 'glowing' || phase === 'lidOff' || revealed}
        />
        {!revealed && (
          <>
            <MysteryBoxArt
              art={view.art}
              color={color}
              size={160}
              shaking={phase === 'shaking' || phase === 'glowing'}
              lidOff={phase === 'lidOff'}
              open={phase === 'lidOff'}
            />
            <Text c="white" fw={600} mih={22}>
              {PHASE_MESSAGE[phase] ?? ''}
            </Text>
          </>
        )}
        {revealed && many && (
          <Stack
            align="center"
            gap="md"
            className="relative w-full max-w-2xl"
            data-testid="box-grid"
          >
            <Text c="white" fw={800} size="lg" ta="center">
              Your {sorted.length} {noun}s
            </Text>
            <div className={styles.grid}>
              {sorted.map((r, i) => (
                <GridTile key={r.boxItemId} view={view} result={r} color={color} index={i} />
              ))}
            </div>
            {hangNotice}
            <Group gap="xs" justify="center">
              {actions.canOpen && (
                <Button
                  color={buzz.color}
                  onClick={onOpenAll}
                  loading={busy}
                  data-testid="box-grid-open-all"
                >
                  Open {held > OPEN_ALL_MAX ? OPEN_ALL_MAX : 'all'} ({held} left)
                </Button>
              )}
              {!actions.canOpen && actions.canBuyPack && view.packListing && (
                <Button
                  color={buzz.color}
                  onClick={onBuyPack}
                  loading={busy}
                  data-testid="box-grid-again"
                >
                  Open another {view.packListing.size} ·{' '}
                  {numberWithCommas(view.packListing.unitAmount)}
                </Button>
              )}
              <Button variant="default" onClick={onDone}>
                Done
              </Button>
            </Group>
            <Text size="sm" c="white">
              <b>{collected}</b> / {total} {view.team ? `Team ${view.team} ` : ''}
              {noun}s collected
            </Text>
          </Stack>
        )}
        {revealed && !many && result && (
          <Stack align="center" gap="sm" className={clsx('relative', styles.reveal)}>
            {tier && (
              <Badge
                size="lg"
                variant="filled"
                style={{ background: `${tierColor(tier)}33`, color: tierColor(tier) }}
              >
                {tier.name} · {formatChance(revealChance(result.odds))} chance
              </Badge>
            )}
            {result.guaranteed && (
              <Text size="xs" c="yellow" fw={700} data-testid="box-guaranteed">
                Guaranteed pull
              </Text>
            )}
            <div className="w-44">
              {reward?.url && (
                <HatArt
                  url={reward.url}
                  fit={reward.fit as EventDecorationFit | undefined}
                  color={glow}
                  width={REWARD_ART_WIDTH}
                  loading="eager"
                  onError={() =>
                    reportApplicationError(new Error('mystery box reward art failed to load'), {
                      name: 'mystery-box-reveal-art',
                      message: `cosmeticId=${reward.cosmeticId} url=${reward.url}`,
                    })
                  }
                  className="!bg-transparent"
                />
              )}
            </div>
            <Text c="white" fw={800} size="xl" ta="center">
              {reward?.name ?? `A new ${noun}`}
            </Text>
            {!view.seller && (
              <Text size="sm" c="dimmed">
                {shelfPrice
                  ? `Also on the shelf at ${numberWithCommas(shelfPrice)} Buzz`
                  : 'Only in the Mystery Box'}
              </Text>
            )}
            {hangNotice}
            <Group gap="xs" justify="center">
              {onPlace && (
                <Button onClick={onPlace} data-testid="box-place">
                  Put it on a post
                </Button>
              )}
              {actions.canOpen && (
                <Button
                  color={buzz.color}
                  onClick={onOpenNext}
                  loading={busy}
                  data-testid="box-next"
                >
                  Open next ({held} left)
                </Button>
              )}
              {actions.canOpen && held > 1 && (
                <Button
                  color={buzz.color}
                  variant="light"
                  onClick={onOpenAll}
                  loading={busy}
                  data-testid="box-next-all"
                >
                  Open {held > OPEN_ALL_MAX ? OPEN_ALL_MAX : 'all'}
                </Button>
              )}
              {actions.canBuy && view.listing && (
                <Button color={buzz.color} onClick={onAgain} loading={busy} data-testid="box-again">
                  Open another · {numberWithCommas(view.listing.unitAmount)}
                </Button>
              )}
              <Button variant="default" onClick={onDone}>
                Done
              </Button>
            </Group>
            <Text size="sm" c="white">
              <b>{collected}</b> / {total} {view.team ? `Team ${view.team} ` : ''}
              {noun}s collected
            </Text>
          </Stack>
        )}
        {revealed && lead && <Confetti color={glow} />}
      </div>
    </div>
  );
}

type OpenResult = NonNullable<ReturnType<typeof useMysteryBoxOpen>['result']>;

const GRID_ART_WIDTH = 128;
// The gap between two tiles popping open, in seconds.
const GRID_STAGGER = 0.12;

/** One box of an "Open all": the closed box pops, and its reward lands in a rarity frame. */
function GridTile({
  view,
  result,
  color,
  index,
}: {
  view: MysteryBoxView;
  result: OpenResult;
  color: string;
  index: number;
}) {
  const tier = view.tiers.find((t) => t.id === result.tierId);
  const reward = view.contents.find((c) => c.contentId === result.contentId);
  const frame = tier ? tierColor(tier) : color;
  return (
    <div
      className={styles.gridTile}
      style={{ '--frame': frame, '--delay': `${index * GRID_STAGGER}s` } as CSSProperties}
      title={`${reward?.name ?? 'A new reward'} · ${tier?.name ?? ''} · ${formatChance(
        revealChance(result.odds)
      )} chance`}
      data-testid="box-grid-tile"
      data-tier={tier?.name}
    >
      <div className={styles.gridBox} aria-hidden>
        <MysteryBoxArt art={view.art} color={color} size={GRID_ART_WIDTH / 2} />
      </div>
      <div className={styles.gridReward}>
        {reward?.url && (
          <HatArt
            url={reward.url}
            fit={reward.fit as EventDecorationFit | undefined}
            color={frame}
            width={GRID_ART_WIDTH}
            loading="eager"
            className="!bg-transparent"
          />
        )}
        <Text size="xs" c="white" fw={700} lineClamp={1} ta="center">
          {reward?.name ?? 'A new reward'}
        </Text>
        <Text size="10px" fw={700} ta="center" style={{ color: frame }}>
          {tier?.name}
          {result.guaranteed ? ' · Guaranteed' : ''}
        </Text>
      </div>
    </div>
  );
}

const CONFETTI = Array.from({ length: 36 }, (_, i) => {
  const angle = (i / 36) * Math.PI * 2;
  const reach = 120 + ((i * 53) % 160);
  return { x: Math.cos(angle) * reach, y: Math.sin(angle) * reach, delay: ((i * 7) % 15) / 100 };
});

function Confetti({ color }: { color: string }) {
  const colors = [color, '#f06595', '#ffd43b', '#ffffff'];
  return (
    <div className={styles.burst} aria-hidden>
      {CONFETTI.map((p, i) => (
        <i
          key={i}
          style={
            {
              '--x': `${p.x}px`,
              '--y': `${p.y}px`,
              background: colors[i % colors.length],
              animationDelay: `${p.delay}s`,
            } as CSSProperties
          }
        />
      ))}
    </div>
  );
}
