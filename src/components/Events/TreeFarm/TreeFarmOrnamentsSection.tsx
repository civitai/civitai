import { Button, Text } from '@mantine/core';
import { IconCheck, IconGift, IconSnowflake } from '@tabler/icons-react';
import clsx from 'clsx';
import { useMemo, useState } from 'react';
import { dialogStore } from '~/components/Dialog/dialogStore';
import { EventSectionHeading } from '~/components/Events/ScoredEvent/EventSectionHeading';
import { LoginRedirect } from '~/components/LoginRedirect/LoginRedirect';
import { formatDate } from '~/utils/date-helpers';
import styles from './TreeFarm.module.scss';
import TreeFarmTreeModal from './TreeFarmTreeModal';
import {
  useClaimStarter,
  useTreeFarmAccess,
  useTreeFarmMine,
  useTreeFarmStarters,
} from './tree-farm.data';
import type { TreeFarmStarter, TreeFarmTree } from './tree-farm.types';

/** First tree still taking ornaments, the one the hang button opens. */
export const firstOpenTree = (trees: TreeFarmTree[]) => trees.find((t) => t.status === 'line');

const dataOf = (s: TreeFarmStarter) => s.data as { shape: string; color: string };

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
  const hang = () =>
    open && dialogStore.trigger({ component: TreeFarmTreeModal, props: { tree: open } });
  const needsStarter = signedIn && mine.starterCosmeticId == null;

  return (
    <section className="flex flex-col gap-4" aria-label="Your ornaments">
      <EventSectionHeading
        icon={IconGift}
        color="red"
        title="Your ornaments"
        subtitle="Each ornament you own can be hung once a day."
      />
      <div className={clsx(styles.surface, 'flex flex-col gap-4 rounded-2xl p-4')}>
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
  const shapes = useMemo(() => [...new Set(starters.map((s) => dataOf(s).shape))], [starters]);
  const colors = useMemo(() => [...new Set(starters.map((s) => dataOf(s).color))], [starters]);
  const [shape, setShape] = useState(shapes[0]);
  const [color, setColor] = useState(colors[0]);
  const pick = starters.find((s) => dataOf(s).shape === shape && dataOf(s).color === color);

  const chips = (label: string, values: string[], value: string, set: (v: string) => void) => (
    <div role="radiogroup" aria-label={label} className="flex flex-wrap gap-2">
      {values.map((v) => (
        <button
          key={v}
          type="button"
          role="radio"
          aria-checked={v === value}
          onClick={() => set(v)}
          className={clsx(
            styles.tile,
            'min-h-[44px] rounded-full px-4 text-sm font-bold',
            v === value && 'ring-2 ring-yellow-4'
          )}
        >
          {v}
        </button>
      ))}
    </div>
  );

  return (
    <div className="flex flex-col gap-3">
      <Text fw={800} className="text-lg">
        Pick your starter ornament
      </Text>
      <Text size="sm" c="gray.3">
        Free, and yours to keep. Choose a shape and a color; you can hang it once a day.
      </Text>
      {chips('Shape', shapes, shape, setShape)}
      {chips('Color', colors, color, setColor)}
      <Button
        radius="xl"
        color="red"
        loading={pending}
        disabled={!pick || !canPlay}
        onClick={() => pick && claim(pick.id)}
        className="self-start max-@sm:w-full"
      >
        Keep {pick?.name ?? 'ornament'}
      </Button>
    </div>
  );
}
