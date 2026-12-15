import { Switch, Text } from '@mantine/core';
import clsx from 'clsx';
import { useState } from 'react';
import { FEATURE_NOTICES } from '~/components/Alerts/notice-registry';
import { useFeatureNotice } from '~/components/Alerts/useFeatureNotice';
import { EdgeImage } from '~/components/EdgeMedia/EdgeImage';
import styles from './TreeFarm.module.scss';
import { TreeFarmCivchanExplainer } from './TreeFarmCivchanExplainer';
import { TreeFarmCivchanHangs } from './TreeFarmCivchanHangs';
import type { TreeFarmAutoHang, TreeFarmMyOrnament } from './tree-farm.types';
import { TREE_FARM_ART } from './tree-farm.types';

type CivchanState = 'offMany' | 'offMember' | 'on' | 'ineligible';

/** Which line Civchan says; null when she has nothing to offer this player. */
export function civchanState(a: TreeFarmAutoHang | null | undefined): CivchanState | null {
  if (!a) return null;
  if (!a.eligible) return a.on ? 'ineligible' : null;
  if (a.on) return 'on';
  // The server looks membership up only at or below the free threshold, so member implies few.
  return a.member ? 'offMember' : 'offMany';
}

/**
 * The "of your N" in "I hung X of your N today". An ornament opted out after she hung it today still
 * counts toward X, so N never drops below X.
 */
export function civchanHangTotal(a: TreeFarmAutoHang) {
  return Math.max(a.hungByCivchanToday, a.ornaments - a.optedOut.length);
}

const hungLine = (a: TreeFarmAutoHang) =>
  `I hung ${a.hungByCivchanToday} of your ${civchanHangTotal(a)} today.`;

const LINES: Record<CivchanState, string> = {
  offMany: "Hey, you've got a lot of ornaments. Would you like me to help you hang them?",
  offMember: 'Want me to hang your ornaments for you each day?',
  on: "I'm on it! I'll hang your ornaments every day. Don't want me to hang one? Tap my little icon on it.",
  ineligible: "I can't hang for you right now.",
};

/** The strip under "Your ornaments" where Civchan offers to hang. */
export function TreeFarmCivchanSlice({
  autoHang,
  ornaments,
  pending,
  onChange,
}: {
  autoHang: TreeFarmAutoHang;
  /** The viewer's ornaments, for the art in the list of where she hung them. */
  ornaments: TreeFarmMyOrnament[];
  pending: boolean;
  /** `onSaved` runs once the server has accepted the change. */
  onChange: (on: boolean, onSaved?: () => void) => void;
}) {
  const explainer = useFeatureNotice(FEATURE_NOTICES.civchanExplainer);
  const [explaining, setExplaining] = useState(false);
  const state = civchanState(autoHang);
  if (!state) return null;
  // Opens only after the server accepts, so a refused turn-on doesn't use up the explainer.
  const change = (on: boolean) =>
    onChange(
      on,
      on && explainer.hasSettings && !explainer.isDismissed ? () => setExplaining(true) : undefined
    );
  const closeExplainer = () => {
    setExplaining(false);
    explainer.dismiss();
  };
  return (
    <div
      data-testid="civchan-slice"
      className={clsx(styles.surface, 'mt-6 flex items-center gap-3 rounded-2xl p-3 @sm:gap-4')}
      // She stands out over the top edge, which .surface would clip.
      style={{ overflow: 'visible' }}
    >
      <EdgeImage
        src={TREE_FARM_ART.civchan}
        alt="Civchan"
        options={{ width: 192, anim: false, optimized: true }}
        className="-mb-3 -mt-12 h-28 w-auto flex-none self-end drop-shadow-lg"
      />
      <div className="flex min-w-0 flex-1 flex-col items-start gap-2 @sm:flex-row @sm:items-center @sm:gap-4">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <Text size="sm" fw={600}>
            {LINES[state]}
          </Text>
          {state === 'on' &&
            (autoHang.hungByCivchanToday > 0 ? (
              <TreeFarmCivchanHangs
                label={hungLine(autoHang)}
                total={autoHang.hungByCivchanToday}
                ornaments={ornaments}
              />
            ) : (
              <Text size="xs" className="text-white/70" data-testid="civchan-hung-today">
                {hungLine(autoHang)}
              </Text>
            ))}
        </div>
        <Switch
          aria-label="Civchan hangs my ornaments"
          checked={autoHang.on}
          disabled={pending}
          onChange={(e) => change(e.currentTarget.checked)}
          color="pink"
          size="lg"
          onLabel="On"
          offLabel="Off"
        />
      </div>
      <TreeFarmCivchanExplainer opened={explaining} onClose={closeExplainer} />
    </div>
  );
}
