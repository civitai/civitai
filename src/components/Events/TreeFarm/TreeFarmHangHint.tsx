import { Button } from '@mantine/core';
import { useLocalStorage } from '@mantine/hooks';
import { IconGift } from '@tabler/icons-react';
import { useEffect } from 'react';
import { useTreeFarmMine } from './tree-farm.data';

/**
 * A nudge for a player with an ornament left to hang and none hung today. It only knows today's
 * hangs, so a returning player who hasn't hung yet today sees it until they hang or press Got it.
 */
export function TreeFarmHangHint() {
  const { data: mine } = useTreeFarmMine();
  const [dismissed, setDismissed] = useLocalStorage({
    key: 'tree-farm-2026-hang-hint-dismissed',
    defaultValue: false,
    getInitialValueInEffect: true,
  });
  const hasHung = mine.ornaments.some((o) => o.hungToday);
  const hasHangable = mine.ornaments.some((o) => !o.hungToday);
  useEffect(() => {
    if (hasHung) setDismissed(true);
  }, [hasHung, setDismissed]);
  if (dismissed || hasHung || !hasHangable) return null;
  return (
    <div className="flex items-center gap-3 rounded-2xl border border-yellow-400/50 bg-yellow-400/10 px-4 py-3">
      <IconGift size={22} aria-hidden className="shrink-0 text-yellow-300" />
      <div className="min-w-0 flex-1">
        <div className="font-semibold">Time to hang your ornament</div>
        <div className="text-sm text-gray-300">
          Pick one under a tree, drag it where you like, then press Place.
        </div>
      </div>
      <Button variant="default" radius="xl" size="compact-md" onClick={() => setDismissed(true)}>
        Got it
      </Button>
    </div>
  );
}
