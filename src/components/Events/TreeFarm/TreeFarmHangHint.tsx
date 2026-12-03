import { Button } from '@mantine/core';
import { IconGift } from '@tabler/icons-react';
import { useEffect, useState } from 'react';

const DISMISSED_KEY = 'tree-farm-2026-hang-hint-dismissed';

const read = () => {
  try {
    return localStorage.getItem(DISMISSED_KEY) === '1';
  } catch {
    return false;
  }
};

/** Shown above the line once a player owns an ornament, until they dismiss it. */
export function TreeFarmHangHint() {
  // Hidden until mounted so the server and first client render agree.
  const [dismissed, setDismissed] = useState(true);
  useEffect(() => setDismissed(read()), []);
  if (dismissed) return null;
  return (
    <div className="flex items-center gap-3 rounded-2xl border border-yellow-400/50 bg-yellow-400/10 px-4 py-3">
      <IconGift size={22} aria-hidden className="shrink-0 text-yellow-300" />
      <div className="min-w-0 flex-1">
        <div className="font-semibold">Time to hang your ornament</div>
        <div className="text-sm text-gray-300">
          Pick one under a tree, drag it where you like, then press Place.
        </div>
      </div>
      <Button
        variant="default"
        radius="xl"
        size="compact-md"
        onClick={() => {
          setDismissed(true);
          try {
            localStorage.setItem(DISMISSED_KEY, '1');
          } catch {
            // Dismissal then lasts until the page reloads, which is fine for a hint.
          }
        }}
      >
        Got it
      </Button>
    </div>
  );
}
