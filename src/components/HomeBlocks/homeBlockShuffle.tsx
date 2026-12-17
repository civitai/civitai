import { createContext, useContext, useMemo, useState } from 'react';
import { seededRng, shuffle as shuffleWith } from '@civitai/shared/post-scheduling';
import { shuffle } from '~/utils/array-helpers';

/**
 * The home page's shuffle seed for this page view, when its server render has one.
 *
 * The home blocks show their items in a new order on every visit. A random order differs between
 * the server render and the browser's first render, so a block the server renders (its content
 * prefetched) would not hydrate. With a seed, both renders shuffle the same way.
 */
const HomeBlockShuffleSeedContext = createContext<number | undefined>(undefined);

/**
 * Holds the first `seed` it is given for as long as the page is mounted. A client navigation to the
 * same page (the logo, clicked on `/`) re-runs its server props without a server render, so without
 * a seed; switching to none would reshuffle every block on screen.
 */
export function HomeBlockShuffleSeedProvider({
  seed,
  children,
}: React.PropsWithChildren<{ seed: number | undefined }>) {
  const [pageSeed] = useState(seed);
  return (
    <HomeBlockShuffleSeedContext.Provider value={pageSeed}>
      {children}
    </HomeBlockShuffleSeedContext.Provider>
  );
}

/** A new array holding `items` in an order fixed by `seed`; `items` is not changed. */
export function seededShuffle<T>(items: readonly T[], seed: number) {
  return shuffleWith([...items], seededRng(seed));
}

/** A 31-bit seed for one page view. */
export function newHomeBlockShuffleSeed() {
  return Math.floor(Math.random() * 0x7fffffff);
}

/**
 * `items` in this visit's order for one block, as a new array (the input often belongs to the
 * query cache). `salt` tells the blocks apart, so they are not all shuffled the same way; pass the
 * block's `dedupeOrder`. Without a page seed the order is random and `salt` is ignored, so a block
 * that moves keeps its order.
 */
export function useHomeBlockShuffle<T>(items: readonly T[], salt: number) {
  const seed = useContext(HomeBlockShuffleSeedContext);
  const seedSalt = seed === undefined ? 0 : salt;
  return useMemo(
    () => (seed === undefined ? shuffle([...items]) : seededShuffle(items, (seed + seedSalt) | 0)),
    [items, seed, seedSalt]
  );
}
