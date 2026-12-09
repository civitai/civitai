import { backend, browser } from '$lib/host';
import {
  chargeSplit,
  chargeSplits,
  matureSpend,
  type ChargeSplit,
  type Spend,
} from '$lib/mature-charge';
import { buzzMode } from '$lib/buzz-mode.svelte';

// The live header balance. Module-scope `$state`, but only ever WRITTEN in the browser (seed/refresh guard
// on `browser`), so it never holds one user's balance during another user's SSR render — the same
// invariant that keeps `buzz-mode.svelte.ts` safe. On the server it stays null and the header renders from
// the load-provided prop instead.
export type Balances = { yellow: number; green: number; blue: number };

let balances = $state<Balances | null>(null);

export const buzzBalance = {
  get value(): Balances | null {
    return balances;
  },
  /** Seed once from the server load; later updates (from `buzz:update`) are authoritative, so a client-side
   *  navigation's re-seed must not clobber a fresher value. */
  seed(next: Balances | null) {
    if (browser && balances === null) balances = next;
  },
  /** Re-read the authoritative balance after a `buzz:update` signal. */
  async refresh() {
    if (!browser) return;
    try {
      // A null is a buzz-service blip (getSpendableBuzz fails open), not a real zero — keep the
      // last known value rather than blanking the header.
      const next = await backend().getBuzz();
      if (next) balances = next;
    } catch {
      // Keep the last known value — the header just doesn't update this tick.
    }
  },
};

/** `matureSpend` against the live Blue balance, for every spend site. `mature` = the dataset has
 *  mature images (then the non-Blue part is Yellow, never Green). With Blue first off, Blue is not
 *  charged, so the whole price is non-Blue. */
export function nonBlueSpend(
  price: number | null | undefined,
  mode: 'yellow' | 'green',
  opts: { mature?: boolean } = {}
): Spend | null {
  return matureSpend({
    price,
    blue: buzzMode.blueFirst ? balances?.blue : 0,
    mode,
    mature: opts.mature ?? false,
  });
}

/** The Blue/paid split a price is shown as, against the live Blue balance. Null = Blue first on and the balance unknown. */
export function priceSplit(
  price: number,
  mode: 'yellow' | 'green',
  opts: { mature?: boolean } = {}
): ChargeSplit | null {
  return chargeSplit({
    price,
    blue: balances?.blue,
    mode,
    mature: opts.mature ?? false,
    blueFirst: buzzMode.blueFirst,
  });
}

/** `priceSplit` for the runs of one submit, Blue used up in run order. */
export function runSplits(
  prices: (number | null)[],
  mode: 'yellow' | 'green',
  opts: { mature?: boolean } = {}
): (ChargeSplit | null)[] {
  return chargeSplits(prices, {
    blue: balances?.blue,
    mode,
    mature: opts.mature ?? false,
    blueFirst: buzzMode.blueFirst,
  });
}
