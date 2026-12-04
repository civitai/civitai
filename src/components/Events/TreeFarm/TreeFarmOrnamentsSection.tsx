import { Button, Text } from '@mantine/core';
import { IconCheck, IconGift, IconSnowflake } from '@tabler/icons-react';
import clsx from 'clsx';
import { useMemo, useState } from 'react';
import { EdgeImage } from '~/components/EdgeMedia/EdgeImage';
import { EdgeMedia } from '~/components/EdgeMedia/EdgeMedia';
import { EventSectionHeading } from '~/components/Events/ScoredEvent/EventSectionHeading';
import { LoginRedirect } from '~/components/LoginRedirect/LoginRedirect';
import { formatDate } from '~/utils/date-helpers';
import styles from './TreeFarm.module.scss';
import {
  useClaimStarter,
  useTreeFarmAccess,
  useTreeFarmMine,
  useTreeFarmStarters,
} from './tree-farm.data';
import { startHangAndReveal, useEnsureOrnamentOwned } from './tree-farm.hang';
import { firstOpenTree, nextOrnament } from './tree-farm.utils';
import type { TreeFarmStarter, TreeFarmTree } from './tree-farm.types';
import { TREE_FARM_ART } from './tree-farm.types';

const SWATCH: Record<string, string> = {
  red: '#e03131',
  green: '#2f9e44',
  blue: '#339af0',
  gold: '#fcc419',
  purple: '#9c36b5',
  pink: '#f06595',
};
const label = (v: string) => v.replace(/-/g, ' ');

const dataOf = (s: TreeFarmStarter) => s.data as { shape: string; color: string; url?: string };

export function TreeFarmOrnamentsSection({
  trees,
  signedIn,
}: {
  trees: TreeFarmTree[];
  signedIn: boolean;
}) {
  const { data: mine } = useTreeFarmMine();
  const { canPlay } = useTreeFarmAccess();
  const open = firstOpenTree(trees);
  const ornament = nextOrnament(mine);
  const ensureOwned = useEnsureOrnamentOwned();
  const hang = async () => {
    if (open && ornament != null && (await ensureOwned(ornament)))
      startHangAndReveal(open, ornament);
  };
  const needsStarter = signedIn && mine.starterCosmeticId == null;

  return (
    <section className="flex flex-col gap-4" aria-label="Your ornaments">
      <EventSectionHeading
        icon={IconGift}
        color="red"
        title="Your ornaments"
        subtitle="Each ornament you own can be hung once a day."
      />
      <div
        className={clsx(styles.surface, 'flex flex-col gap-4 rounded-2xl', !needsStarter && 'p-4')}
      >
        {needsStarter ? (
          <StarterPicker />
        ) : (
          <>
            <div className="flex flex-col gap-3 @sm:flex-row @sm:items-center">
              <div className="min-w-0 flex-1">
                <Text fw={800} className="text-lg">
                  {!signedIn ? 'Sign in to hang ornaments' : `${mine.readyToday} ready today`}
                </Text>
                {signedIn && mine.readyToday === 0 && (
                  <Text size="sm" c="gray.3">
                    Ready again {formatDate(mine.nextResetAt, 'MMM D, h:mm A')}
                  </Text>
                )}
              </div>
              <LoginRedirect reason="perform-action">
                <Button
                  radius="xl"
                  color="red"
                  size="md"
                  leftSection={<IconSnowflake size={18} />}
                  disabled={!canPlay || !open || (signedIn && mine.readyToday === 0)}
                  onClick={signedIn ? hang : undefined}
                  className="max-@sm:w-full"
                >
                  Hang your ornament
                </Button>
              </LoginRedirect>
            </div>
            {signedIn && (
              <ul className="m-0 flex list-none flex-wrap gap-2 p-0" aria-label="Owned ornaments">
                {mine.ornaments.map((o) => (
                  <li
                    key={o.cosmeticId}
                    className={clsx(
                      styles.tile,
                      'flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-bold',
                      o.hungToday && 'opacity-60'
                    )}
                  >
                    {o.hungToday ? 'Used today' : 'Ready'}
                    {!o.hungToday && <IconCheck size={14} />}
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </div>
    </section>
  );
}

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
    <div className="grid @sm:grid-cols-[1fr_1.1fr]">
      <div className="relative min-h-[240px] @sm:min-h-[320px]">
        <EdgeMedia
          src={TREE_FARM_ART.starter}
          width={900}
          alt=""
          className="absolute inset-0 size-full object-cover object-left"
        />
        <div
          aria-hidden
          className="to-indigo-9 @sm:to-indigo-9/90 absolute inset-0 bg-gradient-to-b from-transparent @sm:bg-gradient-to-r"
        />
        <div className="relative flex h-full flex-col items-center justify-start pt-2">
          <div className="h-8 w-px bg-gray-2" aria-hidden />
          {pickUrl ? (
            <EdgeImage
              src={pickUrl}
              alt={pick?.name ?? 'Your starter ornament'}
              options={{ height: 320, optimized: true }}
              style={{
                height: 150,
                width: 'auto',
                filter: 'drop-shadow(0 10px 22px rgba(0,0,0,.5))',
              }}
            />
          ) : (
            <div className="h-[150px]" />
          )}
          <Text fw={800} className="absolute bottom-3 text-lg drop-shadow">
            {pick?.name ?? ''}
          </Text>
        </div>
      </div>
      <div className="flex flex-col gap-3 p-4">
        <Text fw={800} className="text-lg">
          Pick your starter ornament
        </Text>
        <Text size="sm" c="gray.3">
          Free, and yours to keep. Choose a shape and a color; you can hang it once a day.
        </Text>
        <Text size="xs" fw={700} tt="uppercase" c="gray.4">
          Shape
        </Text>
        <div role="radiogroup" aria-label="Shape" className="grid grid-cols-6 gap-2">
          {shapes.map((sh) => {
            const url = (() => {
              const s = find(sh, color);
              return s ? dataOf(s).url : undefined;
            })();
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
                  'flex min-h-[56px] flex-col items-center justify-center gap-0.5 rounded-xl p-1',
                  sh === shape && 'ring-2 ring-yellow-4'
                )}
              >
                {url && (
                  <EdgeImage
                    src={url}
                    alt=""
                    options={{ height: 96, optimized: true }}
                    style={{ height: 32, width: 'auto' }}
                  />
                )}
                <span className="text-[10px] font-bold capitalize @sm:whitespace-nowrap">
                  {label(sh)}
                </span>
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
                'size-10 rounded-full border-2 border-white/40 shadow-inner',
                co === color && 'ring-offset-indigo-9 ring-2 ring-yellow-4 ring-offset-2'
              )}
            />
          ))}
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
          Keep {pick?.name?.toLowerCase() ?? 'ornament'}
        </Button>
      </div>
    </div>
  );
}
