import { Button, SimpleGrid, Text, useMatches } from '@mantine/core';
import { IconGift } from '@tabler/icons-react';
import clsx from 'clsx';
import { memo, useMemo, useState } from 'react';
import { EdgeImage } from '~/components/EdgeMedia/EdgeImage';
import { EdgeMedia } from '~/components/EdgeMedia/EdgeMedia';
import { EventJoinHero } from '~/components/Events/ScoredEvent/EventHowItWorks';
import type { EventStep } from '~/components/Events/ScoredEvent/EventHowItWorks';
import { EventSectionHeading } from '~/components/Events/ScoredEvent/EventSectionHeading';
import { ShowcaseHatButton } from '~/components/Events/ScoredEvent/ShowcaseHatPicker';
import { LoginRedirect } from '~/components/LoginRedirect/LoginRedirect';
import { formatDate } from '~/utils/date-helpers';
import styles from './TreeFarm.module.scss';
import {
  useClaimStarter,
  useTreeFarmAccess,
  useTreeFarmAutoHangToggles,
  useTreeFarmMine,
  useTreeFarmStarters,
} from './tree-farm.data';
import { TreeFarmCivchanSlice } from './TreeFarmCivchanSlice';
import { TreeFarmOrnamentCard } from './TreeFarmOrnamentCard';
import { orderOrnaments } from './tree-farm.utils';
import type { TreeFarmStarter } from './tree-farm.types';
import { TREE_CAPACITY, TREE_FARM_ART, TREE_FARM_EVENT } from './tree-farm.types';

const SWATCH: Record<string, string> = {
  red: '#e03131',
  green: '#2f9e44',
  blue: '#339af0',
  gold: '#fcc419',
  purple: '#9c36b5',
  pink: '#f06595',
};
const JOIN_STEPS: EventStep[] = [
  {
    title: 'Claim a free ornament',
    description: 'Pick a shape and a color. It is yours to keep and costs nothing.',
  },
  {
    title: 'Hang it once a day',
    description: 'Each ornament goes on a tree once a day. Come back each day to place it again.',
  },
  {
    title: 'Trees ship, everyone wins',
    description: `At ${TREE_CAPACITY} ornaments a tree ships. Every ship unlocks milestone cosmetics for everyone.`,
  },
];
const label = (v: string) => v.replace(/-/g, ' ');
const COLS = { base: 2, xs: 3, sm: 4, md: 5, lg: 6 };
const COLLAPSED_ROWS = 2;

const dataOf = (s: TreeFarmStarter) => s.data as { shape: string; color: string; url?: string };

export const TreeFarmOrnamentsSection = memo(function TreeFarmOrnamentsSection({
  signedIn,
}: {
  signedIn: boolean;
}) {
  const { data: mine } = useTreeFarmMine();
  const { canPlay } = useTreeFarmAccess();
  const needsStarter = signedIn && mine.starterCosmeticId == null;

  const cards = signedIn && !needsStarter;
  const civchan = useTreeFarmAutoHangToggles();
  const autoHang = cards ? mine.autoHang : null;
  const optedOut = new Set(autoHang?.optedOut);
  const [showAll, setShowAll] = useState(false);
  const collapsedCount = useMatches(COLS) * COLLAPSED_ROWS;
  const ordered = orderOrnaments(mine.ornaments);
  const shown = showAll ? ordered : ordered.slice(0, collapsedCount);
  return (
    <section className="flex flex-col gap-4" aria-label="Your ornaments">
      <EventSectionHeading
        icon={IconGift}
        color="red"
        title="Your ornaments"
        subtitle="Each ornament you own can be hung once a day."
      >
        {cards && canPlay && mine.ornaments.length > 0 && (
          <ShowcaseHatButton event={TREE_FARM_EVENT} />
        )}
      </EventSectionHeading>
      {needsStarter ? (
        <div className={clsx(styles.surface, 'flex flex-col gap-4 rounded-2xl')}>
          <StarterPicker />
        </div>
      ) : cards ? (
        <>
          {autoHang && (
            <TreeFarmCivchanSlice
              autoHang={autoHang}
              ornaments={mine.ornaments}
              pending={civchan.pending}
              onChange={civchan.setOn}
            />
          )}
          <SimpleGrid cols={COLS} spacing="sm" data-testid="my-ornaments-grid">
            {shown.map((o) => (
              <TreeFarmOrnamentCard
                key={o.cosmeticId}
                ornament={o}
                resetLabel={formatDate(mine.nextResetAt, 'MMM D, h:mm A')}
                civchan={
                  autoHang?.on && autoHang.eligible
                    ? {
                        hangs: !optedOut.has(o.cosmeticId),
                        disabled: civchan.ornamentPending,
                        onToggle: () =>
                          civchan.setOrnament(o.cosmeticId, optedOut.has(o.cosmeticId)),
                      }
                    : undefined
                }
              />
            ))}
          </SimpleGrid>
          {ordered.length > collapsedCount && (
            <Button
              variant="subtle"
              radius="xl"
              className="self-center"
              onClick={() => setShowAll((v) => !v)}
            >
              {showAll ? 'Show fewer' : `Show all ${ordered.length}`}
            </Button>
          )}
        </>
      ) : (
        <LoginRedirect reason="perform-action">
          <Button radius="xl" className="self-start">
            Sign in to see and hang your ornaments
          </Button>
        </LoginRedirect>
      )}
    </section>
  );
});

function StarterPicker() {
  const { data: starters } = useTreeFarmStarters();
  const { claim, pending } = useClaimStarter();
  const { canPlay } = useTreeFarmAccess();
  return (
    <StarterPickerView starters={starters} pending={pending} canPlay={canPlay} onClaim={claim} />
  );
}

export function StarterPickerView({
  starters,
  pending,
  canPlay,
  onClaim,
}: {
  starters: TreeFarmStarter[];
  pending: boolean;
  canPlay: boolean;
  onClaim: (cosmeticId: number) => void;
}) {
  const shapes = useMemo(() => [...new Set(starters.map((s) => dataOf(s).shape))], [starters]);
  const colors = useMemo(() => [...new Set(starters.map((s) => dataOf(s).color))], [starters]);
  // Defaults are derived, not stored: the starters load after the first render.
  const [chosenShape, setShape] = useState<string>();
  const [chosenColor, setColor] = useState<string>();
  const shape = chosenShape ?? shapes[0];
  const color = chosenColor ?? colors[0];
  const find = (sh: string, co: string) =>
    starters.find((s) => dataOf(s).shape === sh && dataOf(s).color === co);
  const pick = find(shape, color);
  const pickUrl = pick ? dataOf(pick).url : undefined;

  return (
    <EventJoinHero
      art={
        <EdgeMedia
          src={TREE_FARM_ART.starter}
          width={1600}
          alt=""
          className="absolute inset-0 size-full object-cover object-left @md:object-right"
        />
      }
      eyebrow="Step 1 of 3"
      title="Pick your first ornament, hang it on a tree"
      description={`Free and yours to keep. A tree ships at ${TREE_CAPACITY} ornaments, and every ship unlocks milestone cosmetics for everyone.`}
      steps={JOIN_STEPS}
    >
      <div
        className={clsx(
          styles.tile,
          'flex flex-col gap-3 rounded-xl bg-dark-9/80 p-3 @sm:flex-row @sm:items-stretch'
        )}
      >
        <div className="flex min-w-0 flex-1 flex-col gap-2">
          <Text size="xs" fw={700} tt="uppercase" c="gray.4">
            Shape
          </Text>
          <div role="radiogroup" aria-label="Shape" className="grid grid-cols-3 gap-2">
            {shapes.map((sh) => {
              const s = find(sh, color);
              const url = s ? dataOf(s).url : undefined;
              return (
                <button
                  key={sh}
                  type="button"
                  role="radio"
                  aria-checked={sh === shape}
                  aria-label={label(sh)}
                  onClick={() => setShape(sh)}
                  className={clsx(
                    styles.tile,
                    'flex min-h-[56px] items-center justify-center rounded-xl p-1',
                    sh === shape && 'ring-2 ring-yellow-4'
                  )}
                >
                  {url && (
                    <EdgeImage
                      src={url}
                      alt=""
                      options={{ height: 96, optimized: true }}
                      style={{ height: 40, width: 'auto' }}
                    />
                  )}
                </button>
              );
            })}
          </div>
          <Text size="xs" fw={700} tt="uppercase" c="gray.4">
            Color
          </Text>
          <div role="radiogroup" aria-label="Color" className="flex flex-wrap gap-2">
            {colors.map((co) => (
              <button
                key={co}
                type="button"
                role="radio"
                aria-checked={co === color}
                aria-label={co}
                onClick={() => setColor(co)}
                style={{ background: SWATCH[co] ?? co }}
                className={clsx(
                  'size-9 rounded-full border-2 border-white/40 shadow-inner',
                  co === color && 'ring-offset-indigo-9 ring-2 ring-yellow-4 ring-offset-2'
                )}
              />
            ))}
          </div>
        </div>
        <div
          className={clsx(
            styles.tile,
            'flex flex-none items-center justify-center rounded-xl p-3 @sm:w-[170px]'
          )}
        >
          {pickUrl && (
            <EdgeImage
              src={pickUrl}
              alt={pick?.name ?? 'Your starter ornament'}
              options={{ height: 320, optimized: true }}
              style={{
                height: 96,
                width: 'auto',
                filter: 'drop-shadow(0 8px 16px rgba(0,0,0,.5))',
              }}
            />
          )}
        </div>
      </div>
      <Button
        radius="xl"
        color="yellow"
        c="dark.9"
        loading={pending}
        disabled={!pick || !canPlay}
        onClick={() => pick && onClaim(pick.id)}
        className="max-@sm:w-full self-start"
      >
        Claim ornament
      </Button>
    </EventJoinHero>
  );
}
