import { Switch, Text } from '@mantine/core';
import { IconCat } from '@tabler/icons-react';
import clsx from 'clsx';
import styles from './TreeFarm.module.scss';
import type { TreeFarmAutoHang } from './tree-farm.types';

type CivchanState = 'offMany' | 'offMember' | 'on' | 'ineligible';

/** Which line Civchan says; null when she has nothing to offer this player. */
export function civchanState(a: TreeFarmAutoHang | null | undefined): CivchanState | null {
  if (!a) return null;
  if (!a.eligible) return a.on ? 'ineligible' : null;
  if (a.on) return 'on';
  // The server looks membership up only at or below the free threshold, so member implies few.
  return a.member ? 'offMember' : 'offMany';
}

const LINES: Record<CivchanState, string> = {
  offMany: "Hey, you've got a lot of ornaments. Would you like me to help you hang them?",
  offMember: 'Want me to hang your ornaments for you each day?',
  on: "I'm on it! I'll hang your ornaments every day. Don't want me to hang one? Tap my little icon on it.",
  ineligible: "I can't hang for you right now.",
};

/** The strip under "Your ornaments" where Civchan offers to hang. Art: IconCat until hq:tree_farm_art_ay4x. */
export function TreeFarmCivchanSlice({
  autoHang,
  pending,
  onChange,
}: {
  autoHang: TreeFarmAutoHang;
  pending: boolean;
  onChange: (on: boolean) => void;
}) {
  const state = civchanState(autoHang);
  if (!state) return null;
  const hers = Math.max(0, autoHang.ornaments - autoHang.optedOut.length);
  return (
    <div
      data-testid="civchan-slice"
      className={clsx(styles.surface, 'flex items-center gap-3 rounded-2xl p-3 @sm:gap-4')}
    >
      <div className="grid size-14 flex-none place-items-center rounded-full bg-red-1 text-red-7 dark:bg-red-9/40 dark:text-red-3">
        <IconCat size={32} stroke={1.75} />
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <Text size="sm" fw={600}>
          {LINES[state]}
        </Text>
        {state === 'on' && (
          <Text size="xs" c="dimmed" data-testid="civchan-hung-today">
            I hung {autoHang.hungByCivchanToday} of your {hers} today.
          </Text>
        )}
      </div>
      <Switch
        aria-label="Civchan hangs my ornaments"
        checked={autoHang.on}
        disabled={pending}
        onChange={(e) => onChange(e.currentTarget.checked)}
        color="red"
        size="md"
      />
    </div>
  );
}
